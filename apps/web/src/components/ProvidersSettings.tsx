import { useEffect, useRef, useState } from 'react'
import type {
  Device,
  DeviceLocalProvider,
  DeviceProviders,
  HubOpenTerminalStatus,
  ProviderCredential,
} from '@morehelm/shared'
import { modelFactsLine } from '@morehelm/shared'
import {
  ApiError,
  connectHubOpenTerminal,
  deleteDeviceLocalProvider,
  deleteProviderCredential,
  deliverLocalProviderToDevice,
  deliverProviderCredentialToDevice,
  discoverDeviceLocalProvider,
  errorMessage,
  getDeviceProviders,
  getHubOpenTerminalStatus,
  isOwnedDevice,
  listDeviceLocalProviders,
  listDevices,
  listProviderCredentials,
  removeDeliveredLocalProvider,
  removeDeliveredProviderCredential,
} from '../api.js'
import {
  SERVER_KINDS,
  checkQueue,
  computerProblem,
  countModels,
  keyProviderName,
  modelSources,
  serverName,
  type ModelSource,
} from '../computer-models.js'
import {
  Banner,
  Button,
  ButtonGroup,
  EmptyState,
  Icon,
  SectionCard,
  StatusDot,
  Tabs,
  TabsList,
  TabsTrigger,
  Tag,
} from '../ui/index.js'
import {
  PROVIDER_PRESETS,
  filterProviderPresets,
  resolveDeviceSourceSyncStatus,
  resolveProviderPresetStatus,
  serverPresetKey,
  type ProviderPreset,
  type ProviderPresetCategory,
} from '../provider-presets.js'
import { AddModelsDialog, providerActionError, type AddModelsStep } from './AddModelsDialog.js'
import { BrandIcon } from './BrandIcon.js'
import { DefaultModelCard } from './DefaultModelCard.js'
import { ConfirmButton } from './ConfirmButton.js'
import { Hint } from './Hint.js'
import { NEW_SHARED_MODEL, SharedModelsPanel, type SharedModelDraft } from './SharedModelsPanel.js'

/** What the hub last heard about one computer's models. */
export interface ComputerState {
  loading: boolean
  listed: DeviceProviders | null
  servers: DeviceLocalProvider[]
  /** Why the models could not be listed, as the hub reported it. */
  error: string
  serversError: string
}

const UNKNOWN: ComputerState = {
  loading: true,
  listed: null,
  servers: [],
  error: '',
  serversError: '',
}

const LOCAL_PRESET_COUNT = PROVIDER_PRESETS.filter((p) => p.category === 'local').length
const CLOUD_PRESET_COUNT = PROVIDER_PRESETS.filter((p) => p.category === 'cloud').length

interface ProvidersSettingsProps {
  /** Bumped by the header Refresh so computers, models and keys reload together. */
  refreshKey: number
  /** Signed-in user id: only this person's own computers are listed. */
  currentUserId?: string
}

/**
 * Settings → Providers & models, for owners and admins: what each of the
 * person's computers can run and where it comes from, then what is shared with
 * the workspace, then the saved API keys. Everything new starts at Add models.
 * How it all works underneath: docs/providers-models.md.
 */
export function ProvidersSettings({ refreshKey, currentUserId }: ProvidersSettingsProps) {
  const [devices, setDevices] = useState<Device[] | null>(null)
  const [computers, setComputers] = useState<Record<string, ComputerState>>({})
  const [credentials, setCredentials] = useState<ProviderCredential[]>([])
  const [hubTerminal, setHubTerminal] = useState<HubOpenTerminalStatus | null>(null)
  const [error, setError] = useState('')
  const [credentialsError, setCredentialsError] = useState('')
  // One message at a time, shown on the computer it is about or at the top of
  // the page, so an old one never contradicts what happened since.
  const [notice, setNotice] = useState<{ text: string; deviceId?: string } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [changes, setChanges] = useState(0)
  const [adding, setAdding] = useState<AddModelsStep | null>(null)
  const [sharing, setSharing] = useState<SharedModelDraft | null>(null)
  const [presetTab, setPresetTab] = useState<ProviderPresetCategory>('local')
  const [presetQuery, setPresetQuery] = useState('')
  const leaving = useRef(new AbortController())

  useEffect(() => {
    leaving.current = new AbortController()
    return () => leaving.current.abort()
  }, [])

  const [checkComputer] = useState(() =>
    checkQueue(3, async (id, isOutdated) => {
      const { signal } = leaving.current
      if (signal.aborted) return
      const [listed, servers] = await Promise.allSettled([
        getDeviceProviders(id, signal),
        listDeviceLocalProviders(id),
      ])
      if (signal.aborted || isOutdated()) return
      setComputers((all) => ({
        ...all,
        [id]: {
          loading: false,
          listed: listed.status === 'fulfilled' ? listed.value : null,
          servers: servers.status === 'fulfilled' ? servers.value : [],
          error:
            listed.status === 'fulfilled'
              ? (listed.value.error ?? '')
              : errorMessage(listed.reason),
          serversError: servers.status === 'fulfilled' ? '' : errorMessage(servers.reason),
        },
      }))
    }),
  )

  const [loadComputer] = useState(() => (id: string, first?: boolean) => {
    setComputers((all) => ({ ...all, [id]: { ...(all[id] ?? UNKNOWN), loading: true } }))
    checkComputer(id, first)
  })

  useEffect(() => {
    let cancelled = false
    listDevices()
      .then((rows) => {
        if (cancelled) return
        // Computers known to be off go last, so the page opens with models.
        const owned = rows
          .filter((device) => isOwnedDevice(device, currentUserId))
          .sort((a, b) => Number(a.status === 'offline') - Number(b.status === 'offline'))
        setDevices(owned)
        setError('')
        for (const device of owned) loadComputer(device.id)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })
    listProviderCredentials()
      .then((rows) => {
        if (cancelled) return
        setCredentials(rows)
        setCredentialsError('')
      })
      .catch((err: unknown) => {
        if (!cancelled) setCredentialsError(errorMessage(err))
      })
    getHubOpenTerminalStatus()
      .then((status) => {
        if (!cancelled) setHubTerminal(status)
      })
      .catch(() => {
        if (!cancelled) setHubTerminal(null)
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey, changes, currentUserId, loadComputer])

  const reload = () => setChanges((n) => n + 1)

  async function act(key: string, work: () => Promise<string>) {
    if (busy) return
    setBusy(key)
    setError('')
    setNotice(null)
    try {
      setNotice({ text: await work() })
      reload()
    } catch (err: unknown) {
      setError(providerActionError(err))
    } finally {
      setBusy(null)
    }
  }

  const remoteDeviceIds = new Set(
    (devices ?? []).filter((d) => d.kind === 'open-terminal').map((d) => d.id),
  )
  const configuredServerKeys = new Set<string>()
  const needsSyncServerKeys = new Set<string>()
  const needsSyncKeyIds = new Set<string>()
  const activeProviderIds = new Set<string>()
  const savedKeyByProvider = new Map(credentials.map((c) => [c.provider, c]))

  for (const [deviceId, comp] of Object.entries(computers)) {
    const isRemote = remoteDeviceIds.has(deviceId)
    for (const srv of comp.servers) {
      const sKey = serverPresetKey(srv.kind, srv.provider)
      configuredServerKeys.add(sKey)
      if (srv.kind === 'custom') configuredServerKeys.add('custom')
      if (isRemote && (!srv.delivered || srv.deliveredStale)) {
        needsSyncServerKeys.add(sKey)
        if (srv.kind === 'custom') needsSyncServerKeys.add('custom')
      }
    }
    for (const p of comp.listed?.providers ?? []) {
      if (p.available && p.models.length > 0) activeProviderIds.add(p.id)
    }
    if (isRemote && comp.listed && !comp.listed.error) {
      for (const credStatus of comp.listed.credentials ?? []) {
        const saved = savedKeyByProvider.get(credStatus.provider)
        const unsent = !credStatus.delivered && credStatus.hubStored && credStatus.deviceModels === 0
        const stale = Boolean(
          credStatus.delivered && credStatus.deliveredAt && saved && saved.updatedAt > credStatus.deliveredAt,
        )
        if (unsent || stale) needsSyncKeyIds.add(credStatus.provider)
      }
    }
  }
  const savedKeyIds = new Set(credentials.map((c) => c.provider))

  const statusInput = {
    configuredServerKeys,
    needsSyncServerKeys,
    savedKeyIds,
    needsSyncKeyIds,
    activeProviderIds,
  }

  const trimmedPresetQuery = presetQuery.trim()
  const visiblePresets = filterProviderPresets(
    PROVIDER_PRESETS,
    trimmedPresetQuery ? 'all' : presetTab,
    presetQuery,
  )

  function openQuickProvider(entry: ProviderPreset) {
    if (entry.category === 'local' && entry.serverKind) {
      if ((devices ?? []).length > 0) {
        setAdding({
          step: 'server',
          kind: entry.serverKind,
          ...(entry.customSlug ? { presetId: entry.customSlug } : {}),
          ...(entry.defaultBaseUrl ? { presetAddress: entry.defaultBaseUrl } : {}),
        })
      } else {
        setSharing({
          name: entry.id === 'custom' ? '' : entry.name,
          kind: entry.serverKind,
          baseUrl: entry.defaultBaseUrl || SERVER_KINDS[entry.serverKind].address,
          models: [],
        })
      }
      return
    }
    setAdding({
      step: 'key',
      provider: entry.providerId ?? entry.id,
      ...(entry.envVar ? { envVar: entry.envVar } : {}),
    })
  }

  function renderQuickCard(entry: ProviderPreset) {
    const badge = resolveProviderPresetStatus(entry, statusInput)
    return (
      <button
        key={entry.id}
        type="button"
        className="brand-picker-card"
        onClick={() => openQuickProvider(entry)}
      >
        <BrandIcon name={entry.icon} fallback="model" size={18} framed />
        <span className="brand-picker-card-body">
          <span className="brand-picker-card-head">
            <strong className="brand-picker-card-title">{entry.name}</strong>
            {badge ? <Tag tone={badge.tone}>{badge.label}</Tag> : null}
          </span>
          <span className="brand-picker-card-desc">{entry.summary}</span>
        </span>
      </button>
    )
  }

  return (
    <>
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice && !notice.deviceId ? <Banner tone="ok">{notice.text}</Banner> : null}

      <SectionCard
        id="providers-catalog"
        title="Connect a provider or local server"
        description="Local GPU servers and cloud OpenAI/Anthropic-compatible APIs."
      >
        <div className="providers-catalog-toolbar">
          <Tabs
            value={presetTab}
            onValueChange={(next) => setPresetTab(next as ProviderPresetCategory)}
            className="providers-catalog-tabs"
          >
            <TabsList aria-label="Provider category">
              <TabsTrigger value="local" onClick={() => setPresetTab('local')}>
                <Icon name="server" size={14} />
                <span>Local</span>
                <span className="settings-tab-count">{LOCAL_PRESET_COUNT}</span>
              </TabsTrigger>
              <TabsTrigger value="cloud" onClick={() => setPresetTab('cloud')}>
                <Icon name="globe" size={14} />
                <span>Cloud</span>
                <span className="settings-tab-count">{CLOUD_PRESET_COUNT}</span>
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <div className="providers-catalog-search">
            <Icon name="search" size={14} className="settings-search-icon" />
            <input
              type="search"
              className="providers-catalog-search-input"
              placeholder={`Filter ${PROVIDER_PRESETS.length} providers…`}
              aria-label="Filter providers"
              value={presetQuery}
              onChange={(event) => setPresetQuery(event.target.value)}
            />
          </div>
        </div>

        {trimmedPresetQuery ? (
          <span className="muted small">
            Showing {visiblePresets.length} matching provider{visiblePresets.length === 1 ? '' : 's'}{' '}
            across Local &amp; Cloud
          </span>
        ) : null}

        {visiblePresets.length === 0 ? (
          <EmptyState
            title="No matching providers"
            description="Try another name, or use Custom server for any OpenAI-compatible /v1 endpoint."
            action={
              <Button variant="secondary" size="sm" onClick={() => setPresetQuery('')}>
                Clear filter
              </Button>
            }
          />
        ) : (
          <div
            className="brand-picker-grid"
            role="group"
            aria-label={
              trimmedPresetQuery
                ? 'Filtered providers'
                : presetTab === 'local'
                  ? 'Local model servers'
                  : 'Cloud providers'
            }
          >
            {visiblePresets.map(renderQuickCard)}
          </div>
        )}
      </SectionCard>

      <SectionCard
        id="providers-computers"
        title="Models on your computers"
        description="Discovered models and sync status per computer."
        actions={
          <Button variant="primary" onClick={() => setAdding({ step: 'choose' })}>
            Add models
          </Button>
        }
      >
        {hubTerminal?.configured && !hubTerminal.connected ? (
          <Banner
            tone="accent"
            action={
              <Button
                variant="primary"
                size="sm"
                disabled={busy !== null}
                onClick={() =>
                  void act('hub', async () => {
                    const created = await connectHubOpenTerminal()
                    return `Connected ${created.name}.`
                  })
                }
              >
                {busy === 'hub' ? 'Connecting…' : 'Connect this hub'}
              </Button>
            }
          >
            The computer MoreHelm runs on can run chats too. Connect it to see its models here.
          </Banner>
        ) : null}

        {devices === null ? (
          error ? null : <p className="muted small settings-zero-margin">Loading your computers…</p>
        ) : devices.length === 0 ? (
          <EmptyState
            title="No computers yet"
            description="Open Devices in the sidebar and add one. Its models then show here."
          />
        ) : (
          devices.map((device) => (
            <ComputerModels
              key={device.id}
              device={device}
              state={computers[device.id] ?? UNKNOWN}
              savedKeys={credentials}
              notice={notice?.deviceId === device.id ? notice.text : ''}
              onNotice={(text) => setNotice(text ? { text, deviceId: device.id } : null)}
              onReload={() => loadComputer(device.id, true)}
              onOpen={setAdding}
              onShare={setSharing}
            />
          ))
        )}
      </SectionCard>

      <div id="providers-default-model" className="settings-anchor">
        <DefaultModelCard
          scope="org"
          refreshKey={refreshKey + changes}
          listings={Object.values(computers).flatMap(({ listed }) => listed ?? [])}
          loading={devices === null || devices.some(({ id }) => (computers[id] ?? UNKNOWN).loading)}
        />
      </div>

      <div id="providers-shared" className="settings-anchor">
        <SharedModelsPanel
          refreshKey={refreshKey}
          draft={sharing}
          onDraftClose={() => setSharing(null)}
          onChanged={() => {
            setNotice(null)
            reload()
          }}
          onSaved={(text) => setNotice({ text })}
        />
      </div>

      {credentialsError ? <Banner tone="danger">{credentialsError}</Banner> : null}
      {credentials.length > 0 ? (
        <SectionCard
          id="providers-keys"
          title="Saved API keys"
          description="Encrypted on this hub; sync to computers as needed."
          actions={
            <Hint text="Stored encrypted and never shown again. Chats on this hub use them right away. Sending a key to another computer saves a copy in that computer's OpenCode settings until you remove it." />
          }
        >
          <div className="settings-stack-sm">
            {credentials.map((row) => (
              <div key={row.provider} className="settings-item-row">
                <div className="brand-row-lead">
                  <BrandIcon
                    name={row.provider === 'google' ? 'gemini' : row.provider}
                    fallback="model"
                    size={18}
                    framed
                  />
                  <div className="settings-item-main">
                    <strong>{keyProviderName(row.provider)}</strong>
                    <span className="muted small settings-break-all">
                      <code>{row.envVar}</code>
                      {row.updatedAt
                        ? ` · saved ${new Date(row.updatedAt).toLocaleDateString()}`
                        : ''}
                    </span>
                  </div>
                </div>
                <ButtonGroup>
                  <ConfirmButton
                    label="Delete key"
                    busyLabel="Deleting…"
                    busy={busy === row.provider}
                    disabled={busy !== null}
                    onConfirm={() =>
                      void act(row.provider, async () => {
                        await deleteProviderCredential(row.provider)
                        return `Deleted the saved ${keyProviderName(row.provider)} key. Computers you sent it to keep their copy until you remove it there.`
                      })
                    }
                  />
                </ButtonGroup>
              </div>
            ))}
          </div>
        </SectionCard>
      ) : null}

      {adding ? (
        <AddModelsDialog
          step={adding}
          devices={devices ?? []}
          computers={computers}
          onStep={setAdding}
          onClose={() => setAdding(null)}
          onReloadComputer={(id) => {
            setNotice(null)
            loadComputer(id, true)
          }}
          onShare={(draft) => {
            setAdding(null)
            setSharing(draft ?? NEW_SHARED_MODEL)
          }}
          onSaved={(text, deviceId) => {
            setAdding(null)
            setError('')
            setNotice({ text, deviceId })
            if (deviceId) loadComputer(deviceId, true)
            else reload()
          }}
        />
      ) : null}
    </>
  )
}

interface ComputerModelsProps {
  device: Device
  state: ComputerState
  savedKeys: ProviderCredential[]
  /** What the last action on this computer did, empty once anything else happens. */
  notice: string
  onNotice: (text: string) => void
  onReload: () => void
  onOpen: (step: AddModelsStep) => void
  onShare: (draft: SharedModelDraft) => void
}

/** One computer: where its models come from, or one sentence on what is wrong. */
function ComputerModels({
  device,
  state,
  savedKeys,
  notice,
  onNotice,
  onReload,
  onOpen,
  onShare,
}: ComputerModelsProps) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  /**
   * The computer's copy changed since it was sent, so the hub refused (409).
   * The offer to overwrite it is always for exactly that refusal
   * (docs/providers-models.md).
   */
  const [refused, setRefused] = useState<{
    message: string
    label: string
    retry: () => void
  } | null>(null)

  const remote = device.kind === 'open-terminal'
  const { listed, servers } = state
  const waiting = state.loading && !listed && !state.error
  const sources = modelSources(remote, listed, servers, savedKeys)
  const total = new Set(
    sources.flatMap((source) =>
      source.problem || source.savedOnly ? [] : source.models.map((model) => model.id),
    ),
  ).size

  async function act(
    key: string,
    work: (force: boolean) => Promise<string>,
    /** What to ask when the hub refuses because the computer's copy differs. */
    ask?: { message: string; label: string },
    force = false,
  ) {
    if (busy) return
    setBusy(key)
    setError('')
    onNotice('')
    setRefused(null)
    try {
      onNotice(await work(force))
      onReload()
    } catch (err: unknown) {
      // A disconnected computer answers 409 too, and forcing would not help there.
      if (
        ask &&
        !force &&
        err instanceof ApiError &&
        err.status === 409 &&
        !/disconnected/i.test(err.message)
      ) {
        setRefused({ ...ask, retry: () => void act(key, work, ask, true) })
      } else {
        setError(providerActionError(err))
      }
    } finally {
      setBusy(null)
    }
  }

  const label = (source: ModelSource) => (source.key ? `the ${source.name} key` : source.name)

  const send = (source: ModelSource) =>
    void act(
      `send:${source.id}`,
      async (force) => {
        if (source.key) await deliverProviderCredentialToDevice(device.id, source.id, force)
        else await deliverLocalProviderToDevice(device.id, source.id, force)
        return `Sent ${label(source)} to ${device.name}.`
      },
      {
        message: `${device.name} already has its own copy of ${label(source)}. Sending yours replaces it.`,
        label: 'Send anyway',
      },
    )

  const takeBack = (source: ModelSource) =>
    void act(
      `remove:${source.id}`,
      async (force) => {
        const result = source.key
          ? await removeDeliveredProviderCredential(device.id, source.id, force)
          : await removeDeliveredLocalProvider(device.id, source.id, force)
        return result.removed
          ? `Removed ${label(source)} from ${device.name}.`
          : `${device.name} no longer had ${label(source)}.`
      },
      {
        message: `Someone changed ${label(source)} on ${device.name} after it was sent. Removing it deletes that change too.`,
        label: 'Remove anyway',
      },
    )

  const findModels = (server: DeviceLocalProvider) =>
    void act(`find:${server.provider}`, async () => {
      const found = await discoverDeviceLocalProvider(device.id, server.provider)
      if (found.error) throw new Error(found.error)
      if (found.models.length === 0) throw new Error('The server answered but lists no models.')
      if (server.kind === 'custom') {
        // The saved list decides what a custom server offers, so show what was found for saving.
        onOpen({
          step: 'server',
          deviceId: device.id,
          server,
          models: found.models.map((model) => model.id.split('/').slice(1).join('/')),
        })
        return `Found ${countModels(found.models.length)}. Save the server to use them.`
      }
      return `Found ${countModels(found.models.length)} at ${found.baseUrl}.`
    })

  return (
    <div className="settings-subbox">
      <div className="settings-inline-row-between">
        <div className="settings-item-title-row">
          <strong>{device.name}</strong>
          {waiting ? (
            <StatusDot state="working" label="Checking models…" />
          ) : state.error ? (
            <Tag tone="warn">Needs attention</Tag>
          ) : (
            <Tag tone={total > 0 ? 'ok' : 'neutral'}>{total > 0 ? countModels(total) : 'No models'}</Tag>
          )}
        </div>
        {state.error ? (
          <Button size="sm" disabled={state.loading} onClick={onReload}>
            {state.loading ? 'Checking…' : 'Check again'}
          </Button>
        ) : null}
      </div>

      {state.loading && !waiting ? (
        <StatusDot state="working" label="Refreshing models…" />
      ) : null}
      {state.error ? (
        <p className="settings-zero-margin">
          {computerProblem(state.error)} <Hint text={state.error}>Details</Hint>
        </p>
      ) : null}
      {!state.error && state.serversError ? (
        <Banner tone="danger">{state.serversError}</Banner>
      ) : null}
      {!waiting && !state.error && sources.length === 0 ? (
        <p className="muted small settings-zero-margin">
          Nothing to choose from yet. Use Add models to connect some.
        </p>
      ) : null}

      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}
      {refused ? (
        <Banner
          tone="warn"
          role="alert"
          action={
            <ButtonGroup>
              <Button variant="danger" size="sm" onClick={refused.retry}>
                {refused.label}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setRefused(null)}>
                Cancel
              </Button>
            </ButtonGroup>
          }
        >
          {refused.message}
        </Banner>
      ) : null}

      {sources.map((source) => {
        const { server } = source
        const canSend = Boolean(remote && (server ?? source.key))
        const sent = Boolean(server?.delivered || source.key?.delivered)
        const syncBadge = resolveDeviceSourceSyncStatus({
          canSend,
          sent,
          stale: Boolean(source.stale),
        })
        const names = source.models.slice(0, 3).map((model) => model.name)
        const sourceIconName = server
          ? server.kind === 'custom'
            ? source.id
            : server.kind
          : source.id === 'google'
            ? 'gemini'
            : `${source.id} ${source.name}`
        return (
          <div key={`${server ? 'server' : 'source'}:${source.id}`} className="providers-source">
            <div className="brand-row-lead">
              <BrandIcon name={sourceIconName} fallback="model" size={18} framed />
              <div className="settings-item-main">
                <div className="settings-item-title-row">
                  <strong>{source.name}</strong>
                  {syncBadge ? (
                    <Tag tone={syncBadge.tone} title={!sent ? 'Not sent to this computer yet' : 'Changed since last sync'}>
                      {syncBadge.label}
                    </Tag>
                  ) : null}
                </div>
                <span className="muted small settings-break-all">
                  {source.from}
                  {server?.hasApiKey ? ' · API key saved' : ''}
                </span>
                {source.key && !sent ? (
                  <span className="muted small">
                    Sending saves a copy in this computer&apos;s OpenCode settings. Every chat on it can
                    use the key until you remove it.
                  </span>
                ) : null}
                {source.problem ? <span className="muted small">{source.problem}</span> : null}
                {source.models.length > 0 ? (
                  <details className="providers-models">
                    <summary>
                      {countModels(source.models.length)}: {names.join(', ')}
                      {source.models.length > names.length
                        ? ` and ${source.models.length - names.length} more`
                        : ''}
                    </summary>
                    <ul>
                      {source.models.map((model) => (
                        <li key={model.id}>
                          <code>{model.id}</code>
                          <span className="muted small"> {model.name}</span>
                          {modelFactsLine(model) ? (
                            <span className="muted small"> · {modelFactsLine(model)}</span>
                          ) : null}
                          {listed?.defaultModel === model.id ? <Tag tone="accent">default</Tag> : null}
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : null}
              </div>
            </div>
            {server || source.key ? (
              <ButtonGroup>
                {canSend && (!sent || source.stale) ? (
                  <Button size="sm" disabled={busy !== null} onClick={() => send(source)}>
                    {busy === `send:${source.id}`
                      ? 'Sending…'
                      : sent
                        ? 'Send again'
                        : 'Send to computer'}
                  </Button>
                ) : null}
                {server ? (
                  <>
                    {!remote ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy !== null}
                        onClick={() => findModels(server)}
                      >
                        {busy === `find:${source.id}` ? 'Looking…' : 'Find models'}
                      </Button>
                    ) : null}
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy !== null}
                      onClick={() => onOpen({ step: 'server', deviceId: device.id, server })}
                    >
                      Edit
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        onShare({
                          name: `${serverName(server)} (${device.name})`,
                          kind: server.kind,
                          baseUrl: server.baseUrl,
                          models: server.models,
                        })
                      }
                    >
                      Share
                    </Button>
                  </>
                ) : null}
                {canSend && sent ? (
                  <ConfirmButton
                    label="Remove from computer"
                    busyLabel="Removing…"
                    busy={busy === `remove:${source.id}`}
                    disabled={busy !== null}
                    onConfirm={() => takeBack(source)}
                  />
                ) : server ? (
                  <ConfirmButton
                    label="Delete"
                    busyLabel="Deleting…"
                    busy={busy === `delete:${source.id}`}
                    disabled={busy !== null}
                    onConfirm={() =>
                      void act(`delete:${source.id}`, async () => {
                        await deleteDeviceLocalProvider(device.id, source.id)
                        return `Deleted ${source.name} from ${device.name}.`
                      })
                    }
                  />
                ) : null}
              </ButtonGroup>
            ) : null}
          </div>
        )
      })}

      {listed?.chatgpt?.connected && !listed.chatgpt.active ? (
        <div className="settings-inline-row">
          <span className="muted small">
            This computer has a ChatGPT sign-in, but chats don&apos;t use it right now.
          </span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onOpen({ step: 'chatgpt', deviceId: device.id })}
          >
            How to use it
          </Button>
        </div>
      ) : null}
    </div>
  )
}
