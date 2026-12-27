import { useEffect, useState } from 'react'
import type {
  Device,
  DeviceMcpStatus,
  McpSyncResult,
} from '@morehelm/shared'
import {
  errorMessage,
  getDeviceMcpStatus,
  isOwnedDevice,
  listDevices,
  syncDeviceMcpServers,
  syncDeviceOrgSkills,
  updateDeviceMcpSelection,
} from '../api.js'
import { Banner, ButtonGroup, SectionCard, Switch, Tag } from '../ui/index.js'

interface McpDeviceSyncProps {
  currentUserId?: string
  refreshKey: string
  /** Called after a sync, so the server list can show what is on now. */
  onChanged: () => void
}

/** Which MCP servers each of your computers holds, and the button that brings one up to date. */
export function McpDeviceSync({ currentUserId, refreshKey, onChanged }: McpDeviceSyncProps) {
  const [devices, setDevices] = useState<Device[]>([])
  const [syncingDeviceId, setSyncingDeviceId] = useState<string | null>(null)
  const [syncResult, setSyncResult] = useState<McpSyncResult | null>(null)
  const [statuses, setStatuses] = useState<Record<string, DeviceMcpStatus[]>>({})
  const [selectionBusy, setSelectionBusy] = useState<string | null>(null)
  const [lastSyncDeviceId, setLastSyncDeviceId] = useState<string | null>(null)
  const [skillSkipped, setSkillSkipped] = useState<Array<{ slug: string; reason: string }>>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  async function reload() {
    try {
      const mine = (await listDevices()).filter((d) => isOwnedDevice(d, currentUserId) && !d.disconnectedAt)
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
  }, [currentUserId, refreshKey])

  async function handleToggleSelection(deviceId: string, name: string, selected: boolean) {
    const key = `${deviceId}:${name}`
    if (selectionBusy) return
    setSelectionBusy(key)
    setError('')
    try {
      const fresh = await updateDeviceMcpSelection(deviceId, name, selected)
      setStatuses((prev) => ({ ...prev, [deviceId]: fresh.servers }))
      await handleSync(deviceId)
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
        `Synced ${result.synced.length} MCP server(s)` +
          (result.removed.length > 0
            ? `, removed ${result.removed.length} (${result.removed.join(', ')})`
            : '') +
          (skillRes
            ? `, synced ${skillRes.synced.length} skill(s)` +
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
      onChanged()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSyncingDeviceId(null)
    }
  }

  const syncableDevices = devices.filter((d) => d.kind === 'open-terminal')
  const localDevices = devices.filter((d) => d.kind !== 'open-terminal')

  if (devices.length === 0 && !error) return null

  return (
    <SectionCard
      title="On your computers"
      description="Switch tools on or off for each computer. Sync also brings its skills up to date."
    >
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}
      {localDevices.length > 0 ? (
        <p className="muted small settings-zero-margin">
          {localDevices.map((d) => d.name).join(', ')} run{localDevices.length === 1 ? 's' : ''} on
          the hub itself, so there&apos;s nothing to sync. Choose tools in each chat instead.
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
            <strong className="small">{device.name}</strong>
            {stale.length > 0 ? (
              <Banner tone="danger">
                <strong>This computer still has a key that has changed:</strong>{' '}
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
              <p className="muted small settings-zero-margin">Nothing to choose from yet.</p>
            ) : (
              <div className="settings-stack-sm">
                {rows.map((row) => (
                  <div key={row.name} className="settings-inline-row-between">
                    <div className="settings-item-title-row">
                      <strong>{row.name}</strong>
                      {row.definitionDeleted ? (
                        <Tag tone="warn">deleted: sync to remove it</Tag>
                      ) : !row.enabled ? (
                        <Tag tone="warn">turned off by an admin: sync to remove it</Tag>
                      ) : row.delivered && !row.selected ? (
                        <Tag tone="warn">off: sync to remove it</Tag>
                      ) : row.delivered ? (
                        <Tag tone="ok">on</Tag>
                      ) : row.selected ? (
                        <Tag tone="accent">sync to turn it on</Tag>
                      ) : null}
                      {row.credentialsStale ? <Tag tone="warn">old key</Tag> : null}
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
                  : `Sync ${device.name}`}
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
                  Replace local changes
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
