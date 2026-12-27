import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type {
  Device,
  DeviceMcpStatus,
  McpBundleStats,
  McpImportError,
  McpServer,
  McpUserConfigField,
  NativeOAuthConnectorProvider,
  OrgPermitDevice,
  ParsedMcpImportEntry,
  StarterCatalogItem,
  UserMcpCredentialSummary,
} from '@morehelm/shared'
import { STARTER_MCP_CATALOG } from '@morehelm/shared'
import {
  ApiError,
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
  updateMcpServerDevicePermits,
  uploadMcpServerBundle,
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
import { DEFAULT_MCPB_MAX_BYTES, McpbDropzone } from './McpbDropzone.js'
import {
  McpDevicePermitsDialog,
  type McpDevicePermitScope,
} from './McpDevicePermitsDialog.js'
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
  refreshKey?: number
  onEnabled?: () => void
  /** Pre-staged desktop `.mcpb` bundle delivered via OS file association / open handoff. */
  stagedMcpbFile?: File | null
  /** Called once the pre-staged `.mcpb` bundle is approved or dismissed. */
  onStagedMcpbConsumed?: () => void
  /** True only for org owners/admins allowed to review and add entries to the workspace allowlist. */
  canManageAllowlist?: boolean
  /**
   * Optional callback invoked when an admin selects a hub-connector starter
   * (Microsoft 365, Google Workspace, Activepieces, etc.) from the catalog.
   */
  onNavigateToConnector?: (
    section: 'oauth-connectors' | 'activepieces',
    oauthPresetProvider?: NativeOAuthConnectorProvider,
  ) => void
  /** Whether to render the 1-click Starter Connector Catalog sub-section (default: true). */
  showStarterCatalog?: boolean
  /** Whether the Starter Connector Catalog sub-section starts expanded (default: true). */
  defaultStarterCatalogOpen?: boolean
}

/**
 * One-click Workspace Extensions & `.mcpb` Gallery.
 *
 * - Admins can upload or drag-and-drop `.mcpb` archives (up to 25 MiB) or
 *   `manifest.json` files directly at the top, inspect `bundleStats`, choose
 *   initial device permits (`all` vs `selected`), approve, and upload the
 *   self-contained archive to the hub in one flow.
 * - Approved extensions display bundle badges, device permit scope tags, a
 *   **Device access** button for admins, and 1-click **Enable** / **Configure**
 *   on paired devices (automatically disabled when a device lacks admin permit).
 * - Includes the filterable 1-click Starter Connector Catalog below approved
 *   extensions.
 */
export function McpExtensionsGallery({
  currentUserId,
  refreshKey = 0,
  onEnabled,
  stagedMcpbFile = null,
  onStagedMcpbConsumed,
  canManageAllowlist = false,
  onNavigateToConnector,
  showStarterCatalog = true,
  defaultStarterCatalogOpen = true,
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

  // Starter connector catalog state.
  const [starterCatalogOpen, setStarterCatalogOpen] = useState(defaultStarterCatalogOpen)
  const [starterBusySlug, setStarterBusySlug] = useState<string | null>(null)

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
    let anyBundleUploaded = false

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
              anyBundleUploaded = true
            } catch (bundleErr: unknown) {
              if (bundleErr instanceof ApiError && bundleErr.status === 403) {
                setStagedForbidden(true)
                setStagedEntries([])
                setStagedSaveBusy(false)
                return
              }
              saveErrors.push({
                name: item.slug,
                message: `Saved extension definition, but uploading the .mcpb bundle archive failed: ${errorMessage(bundleErr)}. Click Approve again to retry bundle upload.`,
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
      onEnabled?.()
    }

    if (fullyApprovedSlugs.length > 0) {
      const scopeSummary =
        stagedScope === 'selected'
          ? `permitted on ${stagedAllowedDeviceIds.length} device${stagedAllowedDeviceIds.length === 1 ? '' : 's'}`
          : 'available on all workspace devices'
      const bundleSuffix = anyBundleUploaded
        ? ' Self-contained .mcpb bundle stored for automatic device unpacking.'
        : ''
      setNotice(
        `Approved ${fullyApprovedSlugs.length} extension${fullyApprovedSlugs.length === 1 ? '' : 's'} from ${activeStagedFile?.name ?? '.mcpb bundle'} (${fullyApprovedSlugs.join(', ')}) — ${scopeSummary}.${bundleSuffix}`,
      )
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
      onEnabled?.()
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

  const handleApproveStarter = useCallback(
    async (item: StarterCatalogItem) => {
      if (!canManageAllowlist) return
      if (item.execution === 'hub-connector') {
        const section = item.setupSection ?? 'oauth-connectors'
        if (onNavigateToConnector) {
          onNavigateToConnector(section, item.oauthPresetProvider)
          return
        }
        if (section === 'oauth-connectors' && item.oauthPresetProvider) {
          window.dispatchEvent(
            new CustomEvent('morehelm:select-oauth-preset', {
              detail: item.oauthPresetProvider,
            }),
          )
        }
        const targetId =
          section === 'activepieces' ? 'activepieces-section' : 'oauth-connectors-section'
        const targetEl = document.getElementById(targetId)
        if (targetEl) {
          targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' })
        } else {
          setNotice(
            `Configure "${item.name}" under Settings → Providers & models (${section === 'activepieces' ? 'Activepieces' : 'OAuth Connectors'}).`,
          )
        }
        return
      }
      if (!item.mcp) return
      const slug = item.mcp.slug
      setStarterBusySlug(slug)
      setError('')
      setNotice('')
      try {
        await saveMcpServer(slug, {
          ...(item.mcp.type === 'remote'
            ? { type: 'remote' as const, url: item.mcp.url }
            : { type: 'local' as const, command: [item.mcp.command, ...item.mcp.args] }),
          enabled: true,
          displayName: item.name,
          description: item.description,
          ...(item.mcp.userConfig && item.mcp.userConfig.length > 0
            ? { userConfig: item.mcp.userConfig }
            : {}),
        })
        await reload()
        onEnabled?.()
        setNotice(
          `Approved "${item.name}" (${slug}) for workspace devices. Click Enable above or adjust Device access.`,
        )
      } catch (err: unknown) {
        throw new Error(errorMessage(err))
      } finally {
        setStarterBusySlug(null)
      }
    },
    [canManageAllowlist, onEnabled, onNavigateToConnector, reload],
  )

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

  const allVisibleStagedSelected =
    filteredStagedPermitDevices.length > 0 &&
    filteredStagedPermitDevices.every((device) => stagedAllowedSet.has(device.id))
  const anyVisibleStagedSelected = filteredStagedPermitDevices.some((device) =>
    stagedAllowedSet.has(device.id),
  )

  return (
    <SectionCard
      title="Workspace Extensions & .mcpb Gallery"
      ariaLabel="Workspace Extensions Gallery"
      description="Approved workspace MCP servers and .mcpb extension bundles ready for 1-click setup on your desktop device. Personal API keys are sealed per user under INSTANCE_SECRET_KEY and never shared with other members."
    >
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {notice ? <Banner tone="ok">{notice}</Banner> : null}

      {canManageAllowlist ? (
        <McpbDropzone
          busy={stagedPreviewBusy}
          disabled={stagedSaveBusy}
          maxBytes={DEFAULT_MCPB_MAX_BYTES}
          onFileSelected={handleDropzoneFileSelected}
        />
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
            <strong>
              Admin approval required for <code>{activeStagedFile.name}</code>.
            </strong>{' '}
            Only workspace owners and admins can add new <code>.mcpb</code> extension bundles to
            the organization allowlist. Share this bundle with an administrator; once approved, it
            will appear below for 1-click setup.
          </Banner>
        ) : (
          <div className="settings-subbox" role="region" aria-label="Staged .mcpb bundle review">
            <div className="settings-inline-row-between">
              <div className="settings-item-title-row">
                <strong className="small">
                  Staged {stagedIsArchive ? '.mcpb bundle' : 'manifest'}: {activeStagedFile.name}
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
              {stagedSource === 'desktop'
                ? 'Opened from MoreHelm Desktop.'
                : 'Selected for upload.'}{' '}
              Review the extracted manifest below before adding this extension to the workspace
              allowlist — nothing is installed or executed until approved.
              {stagedBundleStats?.usesDirname
                ? ' Uses ${__dirname}: approving stores the verified .mcpb archive on the hub and unpacks it onto each enabled device.'
                : stagedIsArchive
                  ? ' Approving stores the verified .mcpb archive on the hub for device sync.'
                  : ''}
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
                          <strong>{item.displayName ?? item.slug}</strong>
                        </label>
                        <code className="small muted">{item.slug}</code>
                        <Tag tone="neutral">{item.entry.type}</Tag>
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
                    <strong>Initial device access</strong>{' '}
                    <span className="muted">(adjustable anytime via Device access)</span>
                  </span>
                  <div
                    className="mcp-permits-scope-group"
                    role="radiogroup"
                    aria-label="Initial device access scope"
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
                      <span className="mcp-permits-scope-title">All workspace devices</span>
                      <span className="muted small">
                        Any workspace member can enable and sync this extension on their devices.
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
                      <span className="mcp-permits-scope-title">Specific user devices</span>
                      <span className="muted small">
                        Restrict syncing and execution to the individual devices selected below.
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
                    {stagedSaveBusy
                      ? stagedIsArchive
                        ? 'Approving & uploading bundle…'
                        : 'Approving…'
                      : stagedIsArchive
                        ? 'Approve & upload .mcpb bundle'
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
          description={
            canManageAllowlist
              ? 'Upload a .mcpb bundle above or approve a starter connector from the catalog below.'
              : 'Workspace owners and admins can upload .mcpb bundles or approve starter connectors to make them available here.'
          }
        />
      ) : (
        <ul className="list settings-list-flush">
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
            const permittedCount = server.allowedDeviceIds.length
            return (
              <li key={server.name} className="settings-item-row">
                <div className="settings-item-main">
                  <div className="settings-item-title-row">
                    <strong>{server.displayName ?? server.name}</strong>
                    {server.displayName && server.displayName !== server.name ? (
                      <code className="small muted">{server.name}</code>
                    ) : null}
                    <Tag tone="neutral">{server.type}</Tag>
                    {server.hasBundle ? (
                      <Tag tone="accent">
                        Self-contained bundle
                        {server.bundleSizeBytes
                          ? ` (${formatByteSize(server.bundleSizeBytes)})`
                          : ''}
                      </Tag>
                    ) : null}
                    {canManageAllowlist ? (
                      server.deviceScope === 'selected' ? (
                        <Tag tone={permittedCount > 0 ? 'accent' : 'warn'}>
                          Permitted on {permittedCount} device{permittedCount === 1 ? '' : 's'}
                        </Tag>
                      ) : (
                        <Tag tone="neutral">All devices</Tag>
                      )
                    ) : activeDevice && !devicePermitted ? (
                      <Tag tone="warn">Admin permit required for this device</Tag>
                    ) : server.deviceScope === 'selected' ? (
                      <Tag tone={activeDevice ? 'ok' : 'neutral'}>
                        {activeDevice
                          ? `Permitted on ${activeDevice.name}`
                          : 'Admin-permitted devices'}
                      </Tag>
                    ) : (
                      <Tag tone="neutral">All devices</Tag>
                    )}
                    {canManageAllowlist && activeDevice && !devicePermitted ? (
                      <Tag tone="warn">Admin permit required for this device</Tag>
                    ) : null}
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
                    ) : devicePermitted && devStatus?.selected ? (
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
                  {activeDevice && !devicePermitted ? (
                    <div className="mcp-gallery-permit-note">
                      {canManageAllowlist
                        ? `Not permitted on ${activeDevice.name}. Use Device access to grant this device permission before enabling.`
                        : `Restricted by workspace policy on ${activeDevice.name}. Ask a workspace admin to grant device access for this extension.`}
                    </div>
                  ) : null}
                </div>
                <ButtonGroup>
                  {canManageAllowlist ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => openPermitsDialog(server)}
                    >
                      Device access
                    </Button>
                  ) : null}
                  <Button
                    variant={isActiveOnDevice ? 'secondary' : 'primary'}
                    size="sm"
                    disabled={!activeDevice || !devicePermitted}
                    title={
                      activeDevice && !devicePermitted
                        ? 'Admin permit required before enabling this extension on the selected device.'
                        : undefined
                    }
                    onClick={() => openEnableModal(server)}
                  >
                    {isActiveOnDevice ? 'Configure' : 'Enable'}
                  </Button>
                </ButtonGroup>
              </li>
            )
          })}
        </ul>
      )}

      {showStarterCatalog ? (
        <div className="mcp-starter-section">
          <div className="settings-inline-row-between">
            <div className="settings-item-title-row">
              <strong className="mcp-starter-heading">Starter Connector Catalog</strong>
              <Tag tone="neutral">{STARTER_MCP_CATALOG.length} templates</Tag>
              {canManageAllowlist ? (
                <Tag tone="accent">1-click approve</Tag>
              ) : (
                <Tag tone="neutral">Browse templates</Tag>
              )}
            </div>
            <Button
              variant="ghost"
              size="sm"
              aria-expanded={starterCatalogOpen}
              onClick={() => setStarterCatalogOpen((open) => !open)}
            >
              {starterCatalogOpen ? 'Hide catalog' : 'Show catalog'}
            </Button>
          </div>
          <p className="muted small settings-zero-margin">
            Curated opt-in MCP servers and hub OAuth connectors including Microsoft 365, Google
            Workspace, GitHub, Filesystem, Playwright, and SolidWorks / CAD Bridge.
          </p>
          {starterCatalogOpen ? (
            <McpStarterCatalogGrid
              items={STARTER_MCP_CATALOG}
              existingSlugs={existingSlugs}
              canManageAllowlist={canManageAllowlist}
              busySlug={starterBusySlug}
              onApproveStarter={handleApproveStarter}
            />
          ) : null}
        </div>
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
            <Button variant="ghost" disabled={enabling} onClick={closeModal}>
              Cancel
            </Button>
            <Button
              variant="primary"
              type="submit"
              form="mcp-extension-enable-form"
              disabled={enabling || !activeDevice || !activeServerPermittedOnDevice}
            >
              {enabling ? 'Enabling…' : 'Enable & sync'}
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
                Admin permit required for <strong>{activeDevice.name}</strong>. Select a permitted
                device or ask a workspace admin to grant device access for this extension.
              </Banner>
            ) : null}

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
                  const labelText =
                    field.required && !activeHasSavedCred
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
