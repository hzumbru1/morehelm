import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type {
  Device,
  DeviceMcpStatus,
  McpImportError,
  McpServer,
  McpUserConfigField,
  ParsedMcpImportEntry,
  UserMcpCredentialSummary,
} from '@overseeker/shared'
import {
  ApiError,
  enableDeviceMcpServer,
  errorMessage,
  getDeviceMcpStatus,
  isOwnedDevice,
  listDevices,
  listMcpServers,
  listUserMcpCredentials,
  previewMcpImport,
  saveMcpServer,
} from '../api.js'
import {
  Banner,
  Button,
  ButtonGroup,
  Dialog,
  EmptyState,
  Field,
  Input,
  SectionCard,
  Select,
  Tag,
} from '../ui/index.js'

interface StagedMcpbEntry {
  key: string
  slug: string
  entry: ParsedMcpImportEntry
  displayName?: string
  description?: string
  userConfig?: McpUserConfigField[]
  selected: boolean
}

function normalizeMcpSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export interface McpExtensionsGalleryProps {
  currentUserId?: string
  refreshKey?: number
  onEnabled?: () => void
  /** Pre-staged desktop `.mcpb` bundle delivered via OS file association / open handoff. */
  stagedMcpbFile?: File | null
  /** Called once the pre-staged `.mcpb` bundle is approved or dismissed. */
  onStagedMcpbConsumed?: () => void
  /** True only for org owners/admins allowed to review and add entries to the workspace allowlist. */
  canManageAllowlist?: boolean
}

/**
 * One-click Workspace Extensions & `.mcpb` Gallery.
 *
 * Shows enabled org-approved MCP servers and `.mcpb` bundles with their
 * preserved `user_config` metadata. Clicking Enable opens a focused modal
 * asking ONLY for that extension's declared personal API keys/env vars (if any)
 * and activates + syncs it onto the member's active desktop device in one call.
 */
export function McpExtensionsGallery({
  currentUserId,
  refreshKey = 0,
  onEnabled,
  stagedMcpbFile = null,
  onStagedMcpbConsumed,
  canManageAllowlist = false,
}: McpExtensionsGalleryProps) {
  const [servers, setServers] = useState<McpServer[]>([])
  const [creds, setCreds] = useState<UserMcpCredentialSummary[]>([])
  const [devices, setDevices] = useState<Device[]>([])
  const [statuses, setStatuses] = useState<Record<string, DeviceMcpStatus[]>>({})
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const [stagedEntries, setStagedEntries] = useState<StagedMcpbEntry[]>([])
  const [stagedErrors, setStagedErrors] = useState<McpImportError[]>([])
  const [stagedPreviewBusy, setStagedPreviewBusy] = useState(false)
  const [stagedSaveBusy, setStagedSaveBusy] = useState(false)
  const [stagedForbidden, setStagedForbidden] = useState(false)
  const [stagedError, setStagedError] = useState('')
  const stagedPreviewSeqRef = useRef(0)

  const [activeServer, setActiveServer] = useState<McpServer | null>(null)
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({})
  const [modalError, setModalError] = useState('')
  const [enabling, setEnabling] = useState(false)

  const reload = useCallback(async () => {
    try {
      const [srvList, credList, devList] = await Promise.all([
        listMcpServers(),
        listUserMcpCredentials(),
        listDevices(),
      ])
      setServers(srvList.filter((s) => s.enabled))
      setCreds(credList)
      const syncable = devList.filter(
        (d) =>
          isOwnedDevice(d, currentUserId) &&
          !d.disconnectedAt &&
          d.kind === 'open-terminal',
      )
      setDevices(syncable)
      setSelectedDeviceId((prev) =>
        syncable.some((d) => d.id === prev) ? prev : (syncable[0]?.id ?? ''),
      )
      const loaded = await Promise.all(
        syncable.map(async (d) => {
          try {
            return [d.id, (await getDeviceMcpStatus(d.id)).servers] as const
          } catch {
            return null
          }
        }),
      )
      setStatuses(Object.fromEntries(loaded.filter((entry) => entry !== null)))
      setError('')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [currentUserId])

  useEffect(() => {
    void reload()
  }, [reload, refreshKey])

  // Inspect a desktop-handed `.mcpb` archive strictly for org owners/admins;
  // non-admins never invoke admin preview/save endpoints and see a read-only notice.
  useEffect(() => {
    const seq = ++stagedPreviewSeqRef.current
    setStagedEntries([])
    setStagedErrors([])
    setStagedError('')
    setStagedForbidden(false)
    if (!stagedMcpbFile) {
      setStagedPreviewBusy(false)
      return
    }
    if (!canManageAllowlist) {
      setStagedPreviewBusy(false)
      setStagedForbidden(true)
      return
    }
    let cancelled = false
    setStagedPreviewBusy(true)
    void (async () => {
      try {
        const buffer = await stagedMcpbFile.arrayBuffer()
        if (cancelled || seq !== stagedPreviewSeqRef.current) return
        const res = await previewMcpImport({
          format: 'mcpb-archive',
          archiveBase64: arrayBufferToBase64(buffer),
        })
        if (cancelled || seq !== stagedPreviewSeqRef.current) return
        const nextEntries: StagedMcpbEntry[] = []
        const nextErrors: McpImportError[] = [...res.errors]
        for (const entry of res.entries) {
          const slug = normalizeMcpSlug(entry.name)
          if (!slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
            nextErrors.push({
              name: entry.name,
              message: `${stagedMcpbFile.name}: could not derive a valid lowercase org MCP slug`,
            })
            continue
          }
          const patchedEntry: ParsedMcpImportEntry =
            entry.type === 'local' &&
            (!entry.args || entry.args.length === 0) &&
            res.manifest?.entryPoint
              ? { ...entry, args: [res.manifest.entryPoint] }
              : entry
          const userConfig = entry.userConfig ?? res.manifest?.userConfig
          const displayName = entry.displayName ?? res.manifest?.displayName
          const description = entry.description ?? res.manifest?.description
          nextEntries.push({
            key: `${stagedMcpbFile.name}:${slug}:${entry.type}:${entry.url ?? entry.command ?? ''}`,
            slug,
            entry: patchedEntry,
            ...(displayName ? { displayName } : {}),
            ...(description ? { description } : {}),
            ...(userConfig && userConfig.length > 0 ? { userConfig } : {}),
            selected: true,
          })
        }
        setStagedEntries(nextEntries)
        setStagedErrors(nextErrors)
      } catch (err: unknown) {
        if (cancelled || seq !== stagedPreviewSeqRef.current) return
        if (err instanceof ApiError && err.status === 403) {
          setStagedForbidden(true)
        } else {
          setStagedError(errorMessage(err))
        }
      } finally {
        if (!cancelled && seq === stagedPreviewSeqRef.current) {
          setStagedPreviewBusy(false)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [stagedMcpbFile, canManageAllowlist])

  function dismissStagedMcpb() {
    if (stagedSaveBusy) return
    setStagedEntries([])
    setStagedErrors([])
    setStagedError('')
    setStagedForbidden(false)
    onStagedMcpbConsumed?.()
  }

  async function handleApproveStagedMcpb() {
    if (!canManageAllowlist || stagedSaveBusy || stagedPreviewBusy) return
    const chosen = stagedEntries.filter((item) => item.selected)
    if (chosen.length === 0) return
    setStagedSaveBusy(true)
    setStagedError('')
    setError('')
    setNotice('')
    const savedSlugs: string[] = []
    const saveErrors: McpImportError[] = []

    for (const item of chosen) {
      try {
        const metaPayload = {
          ...(item.displayName ? { displayName: item.displayName } : {}),
          ...(item.description ? { description: item.description } : {}),
          ...(item.userConfig && item.userConfig.length > 0
            ? { userConfig: item.userConfig }
            : {}),
        }
        if (item.entry.type === 'remote') {
          if (!item.entry.url) {
            saveErrors.push({ name: item.slug, message: 'remote MCP entry is missing url' })
            continue
          }
          await saveMcpServer(item.slug, {
            type: 'remote',
            url: item.entry.url,
            enabled: true,
            ...metaPayload,
          })
        } else {
          const cmd = [item.entry.command ?? '', ...(item.entry.args ?? [])].filter(Boolean)
          if (cmd.length === 0) {
            saveErrors.push({ name: item.slug, message: 'local MCP entry is missing command' })
            continue
          }
          await saveMcpServer(item.slug, {
            type: 'local',
            command: cmd,
            enabled: true,
            ...metaPayload,
          })
        }
        savedSlugs.push(item.slug)
      } catch (err: unknown) {
        if (err instanceof ApiError && err.status === 403) {
          setStagedForbidden(true)
          setStagedEntries([])
          setStagedSaveBusy(false)
          return
        }
        saveErrors.push({ name: item.slug, message: errorMessage(err) })
      }
    }

    if (savedSlugs.length > 0) {
      await reload()
      onEnabled?.()
      setNotice(
        `Approved ${savedSlugs.length} extension${savedSlugs.length === 1 ? '' : 's'} from ${stagedMcpbFile?.name ?? '.mcpb bundle'} (${savedSlugs.join(', ')}). Enable below to sync onto your desktop device.`,
      )
      if (saveErrors.length === 0) {
        setStagedEntries([])
        setStagedErrors([])
        onStagedMcpbConsumed?.()
      } else {
        const savedSet = new Set(savedSlugs)
        setStagedEntries((prev) => prev.filter((item) => !savedSet.has(item.slug)))
      }
    }
    if (saveErrors.length > 0) {
      setStagedErrors(saveErrors)
    }
    setStagedSaveBusy(false)
  }

  const activeDevice = devices.find((d) => d.id === selectedDeviceId) ?? devices[0] ?? null
  const activeDeviceStatuses = activeDevice ? (statuses[activeDevice.id] ?? []) : []

  function openEnableModal(server: McpServer) {
    const initial: Record<string, string> = {}
    for (const field of server.userConfig ?? []) {
      initial[field.key] = ''
    }
    setActiveServer(server)
    setFieldValues(initial)
    setModalError('')
    setError('')
    setNotice('')
  }

  function closeModal() {
    if (enabling) return
    setActiveServer(null)
    setFieldValues({})
    setModalError('')
  }

  async function handleConfirmEnable(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!activeServer || !activeDevice || enabling) return
    const declared: readonly McpUserConfigField[] = activeServer.userConfig ?? []
    const existingCred = creds.find((c) => c.serverName === activeServer.name)
    const hasSavedCred = Boolean(
      existingCred && (existingCred.hasEnvironment || existingCred.hasHeaders),
    )

    const values: Record<string, string> = {}
    for (const field of declared) {
      const val = (fieldValues[field.key] ?? '').trim()
      if (field.required && !val && !hasSavedCred) {
        setModalError(`${field.label} is required before enabling this extension.`)
        return
      }
      if (val) values[field.key] = val
    }

    setEnabling(true)
    setModalError('')
    try {
      const result = await enableDeviceMcpServer(activeDevice.id, activeServer.name, {
        ...(Object.keys(values).length > 0 ? { values } : {}),
      })
      const displayName = activeServer.displayName ?? activeServer.name
      const failedEntry = result.sync.failed.find((f) => f.name === activeServer.name)
      const skippedEntry = result.sync.skipped.find((s) => s.name === activeServer.name)
      if (failedEntry) {
        setModalError(`Saved selection, but syncing to ${activeDevice.name} failed: ${failedEntry.error}`)
      } else if (skippedEntry) {
        setModalError(`Saved selection, but ${activeDevice.name} skipped delivery: ${skippedEntry.reason}`)
      } else {
        setNotice(
          `Enabled "${displayName}" on ${activeDevice.name}` +
            (result.credentialsSaved ? ' with your sealed personal credentials.' : '.'),
        )
        setActiveServer(null)
        setFieldValues({})
      }
      await reload()
      onEnabled?.()
    } catch (err) {
      setModalError(errorMessage(err))
    } finally {
      setEnabling(false)
    }
  }

  const activeCred = activeServer
    ? creds.find((c) => c.serverName === activeServer.name)
    : undefined
  const activeHasSavedCred = Boolean(
    activeCred && (activeCred.hasEnvironment || activeCred.hasHeaders),
  )

  return (
    <SectionCard
      title="Workspace Extensions & .mcpb Gallery"
      ariaLabel="Workspace Extensions Gallery"
      description="Approved workspace MCP servers and .mcpb extension bundles ready for 1-click setup on your desktop device. Personal API keys are sealed per user under INSTANCE_SECRET_KEY and never shared with other members."
    >
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}

      {stagedMcpbFile ? (
        !canManageAllowlist || stagedForbidden ? (
          <Banner
            tone="warn"
            role="status"
            action={
              <Button variant="ghost" size="sm" onClick={dismissStagedMcpb}>
                Dismiss
              </Button>
            }
          >
            <strong>
              Admin approval required for <code>{stagedMcpbFile.name}</code>.
            </strong>{' '}
            Only workspace owners and admins can add new <code>.mcpb</code> extension bundles to
            the organization allowlist. Share this bundle with an administrator; once approved, it
            will appear below for 1-click setup.
          </Banner>
        ) : (
          <div className="settings-subbox" role="region" aria-label="Staged desktop .mcpb bundle review">
            <div className="settings-inline-row-between">
              <div className="settings-item-title-row">
                <strong className="small">Staged .mcpb bundle: {stagedMcpbFile.name}</strong>
                <Tag tone="accent">{formatByteSize(stagedMcpbFile.size)}</Tag>
                <Tag tone="neutral">Admin review required</Tag>
              </div>
              <Button
                variant="ghost"
                size="sm"
                disabled={stagedSaveBusy}
                onClick={dismissStagedMcpb}
              >
                Dismiss
              </Button>
            </div>

            <p className="muted small settings-zero-margin">
              Opened from Overseeker Desktop. Review the extracted manifest below before adding this
              extension to the workspace allowlist — nothing is installed or executed until approved.
            </p>

            {stagedPreviewBusy ? (
              <p className="muted small settings-zero-margin">Inspecting .mcpb archive…</p>
            ) : null}

            {stagedError ? <Banner tone="danger">{stagedError}</Banner> : null}

            {stagedEntries.length > 0 ? (
              <div className="settings-stack-sm">
                {stagedEntries.map((item) => (
                  <div key={item.key} className="mcp-preview-entry small">
                    <div className="settings-item-title-row">
                      <label className="settings-inline-row">
                        <input
                          type="checkbox"
                          checked={item.selected}
                          disabled={stagedSaveBusy}
                          onChange={(e) => {
                            const checked = e.target.checked
                            setStagedEntries((prev) =>
                              prev.map((row) =>
                                row.key === item.key ? { ...row, selected: checked } : row,
                              ),
                            )
                          }}
                        />
                        <strong>{item.displayName ?? item.slug}</strong>
                      </label>
                      <code className="small muted">{item.slug}</code>
                      <Tag tone="neutral">{item.entry.type}</Tag>
                      {item.userConfig && item.userConfig.length > 0 ? (
                        <Tag tone="accent">
                          {item.userConfig.length} user field{item.userConfig.length === 1 ? '' : 's'}
                        </Tag>
                      ) : null}
                      {item.entry.url ? (
                        <code className="settings-break-all">{item.entry.url}</code>
                      ) : item.entry.command ? (
                        <code className="settings-break-all">
                          {[item.entry.command, ...(item.entry.args ?? [])].join(' ')}
                        </code>
                      ) : null}
                    </div>
                    {item.description ? (
                      <div className="muted small">{item.description}</div>
                    ) : null}
                    {item.entry.warnings.map((w, idx) => (
                      <div key={`${item.key}-w-${idx}`} className="muted small">
                        Warning ({w.code}): {w.message}
                      </div>
                    ))}
                  </div>
                ))}

                <ButtonGroup>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={
                      stagedSaveBusy ||
                      stagedPreviewBusy ||
                      !stagedEntries.some((item) => item.selected)
                    }
                    onClick={() => void handleApproveStagedMcpb()}
                  >
                    {stagedSaveBusy
                      ? 'Approving…'
                      : 'Approve & add to workspace allowlist'}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={stagedSaveBusy}
                    onClick={dismissStagedMcpb}
                  >
                    Cancel
                  </Button>
                </ButtonGroup>
              </div>
            ) : null}

            {stagedErrors.length > 0 ? (
              <Banner tone="danger">
                <div className="settings-stack-sm">
                  <strong>Rejected entries ({stagedErrors.length}):</strong>
                  {stagedErrors.map((errItem, idx) => (
                    <div key={`${errItem.name}-se-${idx}`}>
                      <code>{errItem.name}</code>: {errItem.message}
                    </div>
                  ))}
                </div>
              </Banner>
            ) : null}
          </div>
        )
      ) : null}

      {devices.length > 1 ? (
        <div className="settings-inline-row-between">
          <Field label="Target desktop device" htmlFor="mcp-gallery-device">
            <Select
              id="mcp-gallery-device"
              value={selectedDeviceId}
              onChange={(e) => setSelectedDeviceId(e.target.value)}
            >
              {devices.map((device) => (
                <option key={device.id} value={device.id}>
                  {device.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>
      ) : null}

      {!loading && devices.length === 0 ? (
        <Banner tone="accent">
          Pair and connect a desktop (open-terminal) device to activate extensions in 1 click. Hub-local
          chats attach remote MCPs per conversation from the chat Tools menu.
        </Banner>
      ) : null}

      {loading ? (
        <p className="muted small settings-zero-margin">Loading workspace extensions…</p>
      ) : servers.length === 0 ? (
        <EmptyState
          title="No approved extensions yet"
          description="Workspace owners and admins can import .mcpb bundles or stage starter MCP servers under Settings → Providers & models."
        />
      ) : (
        <ul className="list settings-list-flush">
          {servers.map((server) => {
            const cred = creds.find((c) => c.serverName === server.name)
            const hasPersonal = Boolean(cred && (cred.hasEnvironment || cred.hasHeaders))
            const devStatus = activeDeviceStatuses.find((s) => s.name === server.name)
            const isActiveOnDevice = Boolean(
              devStatus && devStatus.selected && devStatus.delivered && !devStatus.credentialsStale,
            )
            const declaredFields = server.userConfig ?? []
            const requiredCount = declaredFields.filter((f) => f.required).length
            return (
              <li key={server.name} className="settings-item-row">
                <div className="settings-item-main">
                  <div className="settings-item-title-row">
                    <strong>{server.displayName ?? server.name}</strong>
                    {server.displayName && server.displayName !== server.name ? (
                      <code className="small muted">{server.name}</code>
                    ) : null}
                    <Tag tone="neutral">{server.type}</Tag>
                    {declaredFields.length > 0 ? (
                      <Tag tone="accent">
                        {requiredCount > 0
                          ? `${requiredCount} personal key${requiredCount === 1 ? '' : 's'}`
                          : `${declaredFields.length} option${declaredFields.length === 1 ? '' : 's'}`}
                      </Tag>
                    ) : (
                      <Tag tone="neutral">Zero-config</Tag>
                    )}
                    {isActiveOnDevice ? (
                      <Tag tone="ok">Enabled on {activeDevice?.name}</Tag>
                    ) : devStatus?.selected ? (
                      <Tag tone="warn">Selected (sync pending)</Tag>
                    ) : null}
                    {hasPersonal ? <Tag tone="ok">Key saved</Tag> : null}
                  </div>
                  {server.description ? (
                    <div className="muted small">{server.description}</div>
                  ) : null}
                  <div className="muted small settings-break-all">
                    {server.type === 'remote'
                      ? `Endpoint: ${server.url ?? '(none)'}`
                      : `Command: ${server.command?.join(' ') ?? '(none)'}`}
                  </div>
                </div>
                <ButtonGroup>
                  <button
                    type="button"
                    className={isActiveOnDevice ? 'secondary small' : 'primary small'}
                    disabled={!activeDevice}
                    onClick={() => openEnableModal(server)}
                  >
                    {isActiveOnDevice ? 'Configure' : 'Enable'}
                  </button>
                </ButtonGroup>
              </li>
            )
          })}
        </ul>
      )}

      <Dialog
        open={activeServer !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) closeModal()
        }}
        title={
          activeServer
            ? `Enable ${activeServer.displayName ?? activeServer.name}`
            : 'Enable extension'
        }
        description={
          activeDevice
            ? `Activate and sync this extension on ${activeDevice.name}.`
            : 'Select a connected desktop device to activate this extension.'
        }
        size="md"
        footer={
          <ButtonGroup align="end">
            <button
              type="button"
              className="ghost"
              disabled={enabling}
              onClick={closeModal}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="mcp-extension-enable-form"
              className="primary"
              disabled={enabling || !activeDevice}
            >
              {enabling ? 'Enabling…' : 'Enable & sync'}
            </button>
          </ButtonGroup>
        }
      >
        {activeServer ? (
          <form
            id="mcp-extension-enable-form"
            className="settings-stack"
            onSubmit={(e) => void handleConfirmEnable(e)}
          >
            {modalError ? <Banner tone="danger">{modalError}</Banner> : null}

            {activeServer.description ? (
              <p className="muted small settings-zero-margin">{activeServer.description}</p>
            ) : null}

            {devices.length > 1 ? (
              <Field label="Device" htmlFor="mcp-enable-modal-device">
                <Select
                  id="mcp-enable-modal-device"
                  value={selectedDeviceId}
                  onChange={(e) => setSelectedDeviceId(e.target.value)}
                >
                  {devices.map((device) => (
                    <option key={device.id} value={device.id}>
                      {device.name}
                    </option>
                  ))}
                </Select>
              </Field>
            ) : null}

            {(activeServer.userConfig?.length ?? 0) > 0 ? (
              <div className="settings-stack-sm">
                {activeHasSavedCred ? (
                  <Banner tone="accent">
                    You already have saved personal credentials for this extension. Leave fields
                    blank to keep your existing sealed values, or enter new ones to rotate them.
                  </Banner>
                ) : null}
                {(activeServer.userConfig ?? []).map((field) => {
                  const inputId = `mcp-ext-field-${field.key}`
                  const labelText = field.required && !activeHasSavedCred
                    ? `${field.label} (required)`
                    : field.label
                  const targetHint =
                    field.targetKey && field.targetKey !== field.key
                      ? `Maps to ${field.targetKey}`
                      : `Sets ${field.key}`
                  const hint = field.description
                    ? `${field.description} (${targetHint})`
                    : targetHint
                  return (
                    <Field
                      key={field.key}
                      label={labelText}
                      hint={hint}
                      htmlFor={inputId}
                    >
                      <Input
                        id={inputId}
                        type={field.sensitive ? 'password' : 'text'}
                        autoComplete="off"
                        value={fieldValues[field.key] ?? ''}
                        onChange={(e) =>
                          setFieldValues((prev) => ({ ...prev, [field.key]: e.target.value }))
                        }
                        placeholder={
                          activeHasSavedCred && field.sensitive
                            ? 'Leave blank to keep saved secret'
                            : field.sensitive
                              ? 'Sealed per user under INSTANCE_SECRET_KEY'
                              : ''
                        }
                        required={field.required && !activeHasSavedCred}
                      />
                    </Field>
                  )
                })}
              </div>
            ) : (
              <p className="muted small settings-zero-margin">
                No personal API keys are required for this extension. Clicking{' '}
                <strong>Enable &amp; sync</strong> binds your consent and delivers it to{' '}
                <strong>{activeDevice?.name ?? 'your device'}</strong>.
              </p>
            )}
          </form>
        ) : null}
      </Dialog>
    </SectionCard>
  )
}
