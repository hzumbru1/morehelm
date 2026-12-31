import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  parseMcpServersJsonSnippet,
  stripJsonComments,
  type McpBundleStats,
  type McpHostingMode,
  type McpImportError,
  type McpSandboxMode,
  type McpUserConfigField,
  type ParsedMcpImportEntry,
  type ParsedMcpSnippetEntry,
} from '@morehelm/shared'
import {
  errorMessage,
  previewMcpImport,
  uploadMcpServerBundle,
} from '../api.js'
import {
  detectPluginPasteInput,
  getHostedMcpStatus,
  isStandardHubRuntime,
  registerRemoteOAuthMcp,
  resolveSnippetDefaultHostingMode,
  saveHostedMcpServer,
  startOAuthConnectorConnect,
  type PluginPasteDetection,
} from '../hosted-mcp-api.js'
import { extractRegisteredConnectorResult } from '../oauth-setup-links.js'
import {
  Banner,
  Button,
  ButtonGroup,
  Dialog,
  Field,
  Icon,
  Input,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tag,
  Textarea,
} from '../ui/index.js'
import { BrandIcon } from './BrandIcon.js'
import { DEFAULT_MCPB_MAX_BYTES, McpbDropzone } from './McpbDropzone.js'

export { detectPluginPasteInput, type PluginPasteDetection }

export interface UnifiedPluginInstallerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Called when a GitHub repo / plugin / `.mcpb` release link is detected and confirmed. */
  onCheckLink: (url: string) => void
  /** Called after one or more MCP servers, Remote MCPs, or `.mcpb` bundles are installed. */
  onInstalled: (notice: string, options?: { openMcpTab?: boolean }) => void
}

interface StagedBundleItem {
  key: string
  slug: string
  entry: ParsedMcpImportEntry
  displayName?: string
  description?: string
  userConfig?: McpUserConfigField[]
  selected: boolean
}

function normalizeBundleSlug(raw: string): string {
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

function containsRedactedPlaceholder(value: string): boolean {
  return value.toUpperCase().includes('[REDACTED]')
}

function resolveSnippetEntryArgs(
  entry: ParsedMcpSnippetEntry,
  overrides: Record<number, string> | undefined,
): string[] {
  const rawArgs = entry.args ?? []
  const redactedSet = new Set(entry.redactedArgIndices ?? [])
  return rawArgs.map((arg, idx) => {
    if (!redactedSet.has(idx) && !containsRedactedPlaceholder(arg)) {
      return arg
    }
    const replacement = (overrides?.[idx] ?? '').trim()
    if (!replacement) return arg
    if (arg.endsWith('=[REDACTED]')) {
      const prefix = arg.slice(0, arg.length - '[REDACTED]'.length)
      return `${prefix}${replacement}`
    }
    return replacement
  })
}

function entryHasUnresolvedRedactedArgs(
  entry: ParsedMcpSnippetEntry,
  overrides: Record<number, string> | undefined,
): boolean {
  if (entry.type !== 'local') return false
  return resolveSnippetEntryArgs(entry, overrides).some(containsRedactedPlaceholder)
}

function describeRedactedArgField(args: readonly string[], idx: number): { label: string; hint: string; placeholder: string } {
  const arg = args[idx] ?? ''
  if (arg.endsWith('=[REDACTED]')) {
    const flag = arg.slice(0, arg.length - '=[REDACTED]'.length)
    return {
      label: `Value for ${flag}`,
      hint: `Replaces ${arg}`,
      placeholder: 'Enter actual value (do not leave [REDACTED])',
    }
  }
  if (arg === '[REDACTED]') {
    const prev = idx > 0 ? args[idx - 1] ?? '' : ''
    return {
      label: prev ? `Value for ${prev}` : `CLI argument #${idx + 1}`,
      hint: `Replaces redacted argument #${idx + 1}`,
      placeholder: 'Enter actual secret or flag value',
    }
  }
  return {
    label: `CLI argument #${idx + 1}`,
    hint: `Replaces ${arg}`,
    placeholder: 'Enter full argument without [REDACTED]',
  }
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Single calm installer modal for workspace admins/owners:
 * - Paste a GitHub repo / plugin / `.mcpb` link -> hands off to OrgImportDialog
 * - Paste a Remote MCP `https://` URL -> 1-click OAuth 2.1 DCR or direct Remote MCP setup
 * - Paste Claude Desktop / Cursor / VS Code JSON -> preview, Hub vs Device toggle,
 *   optional Docker sandbox, inline env/header values, and batch install
 * - Drop a `.mcpb` archive -> preview with Hub vs Device + Docker isolation toggle
 */
export function UnifiedPluginInstaller({
  open,
  onOpenChange,
  onCheckLink,
  onInstalled,
}: UnifiedPluginInstallerProps) {
  const pasteFieldId = useId()
  const remoteModeRadioName = useId()
  const bundleHostingRadioName = useId()

  const [tab, setTab] = useState<'paste' | 'bundle'>('paste')
  const [dockerAvailable, setDockerAvailable] = useState(false)

  // Paste tab state
  const [pasteInput, setPasteInput] = useState('')
  const [remoteMode, setRemoteMode] = useState<'oauth' | 'direct'>('oauth')
  const [remoteName, setRemoteName] = useState('')
  const [remoteSlug, setRemoteSlug] = useState('')
  const [remoteHeaderName, setRemoteHeaderName] = useState('Authorization')
  const [remoteHeaderValue, setRemoteHeaderValue] = useState('')
  const [remoteDcrFallbackReady, setRemoteDcrFallbackReady] = useState(false)

  // JSON snippet overrides (keyed by parsed server slug)
  const [snippetSelected, setSnippetSelected] = useState<Record<string, boolean>>({})
  const [snippetHosting, setSnippetHosting] = useState<Record<string, McpHostingMode>>({})
  const [snippetDocker, setSnippetDocker] = useState<Record<string, boolean>>({})
  const [snippetFieldValues, setSnippetFieldValues] = useState<
    Record<string, Record<string, string>>
  >({})
  const [snippetArgOverrides, setSnippetArgOverrides] = useState<
    Record<string, Record<number, string>>
  >({})

  // Bundle drop tab state
  const [bundleFile, setBundleFile] = useState<File | null>(null)
  const [bundlePreviewBusy, setBundlePreviewBusy] = useState(false)
  const [bundleEntries, setBundleEntries] = useState<StagedBundleItem[]>([])
  const [bundleErrors, setBundleErrors] = useState<McpImportError[]>([])
  const [bundleStats, setBundleStats] = useState<McpBundleStats | null>(null)
  const [bundleArchiveBase64, setBundleArchiveBase64] = useState<string | null>(null)
  const [bundleIsArchive, setBundleIsArchive] = useState(false)
  const [bundleHostingMode, setBundleHostingMode] = useState<McpHostingMode>('hub')
  const [bundleUseDocker, setBundleUseDocker] = useState(false)
  const bundleSeqRef = useRef(0)

  // Shared submit state
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setError('')
    setRemoteDcrFallbackReady(false)
    void getHostedMcpStatus()
      .then((status) => {
        if (!cancelled) {
          setDockerAvailable(Boolean(status.dockerAvailable))
        }
      })
      .catch(() => {
        if (!cancelled) setDockerAvailable(false)
      })
    return () => {
      cancelled = true
    }
  }, [open])

  const detection = useMemo(() => {
    const direct = detectPluginPasteInput(pasteInput)
    if (direct.kind !== 'invalid') return direct
    const stripped = stripJsonComments(pasteInput).trim()
    if (stripped && stripped !== pasteInput.trim()) {
      const retried = detectPluginPasteInput(stripped)
      if (retried.kind === 'json_snippet') return retried
    }
    return direct
  }, [pasteInput])

  const parsedSnippet = useMemo(() => {
    if (detection.kind !== 'json_snippet') return null
    return parseMcpServersJsonSnippet(detection.rawJson)
  }, [detection])

  // Sync pre-filled Remote MCP fields when a new URL is pasted.
  useEffect(() => {
    if (detection.kind === 'remote_mcp_url') {
      setRemoteName(detection.suggestedName)
      setRemoteSlug(detection.suggestedSlug)
      setRemoteHeaderName('Authorization')
      setRemoteHeaderValue('')
      setRemoteMode('oauth')
      setRemoteDcrFallbackReady(false)
      setError('')
    }
  }, [detection.kind, detection.kind === 'remote_mcp_url' ? detection.url : ''])

  // Initialize per-entry selection, hosting defaults, and detected values for JSON snippets.
  useEffect(() => {
    if (!parsedSnippet) {
      setSnippetSelected({})
      setSnippetHosting({})
      setSnippetDocker({})
      setSnippetFieldValues({})
      setSnippetArgOverrides({})
      return
    }
    const nextSelected: Record<string, boolean> = {}
    const nextHosting: Record<string, McpHostingMode> = {}
    const nextDocker: Record<string, boolean> = {}
    const nextFields: Record<string, Record<string, string>> = {}
    const nextArgOverrides: Record<string, Record<number, string>> = {}
    for (const entry of parsedSnippet.entries) {
      nextSelected[entry.name] = true
      nextHosting[entry.name] = resolveSnippetDefaultHostingMode(entry)
      nextDocker[entry.name] = false
      const values: Record<string, string> = {}
      const initial = entry.type === 'local' ? entry.initialEnv : entry.initialHeaders
      for (const field of entry.userConfig ?? []) {
        values[field.key] = initial?.[field.key] ?? ''
      }
      nextFields[entry.name] = values
      if (entry.redactedArgIndices && entry.redactedArgIndices.length > 0) {
        const argMap: Record<number, string> = {}
        for (const idx of entry.redactedArgIndices) {
          argMap[idx] = ''
        }
        nextArgOverrides[entry.name] = argMap
      }
    }
    setSnippetSelected(nextSelected)
    setSnippetHosting(nextHosting)
    setSnippetDocker(nextDocker)
    setSnippetFieldValues(nextFields)
    setSnippetArgOverrides(nextArgOverrides)
    setError('')
  }, [parsedSnippet])

  // Preview dropped `.mcpb` or `.json` file on Tab 2.
  useEffect(() => {
    const seq = ++bundleSeqRef.current
    setBundleEntries([])
    setBundleErrors([])
    setBundleStats(null)
    setBundleArchiveBase64(null)
    setBundleIsArchive(false)
    setError('')
    if (!bundleFile) {
      setBundlePreviewBusy(false)
      return
    }
    let cancelled = false
    setBundlePreviewBusy(true)
    void (async () => {
      try {
        const lower = bundleFile.name.toLowerCase()
        const isArchive = lower.endsWith('.mcpb') || lower.endsWith('.zip')
        let archiveBase64: string | null = null
        let res
        if (isArchive) {
          const buffer = await bundleFile.arrayBuffer()
          if (cancelled || seq !== bundleSeqRef.current) return
          archiveBase64 = arrayBufferToBase64(buffer)
          res = await previewMcpImport({
            format: 'mcpb-archive',
            archiveBase64,
          })
        } else {
          const text = await bundleFile.text()
          if (cancelled || seq !== bundleSeqRef.current) return
          const inferredFormat: 'mcpServers' | 'mcpb' =
            lower.includes('manifest') || text.includes('"manifest_version"')
              ? 'mcpb'
              : 'mcpServers'
          res = await previewMcpImport({
            format: inferredFormat,
            content: text,
          })
        }
        if (cancelled || seq !== bundleSeqRef.current) return

        const nextEntries: StagedBundleItem[] = []
        const nextErrors: McpImportError[] = [...res.errors]
        for (const entry of res.entries) {
          const slug = normalizeBundleSlug(entry.name)
          if (!slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
            nextErrors.push({
              name: entry.name,
              message: `${bundleFile.name}: could not derive a valid lowercase MCP slug`,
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
            key: `${bundleFile.name}:${slug}:${entry.type}:${entry.url ?? entry.command ?? ''}`,
            slug,
            entry: patchedEntry,
            ...(displayName ? { displayName } : {}),
            ...(description ? { description } : {}),
            ...(userConfig && userConfig.length > 0 ? { userConfig } : {}),
            selected: true,
          })
        }
        setBundleIsArchive(isArchive)
        setBundleArchiveBase64(archiveBase64)
        setBundleStats(res.bundleStats ?? null)
        setBundleEntries(nextEntries)
        setBundleErrors(nextErrors)
      } catch (err: unknown) {
        if (!cancelled && seq === bundleSeqRef.current) {
          setError(errorMessage(err))
        }
      } finally {
        if (!cancelled && seq === bundleSeqRef.current) {
          setBundlePreviewBusy(false)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [bundleFile])

  function resetAll() {
    setPasteInput('')
    setBundleFile(null)
    setBundleEntries([])
    setBundleErrors([])
    setBundleStats(null)
    setBundleArchiveBase64(null)
    setBundleIsArchive(false)
    setBundleHostingMode('hub')
    setBundleUseDocker(false)
    setRemoteDcrFallbackReady(false)
    setError('')
  }

  function handleClose() {
    if (busy) return
    resetAll()
    onOpenChange(false)
  }

  function handleInspectGitHubLink() {
    if (detection.kind !== 'github_link' || busy) return
    const url = detection.url
    resetAll()
    onOpenChange(false)
    onCheckLink(url)
  }

  async function handleInstallRemoteUrl(overrideMode?: 'oauth' | 'direct') {
    if (detection.kind !== 'remote_mcp_url' || busy) return
    const activeMode = overrideMode ?? remoteMode
    const slug = normalizeBundleSlug(remoteSlug || detection.suggestedSlug)
    const displayName = remoteName.trim() || detection.suggestedName
    if (!slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
      setError('Use lowercase letters, digits, and dashes for the server slug.')
      return
    }
    setBusy(true)
    setError('')
    setRemoteDcrFallbackReady(false)
    try {
      if (activeMode === 'oauth') {
        const registered = await registerRemoteOAuthMcp({
          mcpUrl: detection.url,
          name: displayName,
          slug,
        })
        const { appId } = extractRegisteredConnectorResult(registered)
        if (appId) {
          const { authorizeUrl } = await startOAuthConnectorConnect(appId)
          const parsedAuth = new URL(authorizeUrl)
          if (parsedAuth.protocol !== 'https:' && parsedAuth.protocol !== 'http:') {
            throw new Error('Server returned an invalid OAuth authorization URL.')
          }
          window.location.assign(parsedAuth.toString())
          return
        }
        resetAll()
        onOpenChange(false)
        onInstalled(`Registered ${displayName}. Choose Sign in under Apps to finish connecting.`)
        return
      }

      const headerKey = remoteHeaderName.trim()
      const headerVal = remoteHeaderValue.trim()
      const headers = headerKey && headerVal ? { [headerKey]: headerVal } : undefined
      await saveHostedMcpServer(slug, {
        type: 'remote',
        url: detection.url,
        enabled: true,
        displayName,
        ...(headers ? { headers } : {}),
      })
      resetAll()
      onOpenChange(false)
      onInstalled(`Added ${displayName}.`, { openMcpTab: true })
    } catch (err: unknown) {
      const msg = errorMessage(err)
      if (activeMode === 'oauth') {
        setRemoteDcrFallbackReady(true)
        setError(
          `Automatic OAuth sign-in discovery did not complete (${msg}). You can still add this URL directly as a Remote MCP server.`,
        )
      } else {
        setError(msg)
      }
    } finally {
      setBusy(false)
    }
  }

  async function handleInstallSnippetEntries() {
    if (!parsedSnippet || busy) return
    const chosen: ParsedMcpSnippetEntry[] = parsedSnippet.entries.filter(
      (entry) => snippetSelected[entry.name] !== false,
    )
    if (chosen.length === 0) return

    setBusy(true)
    setError('')
    const installedSlugs: string[] = []
    const failures: string[] = []

    for (const entry of chosen) {
      try {
        const entered = snippetFieldValues[entry.name] ?? {}
        const cleanSecrets: Record<string, string> = {}
        for (const [key, val] of Object.entries(entered)) {
          const trimmedVal = val.trim()
          if (trimmedVal.length > 0) {
            cleanSecrets[key] = trimmedVal
          }
        }
        const meta = {
          ...(entry.displayName ? { displayName: entry.displayName } : {}),
          ...(entry.description ? { description: entry.description } : {}),
          ...(entry.userConfig && entry.userConfig.length > 0
            ? { userConfig: entry.userConfig }
            : {}),
        }

        if (entry.type === 'remote') {
          if (!entry.url) {
            failures.push(`${entry.name}: missing remote URL`)
            continue
          }
          await saveHostedMcpServer(entry.name, {
            type: 'remote',
            url: entry.url,
            enabled: true,
            ...meta,
            ...(Object.keys(cleanSecrets).length > 0 ? { headers: cleanSecrets } : {}),
          })
        } else {
          const resolvedArgs = resolveSnippetEntryArgs(entry, snippetArgOverrides[entry.name])
          const command = [entry.command ?? '', ...resolvedArgs].filter(Boolean)
          if (command.length === 0) {
            failures.push(`${entry.name}: missing command`)
            continue
          }
          if (command.some(containsRedactedPlaceholder)) {
            failures.push(
              `${entry.name}: replace redacted [REDACTED] CLI arguments before saving`,
            )
            continue
          }
          const hostingMode: McpHostingMode =
            snippetHosting[entry.name] ?? resolveSnippetDefaultHostingMode(entry)
          const sandboxMode: McpSandboxMode =
            hostingMode === 'hub' && dockerAvailable && snippetDocker[entry.name]
              ? 'docker'
              : 'process'
          await saveHostedMcpServer(entry.name, {
            type: 'local',
            command,
            enabled: true,
            hostingMode,
            sandboxMode,
            ...meta,
            ...(Object.keys(cleanSecrets).length > 0 ? { environment: cleanSecrets } : {}),
          })
        }
        installedSlugs.push(entry.name)
      } catch (err: unknown) {
        failures.push(`${entry.name}: ${errorMessage(err)}`)
      }
    }

    if (installedSlugs.length > 0 && failures.length === 0) {
      resetAll()
      onOpenChange(false)
      onInstalled(
        `Added ${installedSlugs.join(', ')}.`,
        { openMcpTab: true },
      )
    } else if (installedSlugs.length > 0) {
      setError(
        `Added ${installedSlugs.join(', ')}, but failed on: ${failures.join('; ')}`,
      )
      onInstalled(`Added ${installedSlugs.join(', ')}.`, { openMcpTab: true })
    } else {
      setError(failures.join('; ') || 'Could not install the selected MCP servers.')
    }
    setBusy(false)
  }

  async function handleInstallBundleEntries() {
    if (busy || bundlePreviewBusy) return
    const chosen = bundleEntries.filter((item) => item.selected)
    if (chosen.length === 0) return

    setBusy(true)
    setError('')
    const installedSlugs: string[] = []
    const failures: string[] = []

    const sandboxMode: McpSandboxMode =
      bundleHostingMode === 'hub' && dockerAvailable && bundleUseDocker ? 'docker' : 'process'

    for (const item of chosen) {
      try {
        const meta = {
          ...(item.displayName ? { displayName: item.displayName } : {}),
          ...(item.description ? { description: item.description } : {}),
          ...(item.userConfig && item.userConfig.length > 0
            ? { userConfig: item.userConfig }
            : {}),
        }
        if (item.entry.type === 'remote') {
          if (!item.entry.url) {
            failures.push(`${item.slug}: missing remote URL`)
            continue
          }
          await saveHostedMcpServer(item.slug, {
            type: 'remote',
            url: item.entry.url,
            enabled: true,
            ...meta,
          })
        } else {
          const command = [item.entry.command ?? '', ...(item.entry.args ?? [])].filter(Boolean)
          if (command.length === 0) {
            failures.push(`${item.slug}: missing command`)
            continue
          }
          if (command.some(containsRedactedPlaceholder)) {
            failures.push(
              `${item.slug}: command contains redacted [REDACTED] CLI arguments; replace them via Paste URL or JSON instead`,
            )
            continue
          }
          const wantsHub = bundleHostingMode === 'hub'
          const needsPostBundleHubFlip =
            wantsHub &&
            bundleIsArchive &&
            Boolean(bundleArchiveBase64) &&
            !isStandardHubRuntime(command[0])

          await saveHostedMcpServer(item.slug, {
            type: 'local',
            command,
            enabled: true,
            hostingMode: needsPostBundleHubFlip ? 'device' : bundleHostingMode,
            sandboxMode: needsPostBundleHubFlip ? 'process' : sandboxMode,
            ...meta,
          })

          if (bundleIsArchive && bundleArchiveBase64) {
            await uploadMcpServerBundle(item.slug, {
              archiveBase64: bundleArchiveBase64,
              filename: bundleFile?.name ?? `${item.slug}.mcpb`,
            })
            if (needsPostBundleHubFlip) {
              await saveHostedMcpServer(item.slug, {
                hostingMode: 'hub',
                sandboxMode,
              })
            }
          }
        }
        installedSlugs.push(item.slug)
      } catch (err: unknown) {
        failures.push(`${item.slug}: ${errorMessage(err)}`)
      }
    }

    if (installedSlugs.length > 0 && failures.length === 0) {
      resetAll()
      onOpenChange(false)
      onInstalled(`Added ${installedSlugs.join(', ')}.`, { openMcpTab: true })
    } else if (installedSlugs.length > 0) {
      setError(
        `Added ${installedSlugs.join(', ')}, but failed on: ${failures.join('; ')}`,
      )
      onInstalled(`Added ${installedSlugs.join(', ')}.`, { openMcpTab: true })
    } else {
      setError(failures.join('; ') || 'Could not install the bundle.')
    }
    setBusy(false)
  }

  const selectedSnippetCount = parsedSnippet
    ? parsedSnippet.entries.filter((entry) => snippetSelected[entry.name] !== false).length
    : 0

  const selectedSnippetHasRedactedArgs = parsedSnippet
    ? parsedSnippet.entries.some(
        (entry) =>
          snippetSelected[entry.name] !== false &&
          entryHasUnresolvedRedactedArgs(entry, snippetArgOverrides[entry.name]),
      )
    : false

  const selectedBundleCount = bundleEntries.filter((item) => item.selected).length
  const selectedBundleHasRedactedArgs = bundleEntries.some(
    (item) =>
      item.selected &&
      item.entry.type === 'local' &&
      (item.entry.args ?? []).some(containsRedactedPlaceholder),
  )

  let primaryFooterButton: ReactNode = null
  if (tab === 'paste') {
    if (detection.kind === 'github_link') {
      primaryFooterButton = (
        <Button variant="primary" disabled={busy} onClick={handleInspectGitHubLink}>
          Inspect &amp; review link
        </Button>
      )
    } else if (detection.kind === 'remote_mcp_url') {
      primaryFooterButton = (
        <Button
          variant="primary"
          disabled={busy}
          onClick={() => void handleInstallRemoteUrl()}
        >
          {busy
            ? remoteMode === 'oauth'
              ? 'Connecting…'
              : 'Adding…'
            : remoteMode === 'oauth'
              ? 'Connect with OAuth'
              : 'Add Remote MCP'}
        </Button>
      )
    } else if (detection.kind === 'json_snippet' && parsedSnippet) {
      primaryFooterButton = (
        <Button
          variant="primary"
          disabled={busy || selectedSnippetCount === 0 || selectedSnippetHasRedactedArgs}
          onClick={() => void handleInstallSnippetEntries()}
        >
          {busy
            ? 'Installing…'
            : selectedSnippetCount === 1
              ? 'Install 1 server'
              : `Install ${selectedSnippetCount} servers`}
        </Button>
      )
    }
  } else if (tab === 'bundle' && bundleEntries.length > 0) {
    primaryFooterButton = (
      <Button
        variant="primary"
        disabled={
          busy || bundlePreviewBusy || selectedBundleCount === 0 || selectedBundleHasRedactedArgs
        }
        onClick={() => void handleInstallBundleEntries()}
      >
        {busy ? 'Installing…' : 'Add to workspace'}
      </Button>
    )
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) handleClose()
        else onOpenChange(true)
      }}
      title="Add plugin or connector"
      description="Paste a GitHub repo or .mcpb link, a Remote MCP URL, or a Claude Desktop / Cursor / VS Code JSON snippet — or drop a .mcpb bundle."
      size="lg"
      dismissible={!busy}
      footer={
        <ButtonGroup align="end">
          <Button variant="ghost" disabled={busy} onClick={handleClose}>
            Cancel
          </Button>
          {primaryFooterButton}
        </ButtonGroup>
      }
    >
      <div className="plugin-installer-section">
        {error ? (
          <Banner
            tone="danger"
            action={
              remoteDcrFallbackReady && detection.kind === 'remote_mcp_url' ? (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    setRemoteMode('direct')
                    void handleInstallRemoteUrl('direct')
                  }}
                >
                  Save as Remote MCP instead
                </Button>
              ) : undefined
            }
          >
            {error}
          </Banner>
        ) : null}

        <Tabs
          value={tab}
          onValueChange={(next) => {
            setTab(next === 'bundle' ? 'bundle' : 'paste')
            setError('')
          }}
          className="plugin-installer-tabs"
        >
          <TabsList aria-label="Install method">
            <TabsTrigger value="paste">
              <Icon name="plug" size={14} />
              <span>Paste URL or JSON</span>
            </TabsTrigger>
            <TabsTrigger value="bundle">
              <Icon name="upload" size={14} />
              <span>Upload .mcpb</span>
            </TabsTrigger>
          </TabsList>

          <TabsContent value="paste" className="plugin-installer-section">
            <Field
              label="Paste anything to install"
              htmlFor={pasteFieldId}
              hint="Auto-detects GitHub links, Remote MCP URLs (https://...), and Claude Desktop / Cursor / VS Code mcpServers JSON."
            >
              <Textarea
                id={pasteFieldId}
                rows={5}
                spellCheck={false}
                disabled={busy}
                placeholder={`https://github.com/owner/plugin-repo\nhttps://mcp.example.com/mcp\n{ "mcpServers": { "memory": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-memory"] } } }`}
                value={pasteInput}
                onChange={(event) => {
                  setPasteInput(event.target.value)
                  setError('')
                  setRemoteDcrFallbackReady(false)
                }}
              />
            </Field>

            {detection.kind === 'invalid' ? (
              <Banner tone="warn">{detection.reason}</Banner>
            ) : null}

            {detection.kind === 'github_link' ? (
              <div className="plugin-detect-card">
                <div className="plugin-detect-head">
                  <div className="settings-inline-row">
                    <BrandIcon name="github" fallback="app" size={18} framed />
                    <div className="settings-item-title-row">
                      <strong>{detection.label}</strong>
                      <Tag tone="accent">
                        {detection.isMcpbRelease ? '.mcpb release' : 'GitHub import'}
                      </Tag>
                    </div>
                  </div>
                </div>
                <code className="settings-code-block">{detection.url}</code>
                <p className="muted small settings-zero-margin">
                  Opens the plain-text review dialog so you can inspect every skill, plugin, or
                  .mcpb archive before anything is saved.
                </p>
              </div>
            ) : null}

            {detection.kind === 'remote_mcp_url' ? (
              <div className="plugin-detect-card">
                <div className="plugin-detect-head">
                  <div className="settings-inline-row">
                    <BrandIcon name={detection.suggestedSlug} fallback="mcp" size={18} framed />
                    <div className="settings-item-title-row">
                      <strong>Remote MCP server detected</strong>
                      <Tag tone="accent">Works on phone &amp; all devices</Tag>
                    </div>
                  </div>
                </div>

                <div className="plugin-snippet-fields">
                  <Field label="Display name" htmlFor="installer-remote-name">
                    <Input
                      id="installer-remote-name"
                      value={remoteName}
                      disabled={busy}
                      onChange={(event) => setRemoteName(event.target.value)}
                    />
                  </Field>
                  <Field label="Slug" htmlFor="installer-remote-slug">
                    <Input
                      id="installer-remote-slug"
                      value={remoteSlug}
                      disabled={busy}
                      onChange={(event) => setRemoteSlug(event.target.value)}
                    />
                  </Field>
                </div>

                <div
                  className="plugin-hosting-grid"
                  role="radiogroup"
                  aria-label="Remote MCP authentication mode"
                >
                  <label
                    className={[
                      'plugin-hosting-option',
                      remoteMode === 'oauth' ? 'plugin-hosting-option-active' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    <input
                      type="radio"
                      className="sr-only"
                      name={remoteModeRadioName}
                      value="oauth"
                      checked={remoteMode === 'oauth'}
                      disabled={busy}
                      onChange={() => setRemoteMode('oauth')}
                    />
                    <span className="plugin-hosting-title">1-Click OAuth sign-in (DCR)</span>
                    <span className="plugin-hosting-desc">
                      Auto-discovers OAuth 2.1 endpoints so each member signs in with one click.
                    </span>
                  </label>

                  <label
                    className={[
                      'plugin-hosting-option',
                      remoteMode === 'direct' ? 'plugin-hosting-option-active' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                  >
                    <input
                      type="radio"
                      className="sr-only"
                      name={remoteModeRadioName}
                      value="direct"
                      checked={remoteMode === 'direct'}
                      disabled={busy}
                      onChange={() => setRemoteMode('direct')}
                    />
                    <span className="plugin-hosting-title">Save as Remote MCP server</span>
                    <span className="plugin-hosting-desc">
                      Connect directly with no OAuth or an optional API key / Authorization header.
                    </span>
                  </label>
                </div>

                {remoteMode === 'direct' ? (
                  <div className="plugin-snippet-fields">
                    <Field label="Optional header name" htmlFor="installer-remote-hdr-name">
                      <Input
                        id="installer-remote-hdr-name"
                        value={remoteHeaderName}
                        disabled={busy}
                        placeholder="Authorization"
                        onChange={(event) => setRemoteHeaderName(event.target.value)}
                      />
                    </Field>
                    <Field label="Optional header value" htmlFor="installer-remote-hdr-val">
                      <Input
                        id="installer-remote-hdr-val"
                        type="password"
                        autoComplete="off"
                        value={remoteHeaderValue}
                        disabled={busy}
                        placeholder="Bearer … (stored encrypted)"
                        onChange={(event) => setRemoteHeaderValue(event.target.value)}
                      />
                    </Field>
                  </div>
                ) : null}
              </div>
            ) : null}

            {detection.kind === 'json_snippet' && parsedSnippet ? (
              <div className="plugin-detect-card">
                <div className="plugin-detect-head">
                  <div className="settings-item-title-row">
                    <strong>
                      {parsedSnippet.entries.length === 1
                        ? '1 MCP server detected from JSON'
                        : `${parsedSnippet.entries.length} MCP servers detected from JSON`}
                    </strong>
                    <Tag tone="accent">Claude / Cursor / VS Code JSON</Tag>
                  </div>
                </div>

                {parsedSnippet.errors.length > 0 ? (
                  <Banner tone="danger">
                    <div className="settings-stack-sm">
                      <strong>Skipped invalid entries ({parsedSnippet.errors.length}):</strong>
                      {parsedSnippet.errors.map((errItem, idx) => (
                        <div key={`${errItem.name}-${idx}`}>
                          <code>{errItem.name}</code>: {errItem.message}
                        </div>
                      ))}
                    </div>
                  </Banner>
                ) : null}

                {parsedSnippet.entries.length === 0 ? (
                  <Banner tone="warn">
                    No valid MCP servers were found in that JSON snippet.
                  </Banner>
                ) : (
                  <div className="plugin-snippet-list">
                    {parsedSnippet.entries.map((entry) => {
                      const isSelected = snippetSelected[entry.name] !== false
                      const hostingMode =
                        snippetHosting[entry.name] ?? resolveSnippetDefaultHostingMode(entry)
                      const useDocker = Boolean(snippetDocker[entry.name])
                      const fields = entry.userConfig ?? []
                      const fieldValues = snippetFieldValues[entry.name] ?? {}
                      const argOverrides = snippetArgOverrides[entry.name] ?? {}
                      const redactedIndices = entry.redactedArgIndices ?? []
                      const hasUnresolvedRedacted = entryHasUnresolvedRedactedArgs(
                        entry,
                        argOverrides,
                      )
                      const radioName = `snippet-hosting-${entry.name}`

                      return (
                        <div key={entry.name} className="plugin-snippet-card">
                          <div className="plugin-snippet-card-head">
                            <label className="settings-inline-row">
                              <input
                                type="checkbox"
                                className="native-check"
                                checked={isSelected}
                                disabled={busy}
                                onChange={(event) =>
                                  setSnippetSelected((prev) => ({
                                    ...prev,
                                    [entry.name]: event.target.checked,
                                  }))
                                }
                              />
                              <BrandIcon name={entry.name} fallback="mcp" size={18} framed />
                              <strong>{entry.displayName ?? entry.name}</strong>
                              <code className="muted small">{entry.name}</code>
                            </label>
                            <div className="plugin-catalog-card-tags">
                              <Tag tone={entry.type === 'remote' ? 'accent' : 'neutral'}>
                                {entry.type === 'remote' ? 'Remote HTTPS' : 'Local stdio'}
                              </Tag>
                              {hasUnresolvedRedacted ? (
                                <Tag tone="warn">Redacted arg required</Tag>
                              ) : null}
                              {entry.placeholderKeys && entry.placeholderKeys.length > 0 ? (
                                <Tag tone="warn">
                                  {entry.placeholderKeys.length} key
                                  {entry.placeholderKeys.length === 1 ? '' : 's'} to fill
                                </Tag>
                              ) : null}
                            </div>
                          </div>

                          <code className="settings-code-block">
                            {entry.type === 'remote'
                              ? entry.url
                              : [entry.command, ...(entry.args ?? [])].join(' ')}
                          </code>

                          {redactedIndices.length > 0 ? (
                            <div className="settings-stack-sm">
                              <Banner tone="warn">
                                Secret-looking CLI arguments were redacted during preview. Enter a
                                replacement value below before installing (literal [REDACTED]
                                values cannot be saved).
                              </Banner>
                              <div className="plugin-snippet-fields">
                                {redactedIndices.map((argIdx) => {
                                  const meta = describeRedactedArgField(entry.args ?? [], argIdx)
                                  const inputId = `snippet-arg-${entry.name}-${argIdx}`
                                  return (
                                    <Field
                                      key={argIdx}
                                      label={meta.label}
                                      htmlFor={inputId}
                                      hint={meta.hint}
                                    >
                                      <Input
                                        id={inputId}
                                        type="password"
                                        autoComplete="off"
                                        disabled={busy}
                                        placeholder={meta.placeholder}
                                        value={argOverrides[argIdx] ?? ''}
                                        onChange={(event) => {
                                          const nextVal = event.target.value
                                          setSnippetArgOverrides((prev) => ({
                                            ...prev,
                                            [entry.name]: {
                                              ...(prev[entry.name] ?? {}),
                                              [argIdx]: nextVal,
                                            },
                                          }))
                                        }}
                                      />
                                    </Field>
                                  )
                                })}
                              </div>
                            </div>
                          ) : null}

                          {entry.type === 'local' ? (
                            <div className="settings-stack-sm">
                              <div
                                className="plugin-hosting-grid"
                                role="radiogroup"
                                aria-label={`Hosting mode for ${entry.name}`}
                              >
                                <label
                                  className={[
                                    'plugin-hosting-option',
                                    hostingMode === 'hub' ? 'plugin-hosting-option-active' : '',
                                  ]
                                    .filter(Boolean)
                                    .join(' ')}
                                >
                                  <input
                                    type="radio"
                                    className="sr-only"
                                    name={radioName}
                                    value="hub"
                                    checked={hostingMode === 'hub'}
                                    disabled={busy}
                                    onChange={() =>
                                      setSnippetHosting((prev) => ({
                                        ...prev,
                                        [entry.name]: 'hub',
                                      }))
                                    }
                                  />
                                  <span className="plugin-hosting-title">
                                    Self-host on Hub (works on phone &amp; all devices)
                                  </span>
                                  <span className="plugin-hosting-desc">
                                    Runs directly on the MoreHelm hub — zero laptop setup required.
                                  </span>
                                </label>

                                <label
                                  className={[
                                    'plugin-hosting-option',
                                    hostingMode === 'device' ? 'plugin-hosting-option-active' : '',
                                  ]
                                    .filter(Boolean)
                                    .join(' ')}
                                >
                                  <input
                                    type="radio"
                                    className="sr-only"
                                    name={radioName}
                                    value="device"
                                    checked={hostingMode === 'device'}
                                    disabled={busy}
                                    onChange={() =>
                                      setSnippetHosting((prev) => ({
                                        ...prev,
                                        [entry.name]: 'device',
                                      }))
                                    }
                                  />
                                  <span className="plugin-hosting-title">
                                    Run on paired computers
                                  </span>
                                  <span className="plugin-hosting-desc">
                                    Syncs to each member&apos;s desktop for local files or desktop apps.
                                  </span>
                                </label>
                              </div>

                              {hostingMode === 'hub' && !isStandardHubRuntime(entry.command) ? (
                                <Banner tone="warn">
                                  Only standard runtimes (npx, uvx, node, python3, deno, bun) can be
                                  self-hosted on the Hub. Choose Run on paired computers for custom
                                  executables.
                                </Banner>
                              ) : null}

                              {hostingMode === 'hub' ? (
                                <div className="plugin-docker-box">
                                  <Switch
                                    id={`snippet-docker-${entry.name}`}
                                    checked={dockerAvailable && useDocker}
                                    disabled={busy || !dockerAvailable}
                                    onCheckedChange={(checked) =>
                                      setSnippetDocker((prev) => ({
                                        ...prev,
                                        [entry.name]: checked,
                                      }))
                                    }
                                    label="Docker container isolation"
                                    description={
                                      dockerAvailable
                                        ? 'Run inside a hardened Docker container (--network=none, dropped capabilities, 512 MiB memory cap).'
                                        : 'Docker is not installed or running on this hub host. Hub-hosted plugins will run as isolated child processes.'
                                    }
                                  />
                                </div>
                              ) : null}
                            </div>
                          ) : null}

                          {fields.length > 0 ? (
                            <div className="settings-stack-sm">
                              <span className="muted small">
                                {entry.type === 'remote'
                                  ? 'HTTP headers & keys (stored encrypted; leave blank to let each member enter their own):'
                                  : 'Environment variables & keys (stored encrypted; leave blank to let each member enter their own):'}
                              </span>
                              <div className="plugin-snippet-fields">
                                {fields.map((field) => {
                                  const inputId = `snippet-${entry.name}-${field.key}`
                                  const isPlaceholder =
                                    entry.placeholderKeys?.includes(field.key) ?? false
                                  return (
                                    <Field
                                      key={field.key}
                                      label={
                                        isPlaceholder
                                          ? `${field.label} (needs value)`
                                          : field.label
                                      }
                                      htmlFor={inputId}
                                      hint={field.key}
                                    >
                                      <Input
                                        id={inputId}
                                        type={field.sensitive ? 'password' : 'text'}
                                        autoComplete="off"
                                        disabled={busy}
                                        placeholder={
                                          field.sensitive
                                            ? 'Enter secret (stored encrypted)'
                                            : 'Enter value'
                                        }
                                        value={fieldValues[field.key] ?? ''}
                                        onChange={(event) => {
                                          const nextVal = event.target.value
                                          setSnippetFieldValues((prev) => ({
                                            ...prev,
                                            [entry.name]: {
                                              ...(prev[entry.name] ?? {}),
                                              [field.key]: nextVal,
                                            },
                                          }))
                                        }}
                                      />
                                    </Field>
                                  )
                                })}
                              </div>
                            </div>
                          ) : null}

                          {entry.warnings.length > 0 ? (
                            <div className="settings-stack-sm">
                              {entry.warnings.map((warning, wIdx) => (
                                <span key={`${entry.name}-w-${wIdx}`} className="muted small">
                                  Note ({warning.code}): {warning.message}
                                </span>
                              ))}
                            </div>
                          ) : null}
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            ) : null}
          </TabsContent>

          <TabsContent value="bundle" className="plugin-installer-section">
            <div
              className="plugin-hosting-grid"
              role="radiogroup"
              aria-label="Bundle hosting mode"
            >
              <label
                className={[
                  'plugin-hosting-option',
                  bundleHostingMode === 'hub' ? 'plugin-hosting-option-active' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                <input
                  type="radio"
                  className="sr-only"
                  name={bundleHostingRadioName}
                  value="hub"
                  checked={bundleHostingMode === 'hub'}
                  disabled={busy}
                  onChange={() => setBundleHostingMode('hub')}
                />
                <span className="plugin-hosting-title">
                  Self-host on Hub (works on phone &amp; all devices)
                </span>
                <span className="plugin-hosting-desc">
                  Extracts and runs the bundle directly on the MoreHelm hub.
                </span>
              </label>

              <label
                className={[
                  'plugin-hosting-option',
                  bundleHostingMode === 'device' ? 'plugin-hosting-option-active' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                <input
                  type="radio"
                  className="sr-only"
                  name={bundleHostingRadioName}
                  value="device"
                  checked={bundleHostingMode === 'device'}
                  disabled={busy}
                  onChange={() => setBundleHostingMode('device')}
                />
                <span className="plugin-hosting-title">Run on paired computers</span>
                <span className="plugin-hosting-desc">
                  Delivers the .mcpb bundle to permitted desktop devices.
                </span>
              </label>
            </div>

            {bundleHostingMode === 'hub' ? (
              <div className="plugin-docker-box">
                <Switch
                  id="bundle-docker-isolation"
                  checked={dockerAvailable && bundleUseDocker}
                  disabled={busy || !dockerAvailable}
                  onCheckedChange={setBundleUseDocker}
                  label="Docker container isolation"
                  description={
                    dockerAvailable
                      ? 'Run the bundle inside an isolated Docker container (--network=none, dropped capabilities).'
                      : 'Docker is not installed or running on this hub host. Hub-hosted bundles will run as isolated child processes.'
                  }
                />
              </div>
            ) : null}

            <McpbDropzone
              busy={bundlePreviewBusy}
              disabled={busy}
              maxBytes={DEFAULT_MCPB_MAX_BYTES}
              onFileSelected={(file) => setBundleFile(file)}
            />

            {bundleFile ? (
              <div className="plugin-detect-card">
                <div className="plugin-detect-head">
                  <div className="settings-item-title-row">
                    <strong>{bundleFile.name}</strong>
                    <Tag tone="accent">
                      {formatByteSize(bundleStats?.sizeBytes ?? bundleFile.size)}
                    </Tag>
                    {bundleStats ? (
                      <Tag tone="neutral">
                        {bundleStats.entryCount} file
                        {bundleStats.entryCount === 1 ? '' : 's'}
                      </Tag>
                    ) : null}
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => setBundleFile(null)}
                  >
                    Clear file
                  </Button>
                </div>

                {bundlePreviewBusy ? (
                  <p className="muted small settings-zero-margin" role="status">
                    Inspecting bundle…
                  </p>
                ) : null}

                {bundleEntries.length > 0 ? (
                  <div className="settings-stack-sm">
                    {bundleEntries.map((item) => (
                      <div key={item.key} className="mcp-preview-entry small">
                        <div className="settings-item-title-row">
                          <label className="settings-inline-row">
                            <input
                              type="checkbox"
                              className="native-check"
                              checked={item.selected}
                              disabled={busy}
                              onChange={(event) => {
                                const checked = event.target.checked
                                setBundleEntries((prev) =>
                                  prev.map((row) =>
                                    row.key === item.key ? { ...row, selected: checked } : row,
                                  ),
                                )
                              }}
                            />
                            <BrandIcon name={item.slug} fallback="mcp" size={16} />
                            <strong>{item.displayName ?? item.slug}</strong>
                          </label>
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
                      </div>
                    ))}
                  </div>
                ) : null}

                {selectedBundleHasRedactedArgs ? (
                  <Banner tone="warn">
                    One or more selected entries contain redacted [REDACTED] CLI arguments and
                    cannot be installed from a file directly. Paste the JSON in the Paste URL or
                    JSON tab to enter replacement values safely.
                  </Banner>
                ) : null}

                {bundleErrors.length > 0 ? (
                  <Banner tone="danger">
                    <div className="settings-stack-sm">
                      <strong>Issues ({bundleErrors.length}):</strong>
                      {bundleErrors.map((errItem, idx) => (
                        <div key={`${errItem.name}-${idx}`}>
                          <code>{errItem.name}</code>: {errItem.message}
                        </div>
                      ))}
                    </div>
                  </Banner>
                ) : null}
              </div>
            ) : null}
          </TabsContent>
        </Tabs>
      </div>
    </Dialog>
  )
}
