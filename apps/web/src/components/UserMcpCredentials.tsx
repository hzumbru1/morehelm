import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import type {
  Device,
  DeviceMcpStatus,
  McpServer,
  McpSyncResult,
  UserMcpCredentialSummary,
} from '@overseeker/shared'
import {
  deleteUserMcpCredential,
  errorMessage,
  getDeviceMcpStatus,
  isOwnedDevice,
  listDevices,
  listMcpServers,
  listUserMcpCredentials,
  saveUserMcpCredential,
  syncDeviceMcpServers,
  syncDeviceOrgSkills,
  updateDeviceMcpSelection,
} from '../api.js'
import { Banner, ButtonGroup, EmptyState, SectionCard, Switch, Tag } from '../ui/index.js'

interface UserMcpCredentialsProps {
  currentUserId: string
}

interface DeviceSyncPendingItem {
  deviceId: string
  deviceName: string
  reason: string
}

interface DeviceSyncPayload {
  updated: string[]
  pending: DeviceSyncPendingItem[]
}

function extractDeviceSync(res: unknown): DeviceSyncPayload | null {
  if (!res || typeof res !== 'object' || !('deviceSync' in res)) return null
  const raw = (res as { deviceSync?: unknown }).deviceSync
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as { updated?: unknown; pending?: unknown }
  const updated = Array.isArray(rec.updated)
    ? rec.updated.filter((x): x is string => typeof x === 'string')
    : []
  const pending: DeviceSyncPendingItem[] = Array.isArray(rec.pending)
    ? rec.pending
        .filter((x): x is Record<string, unknown> => Boolean(x) && typeof x === 'object')
        .map((x) => ({
          deviceId: typeof x.deviceId === 'string' ? x.deviceId : '',
          deviceName: typeof x.deviceName === 'string' ? x.deviceName : 'device',
          reason: typeof x.reason === 'string' ? x.reason : 'sync pending',
        }))
    : []
  return { updated, pending }
}

function parseKeyValueLines(raw: string): Record<string, string> {
  const map: Record<string, string> = {}
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const sep = trimmed.indexOf('=')
    if (sep <= 0) continue
    const key = trimmed.slice(0, sep).trim()
    const val = trimmed.slice(sep + 1).trim()
    if (key) map[key] = val
  }
  return map
}

/**
 * Self-service MCP credentials & device sync for every org member.
 *
 * Admins define approved org MCP servers once in Settings -> Providers; here any
 * member can attach their own personal sealed tokens/headers per server, choose
 * which servers each of their open-terminal devices should hold, and sync a
 * device to that choice.
 */
export function UserMcpCredentials({ currentUserId }: UserMcpCredentialsProps) {
  const [servers, setServers] = useState<McpServer[]>([])
  const [creds, setCreds] = useState<UserMcpCredentialSummary[]>([])
  const [devices, setDevices] = useState<Device[]>([])
  const [editingServer, setEditingServer] = useState<string | null>(null)
  const [kvText, setKvText] = useState('')
  const [busy, setBusy] = useState(false)
  const [syncingDeviceId, setSyncingDeviceId] = useState<string | null>(null)
  const [syncResult, setSyncResult] = useState<McpSyncResult | null>(null)
  const [pendingDeviceSync, setPendingDeviceSync] = useState<DeviceSyncPendingItem[]>([])
  const [statuses, setStatuses] = useState<Record<string, DeviceMcpStatus[]>>({})
  const [selectionBusy, setSelectionBusy] = useState<string | null>(null)
  const [lastSyncDeviceId, setLastSyncDeviceId] = useState<string | null>(null)
  const [skillSkipped, setSkillSkipped] = useState<Array<{ slug: string; reason: string }>>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function reload() {
    try {
      const [srvList, credList, devList] = await Promise.all([
        listMcpServers(),
        listUserMcpCredentials(),
        listDevices(),
      ])
      setServers(srvList.filter((s) => s.enabled))
      setCreds(credList)
      const mine = devList.filter((d) => isOwnedDevice(d, currentUserId) && !d.disconnectedAt)
      setDevices(mine)
      // Per-device selection and stale-credential state. One device failing to
      // load shouldn't blank the others.
      const loaded = await Promise.all(
        mine
          .filter((d) => d.kind === 'open-terminal')
          .map(async (d) => {
            try {
              return [d.id, (await getDeviceMcpStatus(d.id)).servers] as const
            } catch {
              return null
            }
          }),
      )
      setStatuses(Object.fromEntries(loaded.filter((entry) => entry !== null)))
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  useEffect(() => {
    void reload()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentUserId])

  async function handleSave(event: FormEvent<HTMLFormElement>, server: McpServer) {
    event.preventDefault()
    if (busy) return
    const map = parseKeyValueLines(kvText)
    if (Object.keys(map).length === 0) {
      setError('Enter at least one KEY=VALUE line.')
      return
    }
    setBusy(true)
    setError('')
    setNotice('')
    setPendingDeviceSync([])
    try {
      const payload = server.type === 'remote' ? { headers: map } : { environment: map }
      const res: unknown = await saveUserMcpCredential(server.name, payload)
      const sync = extractDeviceSync(res)
      setEditingServer(null)
      setKvText('')
      const syncNote =
        sync && sync.updated.length > 0
          ? ` Re-synced ${sync.updated.length} connected device${sync.updated.length === 1 ? '' : 's'}.`
          : ''
      setNotice(
        `Saved personal credentials for "${server.name}" (sealed with AES-256-GCM).${syncNote}`,
      )
      if (sync && sync.pending.length > 0) {
        setPendingDeviceSync(sync.pending)
      }
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleClear(serverName: string) {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    setPendingDeviceSync([])
    try {
      const res: unknown = await deleteUserMcpCredential(serverName)
      const sync = extractDeviceSync(res)
      const syncNote =
        sync && sync.updated.length > 0
          ? ` Stripped from ${sync.updated.length} connected device${sync.updated.length === 1 ? '' : 's'}.`
          : ''
      setNotice(`Cleared personal credentials for "${serverName}".${syncNote}`)
      if (sync && sync.pending.length > 0) {
        setPendingDeviceSync(sync.pending)
      }
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleToggleSelection(deviceId: string, name: string, selected: boolean) {
    const key = `${deviceId}:${name}`
    if (selectionBusy) return
    setSelectionBusy(key)
    setError('')
    try {
      const fresh = await updateDeviceMcpSelection(deviceId, name, selected)
      setStatuses((prev) => ({ ...prev, [deviceId]: fresh.servers }))
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSelectionBusy(null)
    }
  }

  async function handleSync(deviceId: string, force = false) {
    if (syncingDeviceId) return
    setSyncingDeviceId(deviceId)
    setError('')
    setNotice('')
    setSyncResult(null)
    try {
      const [result, skillOutcome] = await Promise.all([
        syncDeviceMcpServers(deviceId, { force }),
        syncDeviceOrgSkills(deviceId, { force }).then(
          (skillRes) => ({ skillRes, skillError: '' }),
          (err: unknown) => ({ skillRes: null, skillError: errorMessage(err) }),
        ),
      ])
      const { skillRes, skillError } = skillOutcome
      setSyncResult(result)
      setLastSyncDeviceId(deviceId)
      setSkillSkipped(skillRes?.skipped ?? [])
      setNotice(
        `Synced ${result.synced.length} org MCP server(s)` +
          (result.removed.length > 0
            ? `, removed ${result.removed.length} (${result.removed.join(', ')})`
            : '') +
          (skillRes
            ? `, synced ${skillRes.synced.length} org skill(s)` +
              (skillRes.removed.length > 0
                ? ` and removed ${skillRes.removed.length} (${skillRes.removed.join(', ')})`
                : '')
            : '') +
          (result.skipped.length > 0 ? ` — ${result.skipped.length} MCP skipped` : '') +
          (result.failed.length > 0 ? ` — ${result.failed.length} MCP failed` : '') +
          '.',
      )
      if (skillError) setError(`Skills didn't sync: ${skillError}`)
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSyncingDeviceId(null)
    }
  }

  const syncableDevices = devices.filter((d) => d.kind === 'open-terminal')
  const localDevices = devices.filter((d) => d.kind !== 'open-terminal')

  return (
    <SectionCard
      title="Org MCP Servers & Personal Credentials"
      description="Store your own personal API tokens or headers for org-approved MCP servers (sealed server-side; write-only) and sync approved MCP servers onto your devices."
    >
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}
      {pendingDeviceSync.length > 0 ? (
        <Banner tone="danger">
          <strong>Action required — devices still hold previous credentials:</strong>{' '}
          {pendingDeviceSync.map((p) => `${p.deviceName} (${p.reason})`).join('; ')}. Re-sync once
          those devices are reachable.
        </Banner>
      ) : null}

      {servers.length === 0 ? (
        <EmptyState
          title="No enabled org MCP servers"
          description="Workspace owners and admins configure shared MCP servers under Settings → Providers & models."
        />
      ) : (
        <ul className="list settings-list-flush">
          {servers.map((server) => {
            const cred = creds.find((c) => c.serverName === server.name)
            const hasPersonal = Boolean(cred && (cred.hasEnvironment || cred.hasHeaders))
            const isEditing = editingServer === server.name
            return (
              <li key={server.name} className="settings-subbox">
                <div className="settings-inline-row-between">
                  <div className="settings-item-main">
                    <div className="settings-item-title-row">
                      <strong>{server.name}</strong>
                      <Tag tone="neutral">{server.type}</Tag>
                      {hasPersonal ? <Tag tone="ok">Personal credentials set</Tag> : null}
                    </div>
                    <div className="muted small settings-break-all">
                      {server.type === 'remote'
                        ? `Endpoint: ${server.url ?? '(none)'}`
                        : `Command: ${server.command?.join(' ') ?? '(none)'}`}
                    </div>
                  </div>
                  <ButtonGroup>
                    <button
                      type="button"
                      className="ghost small"
                      disabled={busy}
                      onClick={() => {
                        setEditingServer(isEditing ? null : server.name)
                        setKvText('')
                        setError('')
                      }}
                    >
                      {isEditing ? 'Cancel' : hasPersonal ? 'Update token' : 'Set personal token'}
                    </button>
                    {hasPersonal ? (
                      <button
                        type="button"
                        className="ghost small danger"
                        disabled={busy}
                        onClick={() => void handleClear(server.name)}
                      >
                        Clear
                      </button>
                    ) : null}
                  </ButtonGroup>
                </div>
                {isEditing ? (
                  <form className="settings-stack-sm" onSubmit={(e) => void handleSave(e, server)}>
                    <textarea
                      rows={3}
                      value={kvText}
                      onChange={(e) => setKvText(e.target.value)}
                      placeholder={
                        server.type === 'remote'
                          ? 'Authorization=Bearer your-personal-token'
                          : 'GITHUB_TOKEN=ghp_your_personal_token'
                      }
                      aria-label={`Personal credentials for ${server.name}`}
                    />
                    <ButtonGroup>
                      <button type="submit" className="primary small" disabled={busy}>
                        {busy ? 'Saving…' : 'Save sealed credentials'}
                      </button>
                    </ButtonGroup>
                  </form>
                ) : null}
              </li>
            )
          })}
        </ul>
      )}

      {localDevices.length > 0 ? (
        <p className="muted small settings-zero-margin">
          {localDevices.map((d) => d.name).join(', ')} run{localDevices.length === 1 ? 's' : ''} on
          the hub host, so there&apos;s nothing to sync there — MCP servers attach per conversation
          and skills travel in the prompt.
        </p>
      ) : null}

      {syncableDevices.map((device) => {
        const rows = statuses[device.id] ?? []
        const stale = rows.filter(
          (row) => row.credentialsStale && row.credentialsStaleKind !== 'unvalidatable',
        )
        const unvalidatable = rows.filter((row) => row.credentialsStaleKind === 'unvalidatable')
        return (
          <div key={device.id} className="settings-subbox">
            <strong className="small">MCP servers on {device.name}</strong>
            {stale.length > 0 ? (
              <Banner tone="danger">
                <strong>This device still holds MCP credentials the hub has changed:</strong>{' '}
                {stale
                  .map((row) => `${row.name} (${row.credentialsStaleReason ?? 'stale credentials'})`)
                  .join('; ')}
                . The hub retries when the device reconnects and before its next run; syncing now
                does the same job.
              </Banner>
            ) : null}
            {unvalidatable.length > 0 ? (
              <Banner tone="warn">
                The hub couldn&apos;t check{' '}
                {unvalidatable
                  .map((row) => `${row.name} (${row.credentialsStaleReason ?? "it didn't validate"})`)
                  .join('; ')}
                . Nobody revoked {unvalidatable.length === 1 ? 'it' : 'them'}, so runs still
                start and the hub keeps retrying. A forced sync takes the entry off the device if
                you&apos;d rather not wait.
              </Banner>
            ) : null}
            {rows.length === 0 ? (
              <p className="muted small settings-zero-margin">No org MCP servers are defined yet.</p>
            ) : (
              <div className="settings-stack-sm">
                {rows.map((row) => (
                  <div key={row.name} className="settings-inline-row-between">
                    <div className="settings-item-title-row">
                      <strong>{row.name}</strong>
                      <Tag tone="neutral">{row.type}</Tag>
                      {row.definitionDeleted ? (
                        <Tag tone="warn">definition deleted — sync removes it</Tag>
                      ) : !row.enabled ? (
                        <Tag tone="warn">disabled by an admin — sync removes it</Tag>
                      ) : row.delivered && !row.selected ? (
                        <Tag tone="warn">on the device, not selected — sync removes it</Tag>
                      ) : row.delivered ? (
                        <Tag tone="ok">on the device</Tag>
                      ) : row.selected ? (
                        <Tag tone="accent">selected — sync delivers it</Tag>
                      ) : null}
                      {row.credentialsStale ? <Tag tone="warn">stale credentials</Tag> : null}
                    </div>
                    <Switch
                      checked={row.selected}
                      ariaLabel={`Select ${row.name} for ${device.name}`}
                      disabled={
                        selectionBusy !== null ||
                        syncingDeviceId !== null ||
                        (row.definitionDeleted && !row.selected) ||
                        (!row.enabled && !row.selected)
                      }
                      onCheckedChange={(checked) =>
                        void handleToggleSelection(device.id, row.name, checked)
                      }
                    />
                  </div>
                ))}
              </div>
            )}
            <ButtonGroup>
              <button
                type="button"
                className="secondary small"
                disabled={syncingDeviceId !== null}
                onClick={() => void handleSync(device.id)}
              >
                {syncingDeviceId === device.id
                  ? `Syncing ${device.name}…`
                  : `Sync MCPs & skills to ${device.name}`}
              </button>
              {(lastSyncDeviceId === device.id &&
                ((syncResult?.skipped.length ?? 0) > 0 ||
                  (syncResult?.failed.length ?? 0) > 0 ||
                  skillSkipped.length > 0)) ||
              unvalidatable.length > 0 ? (
                <button
                  type="button"
                  className="ghost small danger"
                  disabled={syncingDeviceId !== null}
                  title="Overwrite or delete hand-modified entries, and remove entries the hub can't validate"
                  onClick={() => void handleSync(device.id, true)}
                >
                  Force sync (hub wins)
                </button>
              ) : null}
            </ButtonGroup>
            {lastSyncDeviceId === device.id && syncResult && syncResult.skipped.length > 0 ? (
              <div className="muted small">
                Skipped: {syncResult.skipped.map((f) => `${f.name} (${f.reason})`).join(', ')}
              </div>
            ) : null}
            {lastSyncDeviceId === device.id && skillSkipped.length > 0 ? (
              <div className="muted small">
                Skills skipped: {skillSkipped.map((f) => `${f.slug} (${f.reason})`).join(', ')}
              </div>
            ) : null}
            {lastSyncDeviceId === device.id && syncResult && syncResult.failed.length > 0 ? (
              <Banner tone="danger">
                Failed: {syncResult.failed.map((f) => `${f.name} (${f.error})`).join(', ')}
              </Banner>
            ) : null}
          </div>
        )
      })}
    </SectionCard>
  )
}
