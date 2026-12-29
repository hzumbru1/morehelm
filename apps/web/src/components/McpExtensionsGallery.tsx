import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type {
  Device,
  DeviceMcpStatus,
  McpBundleStats,
  McpImportError,
  McpCheckResult,
  McpServer,
  McpUserConfigField,
  OrgPermitDevice,
  ParsedMcpImportEntry,
  StarterCatalogItem,
  UserMcpCredentialSummary,
} from '@morehelm/shared'
import {
  ApiError,
  deleteMcpServer,
  checkDeviceMcpServer,
  enableDeviceMcpServer,
  errorMessage,
  getDeviceMcpStatus,
  isOwnedDevice,
  listDevices,
  listMcpPermitDevices,
  listMcpServers,
  listUserMcpCredentials,
  previewMcpImport,
  saveMcpServer,
  syncDeviceMcpServers,
  updateDeviceMcpSelection,
  updateMcpServerDevicePermits,
  uploadMcpServerBundle,
} from '../api.js'
import {
  Banner,
  Button,
  ButtonGroup,
  Dialog,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  EmptyState,
  Field,
  FoldedSection,
  Icon,
  Input,
  Select,
  SettingsGroup,
  SettingsItemRow,
  StatusDot,
  Switch,
  Tag,
} from '../ui/index.js'
import { Hint } from './Hint.js'
import { DEFAULT_MCPB_MAX_BYTES, McpbDropzone } from './McpbDropzone.js'
import { BrandIcon } from './BrandIcon.js'
import {
  McpDevicePermitsDialog,
  type McpDevicePermitScope,
} from './McpDevicePermitsDialog.js'
import { McpKeyDialog, type DeviceSyncPendingItem } from './McpKeyDialog.js'
import { McpServerDialog } from './McpServerDialog.js'
import { McpStarterCatalogGrid } from './McpStarterCatalogGrid.js'

interface StagedMcpbEntry {
  key: string
  slug: string
  entry: ParsedMcpImportEntry
  displayName?: string
  description?: string
  userConfig?: McpUserConfigField[]
  selected: boolean
}

interface OwnerDeviceGroup {
  ownerUserId: string
  ownerName: string
  ownerEmail?: string | null
  devices: OrgPermitDevice[]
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

function comparePermitDevices(a: OrgPermitDevice, b: OrgPermitDevice): number {
  const ownerCmp = a.ownerName.localeCompare(b.ownerName, undefined, { sensitivity: 'base' })
  if (ownerCmp !== 0) return ownerCmp
  const aDisc = Boolean(a.disconnectedAt)
  const bDisc = Boolean(b.disconnectedAt)
  if (aDisc !== bDisc) return aDisc ? 1 : -1
  return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
}

function isServerPermittedOnDevice(
  server: McpServer,
  deviceId: string | null | undefined,
  devStatus?: DeviceMcpStatus,
): boolean {
  if (!deviceId) return true
  if (devStatus?.permitted === false) return false
  if (server.deviceScope === 'selected') {
    return server.allowedDeviceIds.includes(deviceId)
  }
  return true
}

export interface McpExtensionsGalleryProps {
  currentUserId?: string
  refreshKey?: string
  /** Called after servers, keys or what a computer holds changed. */
  onChanged?: () => void
  /** Pre-staged desktop `.mcpb` bundle delivered via OS file association / open handoff. */
  stagedMcpbFile?: File | null
  /** Called once the pre-staged `.mcpb` bundle is approved or dismissed. */
  onStagedMcpbConsumed?: () => void
  /** True only for org owners/admins allowed to review and add entries to the workspace allowlist. */
  canManageAllowlist?: boolean
}

/** What the last Check found on one computer. */
function McpCheckReport({ device, check }: { device: string; check: McpCheckResult | 'busy' | undefined }) {
  if (!check) return null
  if (check === 'busy') {
    return (
      <p className="muted small settings-zero-margin" role="status">
        Checking on {device}… the first run can take a minute.
      </p>
    )
  }
  if (!check.ok) {
    return (
      <Banner tone="danger">
        <span className="settings-break-all">
          Did not work on {device}: {check.error}
        </span>
      </Banner>
    )
  }
  return (
    <Banner tone="ok">
      Connected on {device}. {check.tools.length === 1 ? '1 tool' : `${check.tools.length} tools`}
      {check.tools.length > 0 ? (
        <span className="settings-break-all">: {check.tools.map((tool) => tool.name).join(', ')}</span>
      ) : (
        '.'
      )}
    </Banner>
  )
}

/**
 * The workspace's MCP servers, one row each: turn it on for your computer, save
 * your own key and, for owners and admins, edit, delete and limit it to some
 * computers. Admins add servers below the list from the ready-made ones, a
 * `.mcpb` or JSON file, pasted JSON, or a command or address.
 */
export function McpExtensionsGallery({
  currentUserId,
  refreshKey = '',
  onChanged,
  stagedMcpbFile = null,
  onStagedMcpbConsumed,
  canManageAllowlist = false,
}: McpExtensionsGalleryProps) {
  const stagedScopeRadioName = useId()
  const stagedDeviceSearchId = useId()

  const [servers, setServers] = useState<McpServer[]>([])
  const [creds, setCreds] = useState<UserMcpCredentialSummary[]>([])
  const [devices, setDevices] = useState<Device[]>([])
  const [statuses, setStatuses] = useState<Record<string, DeviceMcpStatus[]>>({})
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // Staged file from either local dropzone upload or desktop OS file handoff.
  const [uploadedFile, setUploadedFile] = useState<File | null>(null)
  const [stagedEntries, setStagedEntries] = useState<StagedMcpbEntry[]>([])
  const [stagedErrors, setStagedErrors] = useState<McpImportError[]>([])
  const [stagedBundleStats, setStagedBundleStats] = useState<McpBundleStats | null>(null)
  const [stagedArchiveBase64, setStagedArchiveBase64] = useState<string | null>(null)
  const [stagedIsArchive, setStagedIsArchive] = useState(false)
  const [stagedPreviewBusy, setStagedPreviewBusy] = useState(false)
  const [stagedSaveBusy, setStagedSaveBusy] = useState(false)
  const [stagedForbidden, setStagedForbidden] = useState(false)
  const [stagedError, setStagedError] = useState('')
  const [stagedScope, setStagedScope] = useState<McpDevicePermitScope>('all')
  const [stagedAllowedDeviceIds, setStagedAllowedDeviceIds] = useState<string[]>([])
  const [stagedDeviceSearch, setStagedDeviceSearch] = useState('')
  const stagedPreviewSeqRef = useRef(0)

  // Admin per-device permits state (shared between staged approval picker & Device access dialog).
  const [permitDevices, setPermitDevices] = useState<OrgPermitDevice[]>([])
  const [permitDevicesLoading, setPermitDevicesLoading] = useState(false)
  const [permitDevicesError, setPermitDevicesError] = useState('')
  const [permitsServer, setPermitsServer] = useState<McpServer | null>(null)
  const [permitsSaving, setPermitsSaving] = useState(false)
  const [permitsError, setPermitsError] = useState('')

  // 1-click enable modal state.
  const [activeServer, setActiveServer] = useState<McpServer | null>(null)
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({})
  const [modalError, setModalError] = useState('')
  const [enabling, setEnabling] = useState(false)

  // Adding, editing and deleting servers (owners and admins), and your own key.
  const [adding, setAdding] = useState(false)
  const [pasted, setPasted] = useState('')
  const [starterBusySlug, setStarterBusySlug] = useState<string | null>(null)
  const [editing, setEditing] = useState<McpServer | 'new' | null>(null)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [confirmingCheck, setConfirmingCheck] = useState<string | null>(null)
  // Keyed by computer and server: an answer from one computer says nothing about another.
  const [checks, setChecks] = useState<Record<string, McpCheckResult | 'busy'>>({})
  const [turningOff, setTurningOff] = useState<string | null>(null)
  const [keyServer, setKeyServer] = useState<McpServer | null>(null)
  const [pendingKeyDevices, setPendingKeyDevices] = useState<DeviceSyncPendingItem[]>([])

  const reload = useCallback(async () => {
    try {
      const [srvList, credList, devList] = await Promise.all([
        listMcpServers(),
        listUserMcpCredentials(),
        listDevices(),
      ])
      setServers(canManageAllowlist ? srvList : srvList.filter((s) => s.enabled))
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
  }, [currentUserId, canManageAllowlist])

  useEffect(() => {
    void reload()
  }, [reload, refreshKey])

  const loadPermitDevices = useCallback(async () => {
    if (!canManageAllowlist) return
    setPermitDevicesLoading(true)
    setPermitDevicesError('')
    try {
      const list = await listMcpPermitDevices()
      setPermitDevices(list)
    } catch (err: unknown) {
      setPermitDevicesError(errorMessage(err))
    } finally {
      setPermitDevicesLoading(false)
    }
  }, [canManageAllowlist])

  // If MoreHelm Desktop delivers a fresh OS-opened `.mcpb` file, prioritize it
  // over any previous local upload selection.
  useEffect(() => {
    if (stagedMcpbFile) {
      setUploadedFile(null)
    }
  }, [stagedMcpbFile])

  const activeStagedFile = uploadedFile ?? stagedMcpbFile
  const stagedSource: 'upload' | 'desktop' = uploadedFile ? 'upload' : 'desktop'

  // Inspect staged `.mcpb` archive or `manifest.json` strictly for org owners/admins;
  // non-admins never invoke admin preview/save endpoints and see a read-only notice.
  useEffect(() => {
    const seq = ++stagedPreviewSeqRef.current
    setStagedEntries([])
    setStagedErrors([])
    setStagedBundleStats(null)
    setStagedArchiveBase64(null)
    setStagedIsArchive(false)
    setStagedError('')
    setStagedForbidden(false)
    setStagedScope('all')
    setStagedAllowedDeviceIds([])
    setStagedDeviceSearch('')
    if (!activeStagedFile) {
      setStagedPreviewBusy(false)
      return
    }
    if (!canManageAllowlist) {
      setStagedPreviewBusy(false)
      setStagedForbidden(true)
      return
    }
    if (activeStagedFile.size === 0) {
      setStagedPreviewBusy(false)
      setStagedError(`"${activeStagedFile.name}" is empty. Choose a valid .mcpb or .json file.`)
      return
    }
    if (activeStagedFile.size > DEFAULT_MCPB_MAX_BYTES) {
      setStagedPreviewBusy(false)
      setStagedError(
        `"${activeStagedFile.name}" (${formatByteSize(activeStagedFile.size)}) exceeds the 25 MiB upload limit.`,
      )
      return
    }

    let cancelled = false
    setStagedPreviewBusy(true)
    void (async () => {
      try {
        const lower = activeStagedFile.name.toLowerCase()
        const isArchive = lower.endsWith('.mcpb') || lower.endsWith('.zip')
        let archiveBase64: string | null = null
        let res
        if (isArchive) {
          const buffer = await activeStagedFile.arrayBuffer()
          if (cancelled || seq !== stagedPreviewSeqRef.current) return
          archiveBase64 = arrayBufferToBase64(buffer)
          res = await previewMcpImport({
            format: 'mcpb-archive',
            archiveBase64,
          })
        } else {
          const text = await activeStagedFile.text()
          if (cancelled || seq !== stagedPreviewSeqRef.current) return
          const inferredFormat: 'mcpServers' | 'mcpb' =
            lower.includes('manifest') || text.includes('"manifest_version"')
              ? 'mcpb'
              : 'mcpServers'
          res = await previewMcpImport({
            format: inferredFormat,
            content: text,
          })
        }
        if (cancelled || seq !== stagedPreviewSeqRef.current) return
        const nextEntries: StagedMcpbEntry[] = []
        const nextErrors: McpImportError[] = [...res.errors]
        for (const entry of res.entries) {
          const slug = normalizeMcpSlug(entry.name)
          if (!slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
            nextErrors.push({
              name: entry.name,
              message: `${activeStagedFile.name}: could not derive a valid lowercase org MCP slug`,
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
            key: `${activeStagedFile.name}:${slug}:${entry.type}:${entry.url ?? entry.command ?? ''}`,
            slug,
            entry: patchedEntry,
            ...(displayName ? { displayName } : {}),
            ...(description ? { description } : {}),
            ...(userConfig && userConfig.length > 0 ? { userConfig } : {}),
            selected: true,
          })
        }
        setStagedIsArchive(isArchive)
        setStagedArchiveBase64(archiveBase64)
        setStagedBundleStats(res.bundleStats ?? null)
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
  }, [activeStagedFile, canManageAllowlist])

  function handleDropzoneFileSelected(file: File) {
    if (!canManageAllowlist || stagedSaveBusy) return
    setNotice('')
    setError('')
    setAdding(false)
    setUploadedFile(file)
  }

  function handleStagedScopeChange(nextScope: McpDevicePermitScope) {
    if (stagedSaveBusy) return
    setStagedScope(nextScope)
    if (nextScope === 'selected') {
      void loadPermitDevices()
    }
  }

  function dismissStagedMcpb() {
    if (stagedSaveBusy) return
    setStagedEntries([])
    setStagedErrors([])
    setStagedBundleStats(null)
    setStagedArchiveBase64(null)
    setStagedIsArchive(false)
    setStagedError('')
    setStagedForbidden(false)
    setStagedScope('all')
    setStagedAllowedDeviceIds([])
    setStagedDeviceSearch('')
    if (uploadedFile) {
      setUploadedFile(null)
    } else if (stagedMcpbFile) {
      onStagedMcpbConsumed?.()
    }
  }

  async function handleApproveStagedMcpb() {
    if (!canManageAllowlist || stagedSaveBusy || stagedPreviewBusy) return
    const chosen = stagedEntries.filter((item) => item.selected)
    if (chosen.length === 0) return
    setStagedSaveBusy(true)
    setStagedError('')
    setError('')
    setNotice('')

    const fullyApprovedSlugs: string[] = []
    const saveErrors: McpImportError[] = []
    let anyDefinitionSaved = false

    const scopePayload =
      stagedScope === 'selected'
        ? {
            deviceScope: 'selected' as const,
            allowedDeviceIds: stagedAllowedDeviceIds,
          }
        : {
            deviceScope: 'all' as const,
          }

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
            ...scopePayload,
          })
          anyDefinitionSaved = true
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
            ...scopePayload,
          })
          anyDefinitionSaved = true

          if (stagedIsArchive && stagedArchiveBase64) {
            try {
              await uploadMcpServerBundle(item.slug, {
                archiveBase64: stagedArchiveBase64,
                filename: activeStagedFile?.name ?? `${item.slug}.mcpb`,
              })
            } catch (bundleErr: unknown) {
              if (bundleErr instanceof ApiError && bundleErr.status === 403) {
                setStagedForbidden(true)
                setStagedEntries([])
                setStagedSaveBusy(false)
                return
              }
              saveErrors.push({
                name: item.slug,
                message: `The server was added, but its .mcpb file did not upload: ${errorMessage(bundleErr)}. Choose Add to workspace to try again.`,
              })
              continue
            }
          }
        }
        fullyApprovedSlugs.push(item.slug)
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

    if (anyDefinitionSaved) {
      await reload()
      onChanged?.()
    }

    if (fullyApprovedSlugs.length > 0) {
      setNotice(`Added ${fullyApprovedSlugs.join(', ')}. Choose Turn on to use it.`)
      if (saveErrors.length === 0) {
        const wasDesktop = stagedSource === 'desktop'
        setUploadedFile(null)
        setStagedEntries([])
        setStagedErrors([])
        setStagedBundleStats(null)
        setStagedArchiveBase64(null)
        setStagedIsArchive(false)
        setStagedScope('all')
        setStagedAllowedDeviceIds([])
        setStagedDeviceSearch('')
        if (wasDesktop) {
          onStagedMcpbConsumed?.()
        }
      } else {
        const savedSet = new Set(fullyApprovedSlugs)
        setStagedEntries((prev) => prev.filter((item) => !savedSet.has(item.slug)))
      }
    }
    if (saveErrors.length > 0) {
      setStagedErrors(saveErrors)
    }
    setStagedSaveBusy(false)
  }

  function openPermitsDialog(server: McpServer) {
    if (!canManageAllowlist) return
    setPermitsServer(server)
    setPermitsError('')
    setError('')
    setNotice('')
    void loadPermitDevices()
  }

  async function handleSaveDevicePermits(scope: McpDevicePermitScope, deviceIds: string[]) {
    if (!permitsServer || permitsSaving) return
    setPermitsSaving(true)
    setPermitsError('')
    try {
      await updateMcpServerDevicePermits(
        permitsServer.name,
        scope === 'selected'
          ? { deviceScope: 'selected', deviceIds }
          : { deviceScope: 'all' },
      )
      const label = permitsServer.displayName ?? permitsServer.name
      setPermitsServer(null)
      await reload()
      onChanged?.()
      setNotice(
        scope === 'all'
          ? `Updated device access for "${label}": permitted on all workspace devices.`
          : `Updated device access for "${label}": permitted on ${deviceIds.length} device${deviceIds.length === 1 ? '' : 's'}.`,
      )
    } catch (err: unknown) {
      setPermitsError(errorMessage(err))
    } finally {
      setPermitsSaving(false)
    }
  }

  async function handleAddStarter({ mcp, name, description }: StarterCatalogItem) {
    setStarterBusySlug(mcp.slug)
    setError('')
    setNotice('')
    try {
      await saveMcpServer(mcp.slug, {
        ...(mcp.type === 'remote'
          ? { type: 'remote' as const, url: mcp.url }
          : { type: 'local' as const, command: [mcp.command, ...mcp.args] }),
        enabled: true,
        displayName: name,
        description,
        ...(mcp.userConfig ? { userConfig: mcp.userConfig } : {}),
      })
      await handleSaved(`Added ${name}. Choose Turn on to use it.`)
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setStarterBusySlug(null)
    }
  }

  // A command server runs that command, so it is confirmed first; a web server is only asked.
  async function handleCheck(server: McpServer, device: Device) {
    const key = `${device.id}:${server.name}`
    setConfirmingCheck(null)
    setChecks((prev) => ({ ...prev, [key]: 'busy' }))
    let result: McpCheckResult
    try {
      result = await checkDeviceMcpServer(device.id, server.name)
    } catch (err: unknown) {
      result = { ok: false, tools: [], error: errorMessage(err) }
    }
    setChecks((prev) => ({ ...prev, [key]: result }))
  }

  async function handleTurnOff(server: McpServer, device: Device) {
    setTurningOff(server.name)
    setError('')
    setNotice('')
    try {
      await updateDeviceMcpSelection(device.id, server.name, false)
      const { failed } = await syncDeviceMcpServers(device.id)
      const problem = failed.find((f) => f.name === server.name)
      await handleSaved(
        problem
          ? `Saved, but ${device.name} could not be updated: ${problem.error}`
          : `${server.displayName ?? server.name} is off for ${device.name}.`,
      )
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setTurningOff(null)
    }
  }

  async function handleSaved(message: string) {
    setChecks({})
    await reload()
    setNotice(message)
    onChanged?.()
  }

  async function handleDelete(server: McpServer) {
    setDeleteBusy(true)
    setError('')
    setNotice('')
    try {
      await deleteMcpServer(server.name)
      setDeleting(null)
      await handleSaved(
        `Deleted ${server.displayName ?? server.name}. Computers that are off lose it when they reconnect.`,
      )
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setDeleteBusy(false)
    }
  }

  const activeDevice = devices.find((d) => d.id === selectedDeviceId) ?? devices[0] ?? null
  const activeDeviceStatuses = activeDevice ? (statuses[activeDevice.id] ?? []) : []

  const existingSlugs = useMemo(
    () => new Set(servers.map((server) => server.name)),
    [servers],
  )

  const sortedPermitDevices = useMemo(
    () => [...permitDevices].sort(comparePermitDevices),
    [permitDevices],
  )

  const stagedAllowedSet = useMemo(
    () => new Set(stagedAllowedDeviceIds),
    [stagedAllowedDeviceIds],
  )

  const trimmedStagedSearch = stagedDeviceSearch.trim().toLowerCase()

  const filteredStagedPermitDevices = useMemo(() => {
    if (!trimmedStagedSearch) return sortedPermitDevices
    return sortedPermitDevices.filter((device) =>
      [device.ownerName, device.ownerEmail ?? '', device.name, device.kind, device.id]
        .join(' ')
        .toLowerCase()
        .includes(trimmedStagedSearch),
    )
  }, [sortedPermitDevices, trimmedStagedSearch])

  const groupedStagedPermitDevices = useMemo<OwnerDeviceGroup[]>(() => {
    const groups = new Map<string, OwnerDeviceGroup>()
    for (const device of filteredStagedPermitDevices) {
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
  }, [filteredStagedPermitDevices])

  function toggleStagedPermitDevice(deviceId: string) {
    if (stagedSaveBusy) return
    setStagedAllowedDeviceIds((prev) =>
      prev.includes(deviceId) ? prev.filter((id) => id !== deviceId) : [...prev, deviceId],
    )
  }

  function handleSelectAllVisibleStagedDevices() {
    if (stagedSaveBusy || filteredStagedPermitDevices.length === 0) return
    setStagedAllowedDeviceIds((prev) => {
      const next = new Set(prev)
      for (const device of filteredStagedPermitDevices) next.add(device.id)
      return sortedPermitDevices.filter((d) => next.has(d.id)).map((d) => d.id)
    })
  }

  function handleClearVisibleStagedDevices() {
    if (stagedSaveBusy || filteredStagedPermitDevices.length === 0) return
    const visibleIds = new Set(filteredStagedPermitDevices.map((d) => d.id))
    setStagedAllowedDeviceIds((prev) => prev.filter((id) => !visibleIds.has(id)))
  }

  function openEnableModal(server: McpServer) {
    const devStatus = activeDeviceStatuses.find((s) => s.name === server.name)
    if (!isServerPermittedOnDevice(server, activeDevice?.id, devStatus)) {
      return
    }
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

  const activeServerDevStatus = activeServer
    ? activeDeviceStatuses.find((s) => s.name === activeServer.name)
    : undefined
  const activeServerPermittedOnDevice = activeServer
    ? isServerPermittedOnDevice(activeServer, activeDevice?.id, activeServerDevStatus)
    : true

  async function handleConfirmEnable(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!activeServer || !activeDevice || enabling || !activeServerPermittedOnDevice) return
    const declared: readonly McpUserConfigField[] = activeServer.userConfig ?? []
    const existingCred = creds.find((c) => c.serverName === activeServer.name)
    const hasSavedCred = Boolean(
      existingCred && (existingCred.hasEnvironment || existingCred.hasHeaders),
    )

    const values: Record<string, string> = {}
    for (const field of declared) {
      const val = (fieldValues[field.key] ?? '').trim()
      if (field.required && !val && !hasSavedCred) {
        setModalError(`${field.label} is needed first.`)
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
        setModalError(`Saved, but ${activeDevice.name} could not be updated: ${failedEntry.error}`)
      } else if (skippedEntry) {
        setModalError(`Saved, but ${activeDevice.name} did not take it: ${skippedEntry.reason}`)
      } else {
        setNotice(
          `${displayName} is on for ${activeDevice.name}.`,
        )
        setActiveServer(null)
        setFieldValues({})
      }
      await reload()
      onChanged?.()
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

  const allVisibleStagedSelected =
    filteredStagedPermitDevices.length > 0 &&
    filteredStagedPermitDevices.every((device) => stagedAllowedSet.has(device.id))
  const anyVisibleStagedSelected = filteredStagedPermitDevices.some((device) =>
    stagedAllowedSet.has(device.id),
  )

  return (
    <SettingsGroup
      id="tools-mcp"
      icon="plug"
      title="MCP servers"
      description="Extra tools for agents on your computers."
      hint={
        <Hint text="Turn a server on for your paired computer, or select it in a single chat under Tools. Workspace admins manage the allowlist and device access." />
      }
      actions={
        canManageAllowlist ? (
          <Button
            variant={servers.length === 0 ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => setAdding(true)}
          >
            <Icon name="plus" size={14} />
            <span>Add MCP servers</span>
          </Button>
        ) : null
      }
    >
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}

      {pendingKeyDevices.length > 0 ? (
        <Banner tone="danger">
          <strong>These computers still have your old key:</strong>{' '}
          {pendingKeyDevices.map((d) => `${d.deviceName} (${d.reason})`).join('; ')}. Sync them below
          once they are back online.
        </Banner>
      ) : null}

      {devices.length > 1 ? (
        <div className="settings-inline-row-between">
          <Field label="Computer" htmlFor="mcp-gallery-device">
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
          Connect a computer under Devices to turn these on for it.
        </Banner>
      ) : null}

      {loading ? (
        <p className="muted small settings-zero-margin">Loading MCP servers…</p>
      ) : servers.length === 0 ? (
        <EmptyState
          title="No MCP servers yet"
          description={
            canManageAllowlist
              ? 'Add ready-made starters for Files, GitHub, and Browser, or drop an .mcpb bundle.'
              : 'An owner or admin adds MCP servers, and then they appear here.'
          }
        />
      ) : (
        <div className="settings-stack-sm">
          {servers.map((server) => {
            const cred = creds.find((c) => c.serverName === server.name)
            const hasPersonal = Boolean(cred && (cred.hasEnvironment || cred.hasHeaders))
            const devStatus = activeDeviceStatuses.find((s) => s.name === server.name)
            const devicePermitted = isServerPermittedOnDevice(server, activeDevice?.id, devStatus)
            const isActiveOnDevice = Boolean(
              devicePermitted &&
                devStatus &&
                devStatus.selected &&
                devStatus.delivered &&
                !devStatus.credentialsStale,
            )
            const declaredFields = server.userConfig ?? []
            const requiredCount = declaredFields.filter((f) => f.required).length
            const needsKey = requiredCount > 0 && !hasPersonal
            const permittedCount = server.allowedDeviceIds.length
            const displayName = server.displayName ?? server.name
            const commandSummary =
              server.type === 'remote' ? (server.url ?? '') : (server.command?.join(' ') ?? '')
            const checkKey = activeDevice ? `${activeDevice.id}:${server.name}` : ''
            const checkResult = checkKey ? checks[checkKey] : undefined

            const statusNode = (
              <span className="settings-inline-row">
                {!server.enabled ? (
                  <StatusDot state="offline" label="Disabled" />
                ) : isActiveOnDevice && activeDevice ? (
                  <StatusDot state="ready" label={`On · ${activeDevice.name}`} />
                ) : devicePermitted && devStatus?.selected ? (
                  <StatusDot state="waiting" label="Waiting to sync" />
                ) : needsKey ? (
                  <StatusDot state="waiting" label="Needs your key" />
                ) : (
                  <StatusDot state="idle" label="Off" />
                )}
                <Tag tone="neutral">{server.type === 'remote' ? 'Cloud' : 'Local'}</Tag>
                {hasPersonal ? <Tag tone="ok">Key saved</Tag> : null}
                {canManageAllowlist && server.deviceScope === 'selected' ? (
                  <Tag tone={permittedCount > 0 ? 'neutral' : 'warn'}>
                    {permittedCount} {permittedCount === 1 ? 'device' : 'devices'}
                  </Tag>
                ) : null}
              </span>
            )

            const primaryCta = needsKey ? (
              <Button variant="primary" size="sm" onClick={() => setKeyServer(server)}>
                Your key
              </Button>
            ) : !isActiveOnDevice ? (
              <Button
                variant="primary"
                size="sm"
                disabled={!activeDevice || !devicePermitted || !server.enabled}
                onClick={() => openEnableModal(server)}
              >
                Turn on
              </Button>
            ) : (
              <Button variant="secondary" size="sm" onClick={() => setKeyServer(server)}>
                Configure
              </Button>
            )

            return (
              <div key={server.name} className="mcp-server-entry">
                <SettingsItemRow
                  icon={
                    <BrandIcon
                      name={server.displayName ? `${server.name} ${server.displayName}` : server.name}
                      fallback="mcp"
                      size={18}
                    />
                  }
                  title={displayName}
                  status={statusNode}
                  detail={server.description || undefined}
                  active={isActiveOnDevice}
                  tone={
                    !server.enabled
                      ? 'warn'
                      : isActiveOnDevice
                        ? 'ok'
                        : needsKey
                          ? 'warn'
                          : 'default'
                  }
                  control={
                    <>
                      <Switch
                        checked={isActiveOnDevice}
                        ariaLabel={`Enable ${displayName}`}
                        disabled={
                          !activeDevice ||
                          !devicePermitted ||
                          !server.enabled ||
                          turningOff !== null
                        }
                        onCheckedChange={(checked) => {
                          if (!activeDevice) return
                          if (checked) openEnableModal(server)
                          else void handleTurnOff(server, activeDevice)
                        }}
                      />
                      {primaryCta}
                    </>
                  }
                  overflow={
                    <DropdownMenu
                      align="end"
                      ariaLabel={`Actions for ${displayName}`}
                      trigger={
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={`More actions for ${displayName}`}
                        >
                          <Icon name="more-horizontal" size={15} />
                        </Button>
                      }
                    >
                      {!server.hasBundle ? (
                        <DropdownMenuItem
                          disabled={
                            !activeDevice ||
                            !devicePermitted ||
                            !server.enabled ||
                            checkResult === 'busy'
                          }
                          onClick={() => {
                            if (!activeDevice) return
                            if (server.type === 'local') setConfirmingCheck(server.name)
                            else void handleCheck(server, activeDevice)
                          }}
                        >
                          <Icon name="activity" size={14} />
                          <span>Test connection</span>
                        </DropdownMenuItem>
                      ) : null}
                      <DropdownMenuItem onClick={() => setKeyServer(server)}>
                        <Icon name="key" size={14} />
                        <span>{hasPersonal ? 'Update your key…' : 'Add your key…'}</span>
                      </DropdownMenuItem>
                      {canManageAllowlist ? (
                        <>
                          <DropdownMenuItem onClick={() => openPermitsDialog(server)}>
                            <Icon name="laptop" size={14} />
                            <span>Device access…</span>
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={() => setEditing(server)}>
                            <Icon name="edit" size={14} />
                            <span>Edit server…</span>
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem danger onClick={() => setDeleting(server.name)}>
                            <Icon name="trash" size={14} />
                            <span>Delete server…</span>
                          </DropdownMenuItem>
                        </>
                      ) : null}
                    </DropdownMenu>
                  }
                />

                {deleting === server.name ? (
                  <Banner
                    tone="danger"
                    action={
                      <ButtonGroup>
                        <Button
                          variant="danger"
                          size="sm"
                          disabled={deleteBusy}
                          onClick={() => void handleDelete(server)}
                        >
                          {deleteBusy ? 'Deleting…' : 'Delete server'}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={deleteBusy}
                          onClick={() => setDeleting(null)}
                        >
                          Cancel
                        </Button>
                      </ButtonGroup>
                    }
                  >
                    Delete <strong>{displayName}</strong> for everyone in this workspace?
                  </Banner>
                ) : null}

                {activeDevice && confirmingCheck === server.name ? (
                  <Banner
                    tone="accent"
                    action={
                      <ButtonGroup>
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() => void handleCheck(server, activeDevice)}
                        >
                          Run check
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setConfirmingCheck(null)}
                        >
                          Cancel
                        </Button>
                      </ButtonGroup>
                    }
                  >
                    Run this server command once on <strong>{activeDevice.name}</strong> to test it?
                  </Banner>
                ) : null}

                {activeDevice && !devicePermitted ? (
                  <div className="mcp-gallery-permit-note">
                    {canManageAllowlist
                      ? `Not allowed on ${activeDevice.name} yet. Choose Device access in the menu to allow it.`
                      : `Not allowed on ${activeDevice.name}. Ask an owner or admin for access.`}
                  </div>
                ) : null}

                {activeDevice ? (
                  <McpCheckReport device={activeDevice.name} check={checkResult} />
                ) : null}

                {commandSummary ? (
                  <FoldedSection
                    title="Command details"
                    icon="terminal"
                    summary={server.name}
                    className="mcp-cmd-folded"
                  >
                    <code className="settings-code-block">{commandSummary}</code>
                    {server.bundleSizeBytes ? (
                      <span className="muted small">
                        Slug: <code>{server.name}</code> · {formatByteSize(server.bundleSizeBytes)}{' '}
                        bundle
                      </span>
                    ) : (
                      <span className="muted small">
                        Slug: <code>{server.name}</code>
                      </span>
                    )}
                  </FoldedSection>
                ) : null}
              </div>
            )
          })}
        </div>
      )}

      {canManageAllowlist ? (
        <Dialog
          open={adding}
          onOpenChange={setAdding}
          title="Add MCP servers"
          description="Pick a ready-made starter, paste mcpServers JSON, or drop an .mcpb bundle."
          size="lg"
          footer={
            <ButtonGroup align="between" className="mcp-add-dialog-footer">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setAdding(false)
                  setEditing('new')
                }}
              >
                Enter a command or address instead
              </Button>
              <Button variant="secondary" size="sm" onClick={() => setAdding(false)}>
                Done
              </Button>
            </ButtonGroup>
          }
        >
          <div className="settings-stack">
            <McpStarterCatalogGrid
              existingSlugs={existingSlugs}
              busySlug={starterBusySlug}
              onAdd={(item) => void handleAddStarter(item)}
            />
            <Field
              label="Or paste a config"
              hint="The JSON block starting with mcpServers. Review before anything is added."
              htmlFor="mcp-paste"
            >
              <textarea
                id="mcp-paste"
                rows={3}
                spellCheck={false}
                placeholder='{ "mcpServers": { "example": { "url": "https://example.com/mcp" } } }'
                value={pasted}
                onChange={(e) => setPasted(e.target.value)}
              />
            </Field>
            <ButtonGroup>
              <Button
                variant="secondary"
                size="sm"
                disabled={!pasted.trim() || stagedPreviewBusy || stagedSaveBusy}
                onClick={() => {
                  handleDropzoneFileSelected(new File([pasted], 'Pasted config'))
                  setPasted('')
                }}
              >
                Check config
              </Button>
            </ButtonGroup>
            <McpbDropzone
              busy={stagedPreviewBusy}
              disabled={stagedSaveBusy}
              maxBytes={DEFAULT_MCPB_MAX_BYTES}
              onFileSelected={handleDropzoneFileSelected}
            />
          </div>
        </Dialog>
      ) : null}

      {activeStagedFile ? (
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
            Only an owner or admin can add <code>{activeStagedFile.name}</code>. Send them the file, and it
            shows up here once they add it.
          </Banner>
        ) : (
          <div className="settings-subbox" role="region" aria-label="Staged .mcpb bundle review">
            <div className="settings-inline-row-between">
              <div className="settings-item-title-row">
                <strong className="small">
                  Check before adding: {activeStagedFile.name}
                </strong>
                <Tag tone="accent">
                  {formatByteSize(stagedBundleStats?.sizeBytes ?? activeStagedFile.size)}
                </Tag>
                {stagedBundleStats ? (
                  <Tag tone="neutral">
                    {stagedBundleStats.entryCount} file
                    {stagedBundleStats.entryCount === 1 ? '' : 's'}
                  </Tag>
                ) : null}
                {stagedBundleStats?.usesDirname ? (
                  <Tag tone="accent">Self-contained bundle</Tag>
                ) : null}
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
              Nothing is added or run until you choose Add to workspace.
            </p>

            {stagedPreviewBusy ? (
              <p className="muted small settings-zero-margin">Inspecting .mcpb archive…</p>
            ) : null}

            {stagedError ? <Banner tone="danger">{stagedError}</Banner> : null}

            {stagedEntries.length > 0 ? (
              <div className="settings-stack">
                <div className="settings-stack-sm">
                  {stagedEntries.map((item) => (
                    <div key={item.key} className="mcp-preview-entry small">
                      <div className="settings-item-title-row">
                        <label className="settings-inline-row">
                          <input
                            type="checkbox"
                            className="native-check"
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
                          <BrandIcon name={item.slug} fallback="mcp" size={16} />
                          <strong>{item.displayName ?? item.slug}</strong>
                        </label>
                        {item.displayName ? <code className="small muted">{item.slug}</code> : null}
                        {item.userConfig && item.userConfig.length > 0 ? (
                          <Tag tone="accent">
                            {item.userConfig.length} user field
                            {item.userConfig.length === 1 ? '' : 's'}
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
                </div>

                <div className="settings-stack-sm">
                  <span className="small">
                    <strong>Who can use it</strong>{' '}
                    <span className="muted">(you can change this later)</span>
                  </span>
                  <div
                    className="mcp-permits-scope-group"
                    role="radiogroup"
                    aria-label="Who can use it"
                  >
                    <label
                      className={[
                        'mcp-permits-scope-option',
                        stagedScope === 'all' ? 'mcp-permits-scope-option-active' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                    >
                      <input
                        type="radio"
                        className="sr-only"
                        name={stagedScopeRadioName}
                        value="all"
                        checked={stagedScope === 'all'}
                        disabled={stagedSaveBusy}
                        onChange={() => handleStagedScopeChange('all')}
                      />
                      <span className="mcp-permits-scope-title">Every computer</span>
                      <span className="muted small">
                        Everyone in the workspace can turn it on.
                      </span>
                    </label>

                    <label
                      className={[
                        'mcp-permits-scope-option',
                        stagedScope === 'selected' ? 'mcp-permits-scope-option-active' : '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                    >
                      <input
                        type="radio"
                        className="sr-only"
                        name={stagedScopeRadioName}
                        value="selected"
                        checked={stagedScope === 'selected'}
                        disabled={stagedSaveBusy}
                        onChange={() => handleStagedScopeChange('selected')}
                      />
                      <span className="mcp-permits-scope-title">Only some computers</span>
                      <span className="muted small">
                        Pick them below.
                      </span>
                    </label>
                  </div>

                  {stagedScope === 'selected' ? (
                    <div className="settings-stack-sm">
                      {permitDevicesError ? (
                        <Banner tone="danger">{permitDevicesError}</Banner>
                      ) : null}

                      {!permitDevicesLoading &&
                      permitDevices.length > 0 &&
                      stagedAllowedDeviceIds.length === 0 ? (
                        <Banner tone="warn">
                          No devices are selected yet. You can approve now and grant device access
                          later, or pick permitted devices below.
                        </Banner>
                      ) : null}

                      <div className="mcp-permits-toolbar">
                        <div className="mcp-permits-search">
                          <label className="sr-only" htmlFor={stagedDeviceSearchId}>
                            Filter workspace devices
                          </label>
                          <Input
                            id={stagedDeviceSearchId}
                            type="search"
                            placeholder="Search by owner, email, or device name…"
                            value={stagedDeviceSearch}
                            disabled={permitDevicesLoading || stagedSaveBusy}
                            onChange={(e) => setStagedDeviceSearch(e.target.value)}
                          />
                        </div>
                        <ButtonGroup>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={
                              permitDevicesLoading ||
                              stagedSaveBusy ||
                              filteredStagedPermitDevices.length === 0 ||
                              allVisibleStagedSelected
                            }
                            onClick={handleSelectAllVisibleStagedDevices}
                          >
                            Select all
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={
                              permitDevicesLoading || stagedSaveBusy || !anyVisibleStagedSelected
                            }
                            onClick={handleClearVisibleStagedDevices}
                          >
                            Clear
                          </Button>
                        </ButtonGroup>
                      </div>

                      <div className="mcp-permits-summary" aria-live="polite">
                        <span>
                          Permitted on {stagedAllowedDeviceIds.length} of {permitDevices.length}{' '}
                          device{permitDevices.length === 1 ? '' : 's'}
                        </span>
                        {trimmedStagedSearch ? (
                          <span>Showing {filteredStagedPermitDevices.length} matching</span>
                        ) : null}
                      </div>

                      {permitDevicesLoading ? (
                        <p className="muted small settings-zero-margin">
                          Loading workspace devices…
                        </p>
                      ) : permitDevices.length === 0 ? (
                        <EmptyState
                          title="No workspace devices found"
                          description="Pair at least one desktop device before granting device-specific permits."
                        />
                      ) : filteredStagedPermitDevices.length === 0 ? (
                        <EmptyState
                          title="No matching devices"
                          description={`No workspace devices match "${stagedDeviceSearch.trim()}".`}
                          action={
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => setStagedDeviceSearch('')}
                            >
                              Reset filter
                            </Button>
                          }
                        />
                      ) : (
                        <div
                          className="mcp-permits-list"
                          role="group"
                          aria-label="Initial permitted workspace devices"
                        >
                          {groupedStagedPermitDevices.map((group) => {
                            const groupSelectedCount = group.devices.filter((d) =>
                              stagedAllowedSet.has(d.id),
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
                                  const checked = stagedAllowedSet.has(device.id)
                                  const disconnected = Boolean(device.disconnectedAt)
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
                                          disabled={stagedSaveBusy}
                                          onChange={() => toggleStagedPermitDevice(device.id)}
                                        />
                                        <span className="mcp-permits-device-meta">
                                          <span className="settings-item-title-row">
                                            <strong>
                                              {device.ownerName} — {device.name}
                                            </strong>
                                            <span className="muted small">({device.kind})</span>
                                          </span>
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
                  ) : null}
                </div>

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
                    {stagedSaveBusy ? 'Adding…' : 'Add to workspace'}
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
                  <strong>Issues ({stagedErrors.length}):</strong>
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

      {editing ? (
        <McpServerDialog
          server={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(message) => {
            setEditing(null)
            void handleSaved(message)
          }}
        />
      ) : null}

      {keyServer ? (
        <McpKeyDialog
          server={keyServer}
          hasKey={creds.some((c) => c.serverName === keyServer.name && (c.hasEnvironment || c.hasHeaders))}
          onClose={() => setKeyServer(null)}
          onSaved={(message, pending) => {
            setKeyServer(null)
            setPendingKeyDevices(pending)
            void handleSaved(message)
          }}
        />
      ) : null}

      {canManageAllowlist ? (
        <McpDevicePermitsDialog
          open={permitsServer !== null}
          onOpenChange={(nextOpen) => {
            if (!nextOpen && !permitsSaving) {
              setPermitsServer(null)
              setPermitsError('')
            }
          }}
          serverName={permitsServer?.name ?? ''}
          serverDisplayName={permitsServer?.displayName}
          initialScope={permitsServer?.deviceScope ?? 'all'}
          initialDeviceIds={permitsServer?.allowedDeviceIds ?? []}
          devices={permitDevices}
          loadingDevices={permitDevicesLoading}
          saving={permitsSaving}
          error={permitsError || permitDevicesError}
          onSave={handleSaveDevicePermits}
        />
      ) : null}

      <Dialog
        open={activeServer !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) closeModal()
        }}
        title={
          activeServer
            ? `Turn on ${activeServer.displayName ?? activeServer.name}`
            : 'Turn on'
        }
        description={
          activeDevice
            ? `Agents on ${activeDevice.name} can then use it.`
            : 'Choose a connected computer.'
        }
        size="md"
        footer={
          <ButtonGroup align="end">
            <Button variant="ghost" disabled={enabling} onClick={closeModal}>
              Cancel
            </Button>
            <Button
              variant="primary"
              type="submit"
              form="mcp-extension-enable-form"
              disabled={enabling || !activeDevice || !activeServerPermittedOnDevice}
            >
              {enabling ? 'Turning on…' : 'Turn on'}
            </Button>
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

            {activeDevice && !activeServerPermittedOnDevice ? (
              <Banner tone="warn">
                Not allowed on <strong>{activeDevice.name}</strong>. Choose another computer, or ask an
                owner or admin for access.
              </Banner>
            ) : null}

            {activeServer.description ? (
              <p className="muted small settings-zero-margin">{activeServer.description}</p>
            ) : null}

            {devices.length > 1 ? (
              <Field label="Computer" htmlFor="mcp-enable-modal-device">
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
                    Your key is already saved. Leave this empty to keep it.
                  </Banner>
                ) : null}
                {(activeServer.userConfig ?? []).map((field) => {
                  const inputId = `mcp-ext-field-${field.key}`
                  const labelText =
                    field.required && !activeHasSavedCred
                      ? `${field.label} (required)`
                      : field.label
                  return (
                    <Field
                      key={field.key}
                      label={labelText}
                      hint={field.description}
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
                            ? 'Leave empty to keep the saved one'
                            : field.sensitive
                              ? 'Stored encrypted'
                              : ''
                        }
                        required={field.required && !activeHasSavedCred}
                      />
                    </Field>
                  )
                })}
              </div>
            ) : (
              <p className="muted small settings-zero-margin">No key needed.</p>
            )}
          </form>
        ) : null}
      </Dialog>
    </SettingsGroup>
  )
}
