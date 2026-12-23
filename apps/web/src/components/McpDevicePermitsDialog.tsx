import { useEffect, useId, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import { Banner, Button, ButtonGroup, Dialog, EmptyState, Input, Tag } from '../ui/index.js'

export type McpDevicePermitScope = 'all' | 'selected'

export interface McpPermitDeviceOption {
  id: string
  name: string
  kind: string
  ownerUserId: string
  ownerName: string
  ownerEmail?: string | null
  disconnectedAt?: string | null
}

export interface McpDevicePermitsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  serverName: string
  serverDisplayName?: string
  initialScope: McpDevicePermitScope
  initialDeviceIds: string[]
  devices: readonly McpPermitDeviceOption[]
  loadingDevices?: boolean
  saving?: boolean
  error?: string
  onSave: (scope: McpDevicePermitScope, deviceIds: string[]) => Promise<void> | void
}

interface OwnerDeviceGroup {
  ownerUserId: string
  ownerName: string
  ownerEmail?: string | null
  devices: McpPermitDeviceOption[]
}

function compareDevices(a: McpPermitDeviceOption, b: McpPermitDeviceOption): number {
  const ownerCmp = a.ownerName.localeCompare(b.ownerName, undefined, { sensitivity: 'base' })
  if (ownerCmp !== 0) return ownerCmp
  const aDisc = Boolean(a.disconnectedAt)
  const bDisc = Boolean(b.disconnectedAt)
  if (aDisc !== bDisc) return aDisc ? 1 : -1
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
}

/**
 * Admin dialog controlling which workspace devices are permitted to install
 * and run a given approved `.mcpb` bundle or MCP server.
 */
export function McpDevicePermitsDialog({
  open,
  onOpenChange,
  serverName,
  serverDisplayName,
  initialScope,
  initialDeviceIds,
  devices,
  loadingDevices = false,
  saving = false,
  error,
  onSave,
}: McpDevicePermitsDialogProps) {
  const formId = useId()
  const radioName = useId()
  const searchInputId = useId()

  const initialIdsKey = useMemo(
    () => [...new Set(initialDeviceIds)].sort().join('\0'),
    [initialDeviceIds],
  )

  const [scope, setScope] = useState<McpDevicePermitScope>(initialScope)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set(initialDeviceIds))
  const [searchQuery, setSearchQuery] = useState('')
  const [submitError, setSubmitError] = useState('')

  useEffect(() => {
    if (!open) return
    setScope(initialScope)
    setSelectedIds(new Set(initialIdsKey ? initialIdsKey.split('\0') : []))
    setSearchQuery('')
    setSubmitError('')
  }, [open, serverName, initialScope, initialIdsKey])

  useEffect(() => {
    if (error) {
      setSubmitError('')
    }
  }, [error])

  const initialIdSet = useMemo(
    () => new Set(initialIdsKey ? initialIdsKey.split('\0') : []),
    [initialIdsKey],
  )

  const sortedDevices = useMemo(() => [...devices].sort(compareDevices), [devices])

  const trimmedQuery = searchQuery.trim().toLowerCase()

  const filteredDevices = useMemo(() => {
    if (!trimmedQuery) return sortedDevices
    return sortedDevices.filter((device) => {
      const hay = [
        device.ownerName,
        device.ownerEmail ?? '',
        device.name,
        device.kind,
        device.id,
      ]
        .join(' ')
        .toLowerCase()
      return hay.includes(trimmedQuery)
    })
  }, [sortedDevices, trimmedQuery])

  const groupedDevices = useMemo<OwnerDeviceGroup[]>(() => {
    const groups = new Map<string, OwnerDeviceGroup>()
    for (const device of filteredDevices) {
      const existing = groups.get(device.ownerUserId)
      if (existing) {
        existing.devices.push(device)
      } else {
        groups.set(device.ownerUserId, {
          ownerUserId: device.ownerUserId,
          ownerName: device.ownerName,
          ownerEmail: device.ownerEmail,
          devices: [device],
        })
      }
    }
    return Array.from(groups.values())
  }, [filteredDevices])

  const knownDeviceIdSet = useMemo(() => new Set(devices.map((d) => d.id)), [devices])

  const permittedCount = useMemo(
    () => devices.reduce((count, device) => count + (selectedIds.has(device.id) ? 1 : 0), 0),
    [devices, selectedIds],
  )

  const revokedDevices = useMemo(() => {
    if (scope !== 'selected') return [] as McpPermitDeviceOption[]
    if (initialScope === 'all') {
      return sortedDevices.filter((device) => !selectedIds.has(device.id))
    }
    return sortedDevices.filter(
      (device) => initialIdSet.has(device.id) && !selectedIds.has(device.id),
    )
  }, [scope, initialScope, sortedDevices, initialIdSet, selectedIds])

  const removedUnknownCount = useMemo(() => {
    if (scope !== 'selected' || initialScope !== 'selected') return 0
    let count = 0
    for (const id of initialIdSet) {
      if (!knownDeviceIdSet.has(id) && !selectedIds.has(id)) {
        count += 1
      }
    }
    return count
  }, [scope, initialScope, initialIdSet, knownDeviceIdSet, selectedIds])

  const totalRevokedCount = revokedDevices.length + removedUnknownCount

  function toggleDevice(deviceId: string) {
    if (saving) return
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(deviceId)) next.delete(deviceId)
      else next.add(deviceId)
      return next
    })
  }

  function handleSelectAllVisible() {
    if (saving || filteredDevices.length === 0) return
    setSelectedIds((prev) => {
      const next = new Set(prev)
      for (const device of filteredDevices) {
        next.add(device.id)
      }
      return next
    })
  }

  function handleClearVisible() {
    if (saving || filteredDevices.length === 0) return
    setSelectedIds((prev) => {
      const next = new Set(prev)
      for (const device of filteredDevices) {
        next.delete(device.id)
      }
      return next
    })
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (saving || loadingDevices) return
    setSubmitError('')
    const nextIds =
      scope === 'selected'
        ? sortedDevices.filter((device) => selectedIds.has(device.id)).map((device) => device.id)
        : []
    try {
      await onSave(scope, nextIds)
    } catch (err: unknown) {
      setSubmitError(err instanceof Error ? err.message : 'Failed to save device permits.')
    }
  }

  const label = serverDisplayName?.trim() || serverName
  const displayedError = error || submitError
  const allVisibleSelected =
    filteredDevices.length > 0 && filteredDevices.every((device) => selectedIds.has(device.id))
  const anyVisibleSelected = filteredDevices.some((device) => selectedIds.has(device.id))

  const revokePreviewNames = revokedDevices
    .slice(0, 3)
    .map((d) => `${d.ownerName} — ${d.name}`)
    .join(', ')

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (saving && !nextOpen) return
        onOpenChange(nextOpen)
      }}
      title={`Device permits — ${label}`}
      description="Control which workspace devices are allowed to install and sync this extension."
      size="md"
      dismissible={!saving}
      footer={
        <ButtonGroup align="end">
          <Button
            variant="ghost"
            disabled={saving}
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={formId}
            disabled={saving || loadingDevices}
          >
            {saving ? 'Saving…' : 'Save permits'}
          </Button>
        </ButtonGroup>
      }
    >
      <form id={formId} className="settings-stack" onSubmit={(e) => void handleSubmit(e)}>
        {displayedError ? <Banner tone="danger">{displayedError}</Banner> : null}

        <div className="settings-item-title-row">
          <span className="muted small">Extension</span>
          <strong>{label}</strong>
          {serverDisplayName && serverDisplayName !== serverName ? (
            <code className="small muted">{serverName}</code>
          ) : null}
        </div>

        <div
          className="mcp-permits-scope-group"
          role="radiogroup"
          aria-label="Device permit scope"
        >
          <label
            className={[
              'mcp-permits-scope-option',
              scope === 'all' ? 'mcp-permits-scope-option-active' : '',
            ]
              .filter(Boolean)
              .join(' ')}
          >
            <input
              type="radio"
              className="sr-only"
              name={radioName}
              value="all"
              checked={scope === 'all'}
              disabled={saving}
              onChange={() => setScope('all')}
            />
            <span className="mcp-permits-scope-title">All workspace devices</span>
            <span className="muted small">
              Any workspace member can enable and sync this extension on their paired devices.
            </span>
          </label>

          <label
            className={[
              'mcp-permits-scope-option',
              scope === 'selected' ? 'mcp-permits-scope-option-active' : '',
            ]
              .filter(Boolean)
              .join(' ')}
          >
            <input
              type="radio"
              className="sr-only"
              name={radioName}
              value="selected"
              checked={scope === 'selected'}
              disabled={saving}
              onChange={() => setScope('selected')}
            />
            <span className="mcp-permits-scope-title">Specific user devices only</span>
            <span className="muted small">
              Restrict syncing and execution to the individual devices selected below.
            </span>
          </label>
        </div>

        {scope === 'selected' ? (
          <div className="settings-stack-sm">
            {totalRevokedCount > 0 ? (
              <Banner tone="warn">
                <strong>Revocation warning:</strong>{' '}
                {initialScope === 'all'
                  ? `Switching to specific devices will revoke and uninstall this extension from ${totalRevokedCount} unpermitted device${totalRevokedCount === 1 ? '' : 's'}${revokePreviewNames ? ` (${revokePreviewNames}${revokedDevices.length > 3 ? ', …' : ''})` : ''}.`
                  : `Removing ${totalRevokedCount} device${totalRevokedCount === 1 ? '' : 's'}${revokePreviewNames ? ` (${revokePreviewNames}${revokedDevices.length > 3 ? ', …' : ''})` : ''} will revoke access and uninstall this extension from those devices on sync.`}
              </Banner>
            ) : null}

            {!loadingDevices && devices.length > 0 && permittedCount === 0 && totalRevokedCount === 0 ? (
              <Banner tone="warn">
                No devices are currently selected. This extension will remain unavailable on all
                devices until at least one device is permitted.
              </Banner>
            ) : null}

            <div className="mcp-permits-toolbar">
              <div className="mcp-permits-search">
                <label className="sr-only" htmlFor={searchInputId}>
                  Filter devices by owner or name
                </label>
                <Input
                  id={searchInputId}
                  type="search"
                  placeholder="Search by owner, email, or device name…"
                  value={searchQuery}
                  disabled={loadingDevices || saving}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
              </div>
              <ButtonGroup>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={loadingDevices || saving || filteredDevices.length === 0 || allVisibleSelected}
                  onClick={handleSelectAllVisible}
                >
                  Select all
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={loadingDevices || saving || !anyVisibleSelected}
                  onClick={handleClearVisible}
                >
                  Clear
                </Button>
              </ButtonGroup>
            </div>

            <div className="mcp-permits-summary" aria-live="polite">
              <span>
                Permitted on {permittedCount} of {devices.length} device
                {devices.length === 1 ? '' : 's'}
              </span>
              {trimmedQuery ? (
                <span>
                  Showing {filteredDevices.length} matching
                </span>
              ) : null}
            </div>

            {loadingDevices ? (
              <p className="muted small settings-zero-margin">Loading workspace devices…</p>
            ) : devices.length === 0 ? (
              <EmptyState
                title="No workspace devices found"
                description="Pair at least one user device before granting device-specific permits."
              />
            ) : filteredDevices.length === 0 ? (
              <EmptyState
                title="No matching devices"
                description={`No workspace devices match "${searchQuery.trim()}".`}
                action={
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setSearchQuery('')}
                  >
                    Reset filter
                  </Button>
                }
              />
            ) : (
              <div
                className="mcp-permits-list"
                role="group"
                aria-label="Workspace devices"
              >
                {groupedDevices.map((group) => {
                  const groupSelectedCount = group.devices.filter((d) =>
                    selectedIds.has(d.id),
                  ).length
                  return (
                    <div key={group.ownerUserId} className="mcp-permits-owner-group">
                      <div className="mcp-permits-owner-header">
                        <div className="settings-inline-row">
                          <span>{group.ownerName}</span>
                          {group.ownerEmail ? (
                            <span className="muted">{group.ownerEmail}</span>
                          ) : null}
                        </div>
                        <span>
                          {groupSelectedCount} / {group.devices.length}
                        </span>
                      </div>
                      {group.devices.map((device) => {
                        const checked = selectedIds.has(device.id)
                        const disconnected = Boolean(device.disconnectedAt)
                        const willRevoke =
                          !checked &&
                          (initialScope === 'all' || initialIdSet.has(device.id))
                        return (
                          <label
                            key={device.id}
                            className={[
                              'mcp-permits-device-row',
                              checked ? 'mcp-permits-device-row-selected' : '',
                            ]
                              .filter(Boolean)
                              .join(' ')}
                          >
                            <span className="mcp-permits-device-label">
                              <input
                                type="checkbox"
                                className="native-check"
                                checked={checked}
                                disabled={saving}
                                onChange={() => toggleDevice(device.id)}
                              />
                              <span className="mcp-permits-device-meta">
                                <span className="settings-item-title-row">
                                  <strong>
                                    {device.ownerName} — {device.name}
                                  </strong>
                                  <span className="muted small">({device.kind})</span>
                                </span>
                                {willRevoke ? (
                                  <span className="mcp-permits-revoke-note">
                                    Will revoke &amp; uninstall on save
                                  </span>
                                ) : null}
                              </span>
                            </span>
                            {disconnected ? (
                              <Tag tone="warn">Disconnected</Tag>
                            ) : (
                              <Tag tone="ok">Connected</Tag>
                            )}
                          </label>
                        )
                      })}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        ) : (
          <Banner tone="accent">
            Every current and future paired device in this workspace is permitted to enable{' '}
            <strong>{label}</strong> ({devices.length} device{devices.length === 1 ? '' : 's'}{' '}
            currently registered).
          </Banner>
        )}
      </form>
    </Dialog>
  )
}
