import { useCallback, useEffect, useRef, useState } from 'react'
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
  computerProblem,
  countModels,
  keyProviderName,
  modelSources,
  serverName,
  type ModelSource,
} from '../computer-models.js'
import { Banner, Button, ButtonGroup, EmptyState, SectionCard, Tag } from '../ui/index.js'
import { AddModelsDialog, providerActionError, type AddModelsStep } from './AddModelsDialog.js'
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
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [changes, setChanges] = useState(0)
  const [adding, setAdding] = useState<AddModelsStep | null>(null)
  const [sharing, setSharing] = useState<SharedModelDraft | null>(null)
  const latestLoad = useRef<Record<string, number>>({})

  const loadComputer = useCallback(async (id: string) => {
    const load = (latestLoad.current[id] ?? 0) + 1
    latestLoad.current[id] = load
    setComputers((all) => ({ ...all, [id]: { ...(all[id] ?? UNKNOWN), loading: true } }))
    const [listed, servers] = await Promise.allSettled([
      getDeviceProviders(id),
      listDeviceLocalProviders(id),
    ])
    if (latestLoad.current[id] !== load) return
    setComputers((all) => ({
      ...all,
      [id]: {
        loading: false,
        listed: listed.status === 'fulfilled' ? listed.value : null,
        servers: servers.status === 'fulfilled' ? servers.value : [],
        error:
          listed.status === 'fulfilled' ? (listed.value.error ?? '') : errorMessage(listed.reason),
        serversError: servers.status === 'fulfilled' ? '' : errorMessage(servers.reason),
      },
    }))
  }, [])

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
        for (const device of owned) void loadComputer(device.id)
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
    setNotice('')
    try {
      setNotice(await work())
      reload()
    } catch (err: unknown) {
      setError(providerActionError(err))
    } finally {
      setBusy(null)
    }
  }

  const savedKeys = credentials.map((row) => row.provider)

  return (
    <>
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}

      <SectionCard
        title="Models on your computers"
        description="What you can choose in a chat on each computer, and where it comes from."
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
              savedKeys={savedKeys}
              onReload={() => {
                setNotice('')
                void loadComputer(device.id)
              }}
              onOpen={setAdding}
              onShare={setSharing}
            />
          ))
        )}
      </SectionCard>

      <SharedModelsPanel
        refreshKey={refreshKey}
        draft={sharing}
        onDraftClose={() => setSharing(null)}
        onChanged={() => {
          setNotice('')
          reload()
        }}
        onSaved={setNotice}
      />

      {credentialsError ? <Banner tone="danger">{credentialsError}</Banner> : null}
      {credentials.length > 0 ? (
        <SectionCard
          title="Saved API keys"
          description="Stored encrypted and never shown again. Chats on this hub use them right away. Send a key to each other computer that should use it."
        >
          <div className="settings-stack-sm">
            {credentials.map((row) => (
              <div key={row.provider} className="settings-item-row">
                <div className="settings-item-main">
                  <strong>{keyProviderName(row.provider)}</strong>
                  <span className="muted small settings-break-all">
                    <code>{row.envVar}</code>
                    {row.updatedAt
                      ? ` · saved ${new Date(row.updatedAt).toLocaleDateString()}`
                      : ''}
                  </span>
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
          onReloadComputer={(id) => void loadComputer(id)}
          onShare={(draft) => {
            setAdding(null)
            setSharing(draft ?? NEW_SHARED_MODEL)
          }}
          onSaved={(message) => {
            setAdding(null)
            setError('')
            setNotice(message)
            reload()
          }}
        />
      ) : null}
    </>
  )
}

interface ComputerModelsProps {
  device: Device
  state: ComputerState
  savedKeys: string[]
  onReload: () => void
  onOpen: (step: AddModelsStep) => void
  onShare: (draft: SharedModelDraft) => void
}

/** One computer: where its models come from, or one sentence on what is wrong. */
function ComputerModels({ device, state, savedKeys, onReload, onOpen, onShare }: ComputerModelsProps) {
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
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
    sources.flatMap((source) => (source.problem ? [] : source.models.map((model) => model.id))),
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
    setNotice('')
    setRefused(null)
    try {
      setNotice(await work(force))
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
        return `Sent ${label(source)} to ${device.name}. Chats on it can now use it.`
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
          {waiting ? null : state.error ? (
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

      {waiting ? <p className="muted small settings-zero-margin">Checking…</p> : null}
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
        const canSend = remote && (server ?? source.key)
        const sent = Boolean(server?.delivered || source.key?.delivered)
        const names = source.models.slice(0, 3).map((model) => model.name)
        return (
          <div key={`${server ? 'server' : 'source'}:${source.id}`} className="providers-source">
            <div className="settings-item-main">
              <div className="settings-item-title-row">
                <strong>{source.name}</strong>
                {canSend ? (
                  !sent ? (
                    <Tag tone="warn">Not on this computer yet</Tag>
                  ) : server?.deliveredStale ? (
                    <Tag tone="warn">Changed since it was sent</Tag>
                  ) : null
                ) : null}
              </div>
              <span className="muted small settings-break-all">
                {source.from}
                {server?.hasApiKey ? ' · API key saved' : ''}
              </span>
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
            {server || source.key ? (
              <ButtonGroup>
                {canSend && (!sent || server?.deliveredStale) ? (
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
