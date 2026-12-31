import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type {
  Device,
  DeviceMcpStatus,
  HostedMcpServerStatus,
  HostedMcpTestResponse,
  McpBundleStats,
  McpHostingMode,
  McpImportError,
  McpCheckResult,
  McpSandboxMode,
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
  syncDeviceMcpServers,
  updateDeviceMcpSelection,
  updateMcpServerDevicePermits,
  uploadMcpServerBundle,
} from '../api.js'
import {
  getHostedMcpStatus,
  isStandardHubRuntime,
  listOAuthConnectorApps,
  registerRemoteOAuthMcp,
  resolveCatalogHostingDefaults,
  saveHostedMcpServer,
  startOAuthConnectorConnect,
  testHostedMcpServer,
  type OAuthConnectorSummary,
} from '../hosted-mcp-api.js'
import {
  extractRegisteredConnectorResult,
  normalizeMcpUrlKey,
} from '../oauth-setup-links.js'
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
  let out = ''
  let prevDash = false
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!.toLowerCase()
    const isAlnum = (ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')
    if (isAlnum) {
      out += ch
      prevDash = false
    } else if (!prevDash && out.length > 0) {
      out += '-'
      prevDash = true
    }
    if (out.length >= 64) break
  }
  while (out.endsWith('-')) out = out.slice(0, -1)
  return out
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

/** What the last Hub-hosted test discovered for a hub-hosted MCP worker. */
function HostedMcpTestReport({ result }: { result: HostedMcpTestResponse | 'busy' | undefined }) {
  if (!result) return null
  if (result === 'busy') {
    return (
      <p className="muted small settings-zero-margin" role="status">
        Starting hub worker and discovering tools…
      </p>
    )
  }
  if (!result.ok) {
    return (
      <Banner tone="danger">
        <span className="settings-break-all">
          Hub test failed: {result.error || 'Could not start the hub-hosted MCP server. Check that the runtime or required key is available.'}
        </span>
      </Banner>
    )
  }
  return (
    <Banner tone="ok">
      Hub worker ready ({result.durationMs} ms).{' '}
      {result.tools.length === 1 ? '1 tool' : `${result.tools.length} tools`}
      {result.tools.length > 0 ? (
        <span className="settings-break-all">
          : {result.tools.map((tool) => tool.name).join(', ')}
        </span>
      ) : (
        '.'
      )}
    </Banner>
  )
}

/**
 * The workspace's MCP servers, one row each: turn it on for your computer,
 * run it self-hosted on the Hub across phones and all devices, save your own
 * key and, for owners and admins, edit, test, delete, and limit device access.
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
  const stagedHostingRadioName = useId()
  const stagedDeviceSearchId = useId()
  const hostingDialogRadioName = useId()

  const [servers, setServers] = useState<McpServer[]>([])
  const [creds, setCreds] = useState<UserMcpCredentialSummary[]>([])
  const [devices, setDevices] = useState<Device[]>([])
  const [statuses, setStatuses] = useState<Record<string, DeviceMcpStatus[]>>({})
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  // Live Hub-hosted status & OAuth connector status
  const [dockerAvailable, setDockerAvailable] = useState(false)
  const [hostedServers, setHostedServers] = useState<HostedMcpServerStatus[]>([])
  const [oauthApps, setOauthApps] = useState<OAuthConnectorSummary[]>([])
  const [hostedTests, setHostedTests] = useState<
    Record<string, HostedMcpTestResponse | 'busy'>
  >({})
  const [togglingEnabled, setTogglingEnabled] = useState<string | null>(null)
  const [dcrFallbackItem, setDcrFallbackItem] = useState<StarterCatalogItem | null>(null)

  // Hosting & isolation modal state (for installed local MCP servers)
  const [hostingServer, setHostingServer] = useState<McpServer | null>(null)
  const [hostingDraftMode, setHostingDraftMode] = useState<McpHostingMode>('hub')
  const [hostingDraftSandbox, setHostingDraftSandbox] = useState<McpSandboxMode>('process')
  const [hostingSaving, setHostingSaving] = useState(false)
  const [hostingError, setHostingError] = useState('')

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
  const [stagedHostingMode, setStagedHostingMode] = useState<McpHostingMode>('hub')
  const [stagedUseDocker, setStagedUseDocker] = useState(false)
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
      const [srvList, credList, devList, hostedStatus, oauthList] = await Promise.all([
        listMcpServers(),
        listUserMcpCredentials(),
        listDevices(),
        getHostedMcpStatus().catch(() => null),
        listOAuthConnectorApps().catch(() => []),
      ])
      setServers(canManageAllowlist ? srvList : srvList.filter((s) => s.enabled))
      setCreds(credList)
      if (hostedStatus) {
        setDockerAvailable(Boolean(hostedStatus.dockerAvailable))
        setHostedServers(Array.isArray(hostedStatus.servers) ? hostedStatus.servers : [])
      }
      setOauthApps(oauthList)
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
    setStagedHostingMode('hub')
    setStagedUseDocker(false)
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
    setStagedHostingMode('hub')
    setStagedUseDocker(false)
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

    const stagedSandboxMode: McpSandboxMode =
      stagedHostingMode === 'hub' && dockerAvailable && stagedUseDocker ? 'docker' : 'process'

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
          await saveHostedMcpServer(item.slug, {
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
          const wantsHub = stagedHostingMode === 'hub'
          const needsPostBundleHubFlip =
            wantsHub &&
            stagedIsArchive &&
            Boolean(stagedArchiveBase64) &&
            !isStandardHubRuntime(cmd[0])

          await saveHostedMcpServer(item.slug, {
            type: 'local',
            command: cmd,
            enabled: true,
            hostingMode: needsPostBundleHubFlip ? 'device' : stagedHostingMode,
            sandboxMode: needsPostBundleHubFlip ? 'process' : stagedSandboxMode,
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
              if (needsPostBundleHubFlip) {
                await saveHostedMcpServer(item.slug, {
                  hostingMode: 'hub',
                  sandboxMode: stagedSandboxMode,
                })
              }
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
      setNotice(`Added ${fullyApprovedSlugs.join(', ')}.`)
      if (saveErrors.length === 0) {
        const wasDesktop = stagedSource === 'desktop'
        setUploadedFile(null)
        setStagedEntries([])
        setStagedErrors([])
        setStagedBundleStats(null)
        setStagedArchiveBase64(null)
        setStagedIsArchive(false)
        setStagedHostingMode('hub')
        setStagedUseDocker(false)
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

  function openHostingDialog(server: McpServer) {
    if (!canManageAllowlist || server.type !== 'local') return
    setHostingServer(server)
    setHostingDraftMode(server.hostingMode === 'hub' ? 'hub' : 'device')
    setHostingDraftSandbox(server.sandboxMode === 'docker' ? 'docker' : 'process')
    setHostingError('')
    setError('')
    setNotice('')
  }

  async function handleSaveHosting(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!hostingServer || hostingSaving) return
    setHostingSaving(true)
    setHostingError('')
    const nextSandbox: McpSandboxMode =
      hostingDraftMode === 'hub' && dockerAvailable && hostingDraftSandbox === 'docker'
        ? 'docker'
        : 'process'
    try {
      await saveHostedMcpServer(hostingServer.name, {
        hostingMode: hostingDraftMode,
        sandboxMode: nextSandbox,
      })
      const label = hostingServer.displayName ?? hostingServer.name
      setHostingServer(null)
      await handleSaved(
        hostingDraftMode === 'hub'
          ? `${label} now runs self-hosted on the Hub (${nextSandbox === 'docker' ? 'Docker' : 'Process'}) across all devices and phones.`
          : `${label} now runs on paired computers.`,
      )
    } catch (err: unknown) {
      setHostingError(errorMessage(err))
    } finally {
      setHostingSaving(false)
    }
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

  async function handleAddStarter(item: StarterCatalogItem) {
    const { mcp, name, description } = item
    const hostingDefaults = resolveCatalogHostingDefaults(item)
    setStarterBusySlug(mcp.slug)
    setError('')
    setNotice('')
    setDcrFallbackItem(null)
    try {
      await saveHostedMcpServer(mcp.slug, {
        ...(mcp.type === 'remote'
          ? { type: 'remote' as const, url: mcp.url }
          : { type: 'local' as const, command: [mcp.command, ...mcp.args] }),
        enabled: true,
        displayName: name,
        description,
        ...hostingDefaults,
        ...(mcp.userConfig ? { userConfig: mcp.userConfig } : {}),
      })
      await handleSaved(
        hostingDefaults.hostingMode === 'hub'
          ? `Added ${name} self-hosted on the Hub. Ready to use on phones and all devices.`
          : `Added ${name}. Choose Turn on to use it.`,
      )
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setStarterBusySlug(null)
    }
  }

  async function handleConnectOAuthStarter(item: StarterCatalogItem) {
    if (item.mcp.type !== 'remote') return
    setStarterBusySlug(item.mcp.slug)
    setError('')
    setNotice('')
    setDcrFallbackItem(null)
    try {
      const urlKey = normalizeMcpUrlKey(item.mcp.url)
      const existingApp = oauthApps.find(
        (app) => app.mcpUrl && normalizeMcpUrlKey(app.mcpUrl) === urlKey,
      )
      let appId = existingApp?.id ?? null
      if (!appId) {
        const registered = await registerRemoteOAuthMcp({
          mcpUrl: item.mcp.url,
          name: item.name,
          slug: item.mcp.slug,
        })
        appId = extractRegisteredConnectorResult(registered).appId
      }
      if (appId) {
        const { authorizeUrl } = await startOAuthConnectorConnect(appId)
        const parsedAuth = new URL(authorizeUrl)
        if (parsedAuth.protocol !== 'https:' && parsedAuth.protocol !== 'http:') {
          throw new Error('Server returned an invalid OAuth authorization URL.')
        }
        window.location.assign(parsedAuth.toString())
        return
      }
      await handleSaved(`Registered ${item.name}. Choose Sign in under Apps to finish connecting.`)
    } catch (err: unknown) {
      setDcrFallbackItem(item)
      setError(
        `Could not start 1-click OAuth for ${item.name}: ${errorMessage(err)}. You can still add it as a Remote MCP server.`,
      )
    } finally {
      setStarterBusySlug(null)
    }
  }

  async function handleTestHosted(server: McpServer) {
    setHostedTests((prev) => ({ ...prev, [server.name]: 'busy' }))
    let result: HostedMcpTestResponse
    try {
      result = await testHostedMcpServer(server.name)
    } catch (err: unknown) {
      result = { ok: false, tools: [], durationMs: 0, error: errorMessage(err) }
    }
    setHostedTests((prev) => ({ ...prev, [server.name]: result }))
    // Refresh live worker state after testing.
    void getHostedMcpStatus()
      .then((status) => {
        setDockerAvailable(Boolean(status.dockerAvailable))
        setHostedServers(Array.isArray(status.servers) ? status.servers : [])
      })
      .catch(() => {})
  }

  async function handleToggleHubEnabled(server: McpServer, nextEnabled: boolean) {
    if (!canManageAllowlist || togglingEnabled !== null) return
    setTogglingEnabled(server.name)
    setError('')
    setNotice('')
    try {
      await saveHostedMcpServer(server.name, { enabled: nextEnabled })
      await handleSaved(
        nextEnabled
          ? `${server.displayName ?? server.name} is enabled on the Hub.`
          : `${server.displayName ?? server.name} is paused on the Hub.`,
      )
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setTogglingEnabled(null)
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

  const hostedByName = useMemo(
    () => new Map(hostedServers.map((item) => [item.name, item])),
    [hostedServers],
  )

  const connectedOAuthUrls = useMemo(() => {
    const urls = new Set<string>()
    for (const app of oauthApps) {
      if (app.mcpUrl && app.connection?.connected) {
        urls.add(normalizeMcpUrlKey(app.mcpUrl))
      }
    }
    return urls
  }, [oauthApps])

  const registeredOAuthUrls = useMemo(() => {
    const urls = new Set<string>()
    for (const app of oauthApps) {
      if (app.mcpUrl) {
        urls.add(normalizeMcpUrlKey(app.mcpUrl))
      }
    }
    return urls
  }, [oauthApps])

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
        setNotice(`${displayName} is on for ${activeDevice.name}.`)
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

  const hasLocalStagedEntry = stagedEntries.some((item) => item.entry.type === 'local')

  return (
    <SettingsGroup
      id="tools-mcp"
      icon="plug"
      title="MCP servers"
      description="Extra tools for agents — self-hosted on the Hub across phones & all devices, or synced to paired computers."
      hint={
        <Hint text="Hub-hosted MCP servers run directly on the MoreHelm hub so they work on phones and every device automatically. Device-hosted servers sync to your paired computer." />
      }
      actions={
        canManageAllowlist ? (
          <Button
            variant={servers.length === 0 ? 'primary' : 'secondary'}
            size="sm"
            onClick={() => {
              setDcrFallbackItem(null)
              setAdding(true)
            }}
          >
            <Icon name="plus" size={14} />
            <span>Add MCP servers</span>
          </Button>
        ) : null
      }
    >
      {error ? (
        <Banner
          tone="danger"
          action={
            dcrFallbackItem ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={starterBusySlug !== null}
                onClick={() => void handleAddStarter(dcrFallbackItem)}
              >
                Add as Remote MCP instead
              </Button>
            ) : undefined
          }
        >
          {error}
        </Banner>
      ) : null}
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
          Connect a computer under Devices to run device-local MCP servers. Hub-hosted and cloud
          plugins work immediately across phones and all devices.
        </Banner>
      ) : null}

      {loading ? (
        <p className="muted small settings-zero-margin">Loading MCP servers…</p>
      ) : servers.length === 0 ? (
        <EmptyState
          title="No MCP servers yet"
          description={
            canManageAllowlist
              ? 'Add 1-click cloud OAuth apps, self-hosted Hub plugins, or drop an .mcpb bundle.'
              : 'An owner or admin adds MCP servers, and then they appear here.'
          }
        />
      ) : (
        <div className="settings-stack-sm">
          {servers.map((server) => {
            const cred = creds.find((c) => c.serverName === server.name)
            const hasPersonal = Boolean(cred && (cred.hasEnvironment || cred.hasHeaders))
            const isHubHosted = server.type === 'local' && server.hostingMode === 'hub'
            const hostedStatus = isHubHosted ? hostedByName.get(server.name) : undefined
            const hostedTestResult = isHubHosted ? hostedTests[server.name] : undefined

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

            const statusNode = isHubHosted ? (
              <span className="settings-inline-row">
                {!server.enabled ? (
                  <StatusDot state="offline" label="Disabled" />
                ) : hostedStatus?.state === 'running' ? (
                  <StatusDot
                    state="ready"
                    label={`Running · ${hostedStatus.toolCount} ${
                      hostedStatus.toolCount === 1 ? 'tool' : 'tools'
                    }`}
                  />
                ) : hostedStatus?.state === 'error' ? (
                  <StatusDot state="offline" label="Error" />
                ) : needsKey ? (
                  <StatusDot state="waiting" label="Needs your key" />
                ) : (
                  <StatusDot state="idle" label="Stopped" />
                )}
                <Tag tone="accent">Self-hosted on Hub</Tag>
                <Tag tone="neutral">{server.sandboxMode === 'docker' ? 'Docker' : 'Process'}</Tag>
                {hasPersonal ? <Tag tone="ok">Key saved</Tag> : null}
              </span>
            ) : (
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

            const primaryCta = isHubHosted ? (
              <>
                {needsKey ? (
                  <Button variant="primary" size="sm" onClick={() => setKeyServer(server)}>
                    Your key
                  </Button>
                ) : null}
                {canManageAllowlist ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={!server.enabled || hostedTestResult === 'busy'}
                    onClick={() => void handleTestHosted(server)}
                  >
                    {hostedTestResult === 'busy' ? 'Testing…' : 'Test'}
                  </Button>
                ) : !needsKey ? (
                  <Button variant="secondary" size="sm" onClick={() => setKeyServer(server)}>
                    Configure
                  </Button>
                ) : null}
              </>
            ) : needsKey ? (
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

            const rowTone = !server.enabled
              ? 'warn'
              : isHubHosted
                ? hostedStatus?.state === 'error'
                  ? 'danger'
                  : hostedStatus?.state === 'running'
                    ? 'ok'
                    : needsKey
                      ? 'warn'
                      : 'default'
                : isActiveOnDevice
                  ? 'ok'
                  : needsKey
                    ? 'warn'
                    : 'default'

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
                  active={isHubHosted ? hostedStatus?.state === 'running' : isActiveOnDevice}
                  tone={rowTone}
                  control={
                    <>
                      {isHubHosted ? (
                        canManageAllowlist ? (
                          <Switch
                            checked={server.enabled}
                            ariaLabel={`Enable ${displayName} on Hub`}
                            disabled={togglingEnabled !== null}
                            onCheckedChange={(checked) =>
                              void handleToggleHubEnabled(server, checked)
                            }
                          />
                        ) : null
                      ) : (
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
                      )}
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
                      {isHubHosted && canManageAllowlist ? (
                        <DropdownMenuItem
                          disabled={!server.enabled || hostedTestResult === 'busy'}
                          onClick={() => void handleTestHosted(server)}
                        >
                          <Icon name="activity" size={14} />
                          <span>Test on Hub</span>
                        </DropdownMenuItem>
                      ) : !isHubHosted && !server.hasBundle ? (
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
                          {server.type === 'local' ? (
                            <DropdownMenuItem onClick={() => openHostingDialog(server)}>
                              <Icon name="server" size={14} />
                              <span>Hosting &amp; isolation…</span>
                            </DropdownMenuItem>
                          ) : null}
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

                {isHubHosted && hostedStatus?.state === 'error' && hostedStatus.lastError ? (
                  <Banner tone="danger">
                    <span className="settings-break-all">
                      Hub worker error: {hostedStatus.lastError}
                    </span>
                  </Banner>
                ) : null}

                {isHubHosted ? <HostedMcpTestReport result={hostedTestResult} /> : null}

                {!isHubHosted && activeDevice && confirmingCheck === server.name ? (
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

                {!isHubHosted && activeDevice && !devicePermitted ? (
                  <div className="mcp-gallery-permit-note">
                    {canManageAllowlist
                      ? `Not allowed on ${activeDevice.name} yet. Choose Device access in the menu to allow it.`
                      : `Not allowed on ${activeDevice.name}. Ask an owner or admin for access.`}
                  </div>
                ) : null}

                {!isHubHosted && activeDevice ? (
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
                    <div className="settings-inline-row-between">
                      <span className="muted small">
                        Slug: <code>{server.name}</code>
                        {server.type === 'local'
                          ? isHubHosted
                            ? ` · Self-hosted on Hub (${
                                server.sandboxMode === 'docker' ? 'Docker' : 'Process'
                              })`
                            : ' · Paired computers'
                          : ''}
                        {server.bundleSizeBytes
                          ? ` · ${formatByteSize(server.bundleSizeBytes)} bundle`
                          : ''}
                      </span>
                      {canManageAllowlist && server.type === 'local' ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => openHostingDialog(server)}
                        >
                          Change hosting
                        </Button>
                      ) : null}
                    </div>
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
          description="Pick a 1-click cloud OAuth app or self-hosted Hub plugin, paste mcpServers JSON, or drop an .mcpb bundle."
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
            {error ? (
              <Banner
                tone="danger"
                action={
                  dcrFallbackItem ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={starterBusySlug !== null}
                      onClick={() => void handleAddStarter(dcrFallbackItem)}
                    >
                      Add as Remote MCP instead
                    </Button>
                  ) : undefined
                }
              >
                {error}
              </Banner>
            ) : null}
            <McpStarterCatalogGrid
              existingSlugs={existingSlugs}
              busySlug={starterBusySlug}
              hostedStatuses={hostedByName}
              connectedOAuthUrls={connectedOAuthUrls}
              registeredOAuthUrls={registeredOAuthUrls}
              onAdd={(item) => void handleAddStarter(item)}
              onConnectOAuthDcr={(item) => void handleConnectOAuthStarter(item)}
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
            Only an owner or admin can add <code>{activeStagedFile.name}</code>. Send them the file,
            and it shows up here once they add it.
          </Banner>
        ) : (
          <div className="settings-subbox" role="region" aria-label="Staged .mcpb bundle review">
            <div className="settings-inline-row-between">
              <div className="settings-item-title-row">
                <strong className="small">Check before adding: {activeStagedFile.name}</strong>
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

                {hasLocalStagedEntry ? (
                  <div className="settings-stack-sm">
                    <span className="small">
                      <strong>Where it runs</strong>
                    </span>
                    <div
                      className="plugin-hosting-grid"
                      role="radiogroup"
                      aria-label="Where staged MCP runs"
                    >
                      <label
                        className={[
                          'plugin-hosting-option',
                          stagedHostingMode === 'hub' ? 'plugin-hosting-option-active' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      >
                        <input
                          type="radio"
                          className="sr-only"
                          name={stagedHostingRadioName}
                          value="hub"
                          checked={stagedHostingMode === 'hub'}
                          disabled={stagedSaveBusy}
                          onChange={() => setStagedHostingMode('hub')}
                        />
                        <span className="plugin-hosting-title">
                          Self-host on Hub (works on phone &amp; all devices)
                        </span>
                        <span className="plugin-hosting-desc">
                          Runs directly on the MoreHelm hub with zero desktop setup.
                        </span>
                      </label>

                      <label
                        className={[
                          'plugin-hosting-option',
                          stagedHostingMode === 'device' ? 'plugin-hosting-option-active' : '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      >
                        <input
                          type="radio"
                          className="sr-only"
                          name={stagedHostingRadioName}
                          value="device"
                          checked={stagedHostingMode === 'device'}
                          disabled={stagedSaveBusy}
                          onChange={() => setStagedHostingMode('device')}
                        />
                        <span className="plugin-hosting-title">Run on paired computers</span>
                        <span className="plugin-hosting-desc">
                          Syncs to permitted desktop devices.
                        </span>
                      </label>
                    </div>

                    {stagedHostingMode === 'hub' ? (
                      <div className="plugin-docker-box">
                        <Switch
                          id="staged-docker-isolation"
                          checked={dockerAvailable && stagedUseDocker}
                          disabled={stagedSaveBusy || !dockerAvailable}
                          onCheckedChange={setStagedUseDocker}
                          label="Docker container isolation"
                          description={
                            dockerAvailable
                              ? 'Run inside a hardened Docker container (--network=none, dropped capabilities).'
                              : 'Docker is not installed or running on this hub host. Runs as an isolated child process.'
                          }
                        />
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {stagedHostingMode === 'device' || !hasLocalStagedEntry ? (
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
                        <span className="muted small">Pick them below.</span>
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
                ) : null}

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

      {canManageAllowlist && hostingServer ? (
        <Dialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen && !hostingSaving) {
              setHostingServer(null)
              setHostingError('')
            }
          }}
          title={`Hosting for ${hostingServer.displayName ?? hostingServer.name}`}
          description="Choose whether this local MCP server runs directly on the MoreHelm hub or on each member's paired computer."
          size="md"
          dismissible={!hostingSaving}
          footer={
            <ButtonGroup align="end">
              <Button
                variant="ghost"
                disabled={hostingSaving}
                onClick={() => {
                  setHostingServer(null)
                  setHostingError('')
                }}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                type="submit"
                form="mcp-hosting-mode-form"
                disabled={hostingSaving}
              >
                {hostingSaving ? 'Saving…' : 'Save hosting'}
              </Button>
            </ButtonGroup>
          }
        >
          <form
            id="mcp-hosting-mode-form"
            className="settings-stack"
            onSubmit={(event) => void handleSaveHosting(event)}
          >
            {hostingError ? <Banner tone="danger">{hostingError}</Banner> : null}

            <div
              className="plugin-hosting-grid"
              role="radiogroup"
              aria-label="MCP server hosting location"
            >
              <label
                className={[
                  'plugin-hosting-option',
                  hostingDraftMode === 'hub' ? 'plugin-hosting-option-active' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                <input
                  type="radio"
                  className="sr-only"
                  name={hostingDialogRadioName}
                  value="hub"
                  checked={hostingDraftMode === 'hub'}
                  disabled={hostingSaving}
                  onChange={() => setHostingDraftMode('hub')}
                />
                <span className="plugin-hosting-title">
                  Hub-hosted (all devices &amp; phone)
                </span>
                <span className="plugin-hosting-desc">
                  Runs per-user isolated workers on the MoreHelm hub — works from phones and laptops
                  with zero local installs.
                </span>
              </label>

              <label
                className={[
                  'plugin-hosting-option',
                  hostingDraftMode === 'device' ? 'plugin-hosting-option-active' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                <input
                  type="radio"
                  className="sr-only"
                  name={hostingDialogRadioName}
                  value="device"
                  checked={hostingDraftMode === 'device'}
                  disabled={hostingSaving}
                  onChange={() => setHostingDraftMode('device')}
                />
                <span className="plugin-hosting-title">Paired computers</span>
                <span className="plugin-hosting-desc">
                  Runs on each member&apos;s paired workstation — best for local files and desktop
                  apps.
                </span>
              </label>
            </div>

            {hostingDraftMode === 'hub' ? (
              <div className="plugin-docker-box">
                <Switch
                  id="mcp-hosting-docker-switch"
                  checked={dockerAvailable && hostingDraftSandbox === 'docker'}
                  disabled={hostingSaving || !dockerAvailable}
                  onCheckedChange={(checked) =>
                    setHostingDraftSandbox(checked ? 'docker' : 'process')
                  }
                  label="Docker container isolation"
                  description={
                    dockerAvailable
                      ? 'Run inside a hardened Docker container (--network=none, dropped capabilities, 512 MiB memory cap).'
                      : 'Docker is not installed or running on this hub host. Hub-hosted servers run as isolated child processes.'
                  }
                />
              </div>
            ) : null}
          </form>
        </Dialog>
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
                Not allowed on <strong>{activeDevice.name}</strong>. Choose another computer, or ask
                an owner or admin for access.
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
