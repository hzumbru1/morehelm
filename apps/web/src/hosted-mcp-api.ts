/**
 * Typed HTTP helpers and pure UI classifiers for Hub-hosted MCP servers,
 * the expanded 1-click starter catalog, and the unified paste/drop installer.
 *
 * Kept free of runtime relative imports so both Vite and Node 26 `node --test`
 * can import the pure helpers directly.
 */
import type {
  HostedMcpStatusResponse,
  HostedMcpTestResponse,
  McpDeviceScope,
  McpHostingMode,
  McpSandboxMode,
  McpServer,
  McpServerType,
  McpUserConfigField,
  OAuthConnectorProvider,
  StarterCatalogCategory,
  StarterCatalogItem,
} from '@morehelm/shared'

/* ----------------------------------------------------- HTTP & CSRF layer -- */

const CSRF_HEADER = 'x-csrf-token'
const CSRF_ERROR = 'csrf token missing or invalid'

let cachedCsrfToken: string | null = null
let csrfTokenRequest: Promise<string> | null = null

/** Error thrown for non-2xx hosted-MCP API responses (status 0 for network failures). */
export class HostedMcpApiError extends Error {
  readonly status: number
  readonly data?: unknown

  constructor(status: number, message: string, data?: unknown) {
    super(message)
    this.name = 'HostedMcpApiError'
    this.status = status
    this.data = data
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readCsrfCookie(): string {
  if (typeof document === 'undefined' || typeof document.cookie !== 'string') return ''
  const match = /(?:^|;\s*)morehelm_csrf=([^;]+)/.exec(document.cookie)
  return match?.[1] ? decodeURIComponent(match[1]) : ''
}

async function ensureHostedCsrfToken(): Promise<string> {
  if (cachedCsrfToken) return cachedCsrfToken
  if (!csrfTokenRequest) {
    csrfTokenRequest = (async () => {
      try {
        const response = await fetch('/api/auth/csrf', { credentials: 'same-origin' })
        if (!response.ok) {
          throw new HostedMcpApiError(
            response.status,
            `csrf token request failed (${response.status})`,
          )
        }
        const data: unknown = await response.json().catch(() => null)
        const token = isRecord(data) && typeof data.csrfToken === 'string' ? data.csrfToken : ''
        if (!token) throw new HostedMcpApiError(0, 'hub did not return a csrf token')
        cachedCsrfToken = token
        return token
      } finally {
        csrfTokenRequest = null
      }
    })()
  }
  return csrfTokenRequest
}

function isUnsafeMethod(method: string | undefined): boolean {
  const normalized = (method ?? 'GET').toUpperCase()
  return normalized !== 'GET' && normalized !== 'HEAD' && normalized !== 'OPTIONS'
}

async function isCsrfRejection(response: Response): Promise<boolean> {
  try {
    const data: unknown = JSON.parse(await response.text())
    if (isRecord(data) && data.error === CSRF_ERROR) {
      cachedCsrfToken = null
      return true
    }
  } catch {
    /* non-JSON response is not a CSRF rejection */
  }
  return false
}

async function hostedRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  if (!headers.has('accept')) {
    headers.set('accept', 'application/json')
  }
  if (init.body !== undefined && init.body !== null && !headers.has('content-type')) {
    headers.set('content-type', 'application/json')
  }

  if (isUnsafeMethod(init.method)) {
    try {
      headers.set(CSRF_HEADER, await ensureHostedCsrfToken())
    } catch {
      const cookieToken = readCsrfCookie()
      if (cookieToken) headers.set(CSRF_HEADER, cookieToken)
    }
  }

  let response: Response
  try {
    response = await fetch(path, { credentials: 'same-origin', ...init, headers })
    if (
      response.status === 403 &&
      isUnsafeMethod(init.method) &&
      (await isCsrfRejection(response.clone())) &&
      (init.body === undefined || init.body === null || typeof init.body === 'string')
    ) {
      try {
        headers.set(CSRF_HEADER, await ensureHostedCsrfToken())
        response = await fetch(path, { credentials: 'same-origin', ...init, headers })
      } catch {
        /* keep original 403 response */
      }
    }
  } catch {
    throw new HostedMcpApiError(0, 'network error — is the server running on :8787?')
  }

  if (response.status === 204) return undefined as T

  const text = await response.text()
  let data: unknown
  if (text.length > 0) {
    try {
      data = JSON.parse(text)
    } catch {
      data = text
    }
  }

  if (!response.ok) {
    const fallback = `request failed (${response.status})`
    const message =
      isRecord(data) && typeof data.error === 'string' && data.error.trim()
        ? data.error.trim()
        : isRecord(data) && typeof data.message === 'string' && data.message.trim()
          ? data.message.trim()
          : typeof data === 'string' && data.trim()
            ? data.trim()
            : fallback
    throw new HostedMcpApiError(response.status, message, data)
  }

  return data as T
}

export interface SaveHostedMcpServerInput {
  type?: McpServerType
  command?: string[] | null
  url?: string | null
  environment?: Record<string, string> | null
  headers?: Record<string, string> | null
  enabled?: boolean
  displayName?: string | null
  description?: string | null
  userConfig?: McpUserConfigField[] | null
  deviceScope?: McpDeviceScope
  allowedDeviceIds?: string[]
  hostingMode?: McpHostingMode
  sandboxMode?: McpSandboxMode
}

export interface OAuthConnectorSummary {
  id: string
  slug: string
  name: string
  mcpUrl: string | null
  enabled: boolean
  connection: {
    connected: boolean
  }
}

/** `GET /api/mcp/hosted/status` — Docker availability and live hub-hosted MCP server states. */
export function getHostedMcpStatus(): Promise<HostedMcpStatusResponse> {
  return hostedRequest<HostedMcpStatusResponse>('/api/mcp/hosted/status')
}

/** `POST /api/mcp/servers/:name/test-hosted` — spawn/test a hub-hosted MCP server and list tools. */
export function testHostedMcpServer(name: string): Promise<HostedMcpTestResponse> {
  return hostedRequest<HostedMcpTestResponse>(
    `/api/mcp/servers/${encodeURIComponent(name)}/test-hosted`,
    {
      method: 'POST',
      body: '{}',
    },
  )
}

/** `PUT /api/mcp/servers/:name` — create or update an MCP server, including `hostingMode` and `sandboxMode`. */
export function saveHostedMcpServer(
  name: string,
  input: SaveHostedMcpServerInput,
): Promise<McpServer> {
  return hostedRequest<McpServer>(`/api/mcp/servers/${encodeURIComponent(name)}`, {
    method: 'PUT',
    body: JSON.stringify(input),
  })
}

/** `POST /api/oauth-connectors/register-mcp` — 1-click OAuth 2.1 DCR discovery & registration. */
export function registerRemoteOAuthMcp(input: {
  mcpUrl: string
  name?: string
  slug?: string
  provider?: OAuthConnectorProvider
}): Promise<unknown> {
  return hostedRequest<unknown>('/api/oauth-connectors/register-mcp', {
    method: 'POST',
    body: JSON.stringify({
      mcpUrl: input.mcpUrl,
      ...(input.name ? { name: input.name } : {}),
      ...(input.slug ? { slug: input.slug } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
    }),
  })
}

/** `POST /api/oauth-connectors/apps/:appId/connect` — start OAuth authorization flow. */
export function startOAuthConnectorConnect(appId: string): Promise<{ authorizeUrl: string }> {
  return hostedRequest<{ authorizeUrl: string }>(
    `/api/oauth-connectors/apps/${encodeURIComponent(appId)}/connect`,
    {
      method: 'POST',
      body: '{}',
    },
  )
}

/** `GET /api/oauth-connectors` — list registered OAuth connector apps and caller connection state. */
export async function listOAuthConnectorApps(): Promise<OAuthConnectorSummary[]> {
  const data = await hostedRequest<{ apps?: OAuthConnectorSummary[] }>('/api/oauth-connectors')
  return Array.isArray(data?.apps) ? data.apps : []
}

/* ------------------------------------------- Pure paste/catalog helpers --- */

export type PluginPasteDetection =
  | { kind: 'empty' }
  | {
      kind: 'github_link'
      url: string
      isMcpbRelease: boolean
      label: string
    }
  | {
      kind: 'remote_mcp_url'
      url: string
      suggestedSlug: string
      suggestedName: string
    }
  | {
      kind: 'json_snippet'
      rawJson: string
      hasMcpServersWrapper: boolean
    }
  | {
      kind: 'invalid'
      reason: string
    }

const GITHUB_HOSTS: ReadonlySet<string> = new Set([
  'github.com',
  'www.github.com',
  'raw.githubusercontent.com',
  'gist.github.com',
])

const STANDARD_HUB_RUNTIMES: ReadonlySet<string> = new Set([
  'npx',
  'uvx',
  'node',
  'python3',
  'python',
  'deno',
  'bun',
])

function trimCharEdges(text: string, char: string): string {
  let start = 0
  let end = text.length
  while (start < end && text[start] === char) start += 1
  while (end > start && text[end - 1] === char) end -= 1
  return text.slice(start, end)
}

function sanitizeSlugLinear(raw: string): string {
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
  return trimCharEdges(out, '-') || 'remote-mcp'
}

function stripOptionalCodeFence(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('```')) return trimmed
  const firstNewline = trimmed.indexOf('\n')
  if (firstNewline === -1) return trimmed
  const lastFence = trimmed.lastIndexOf('```')
  if (lastFence <= firstNewline) return trimmed
  return trimmed.slice(firstNewline + 1, lastFence).trim()
}

function suggestRemoteMcpIdentity(parsed: URL): { suggestedSlug: string; suggestedName: string } {
  const hostParts = parsed.hostname.toLowerCase().split('.').filter(Boolean)
  let primary = hostParts[0] ?? 'remote'
  if ((primary === 'mcp' || primary === 'api' || primary === 'www' || primary === 'docs') && hostParts.length >= 2) {
    const second = hostParts[1]!
    if (second === 'mcp' && hostParts.length >= 3) {
      primary = hostParts[2]!
    } else {
      primary = second
    }
  }
  const slugBase =
    hostParts[0] === 'docs' && primary !== 'docs' ? `${primary}-docs` : primary
  const suggestedSlug = sanitizeSlugLinear(slugBase)
  const suggestedName = suggestedSlug
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
  return { suggestedSlug, suggestedName: suggestedName || 'Remote MCP' }
}

/**
 * Auto-classify pasted text in the Unified Plugin Installer:
 * - GitHub repository / plugin / `.mcpb` release links
 * - Remote MCP `https://` URLs
 * - Claude Desktop / Cursor / VS Code JSON snippets (with or without markdown fences)
 */
export function detectPluginPasteInput(raw: string): PluginPasteDetection {
  const trimmed = raw.trim()
  if (!trimmed) return { kind: 'empty' }

  const unfenced = stripOptionalCodeFence(trimmed)

  // 1. JSON snippet (full object, fenced JSON, or `"name": { ... }` property fragment).
  if (unfenced.startsWith('{') || unfenced.startsWith('"')) {
    const candidates = unfenced.startsWith('{') ? [unfenced] : [`{${unfenced}}`]
    for (const candidate of candidates) {
      try {
        const parsed: unknown = JSON.parse(candidate)
        if (isRecord(parsed)) {
          return {
            kind: 'json_snippet',
            rawJson: candidate,
            hasMcpServersWrapper:
              isRecord(parsed.mcpServers) || isRecord(parsed.servers),
          }
        }
      } catch {
        /* try next or report JSON error below */
      }
    }
    if (unfenced.startsWith('{')) {
      return {
        kind: 'invalid',
        reason:
          'That looks like JSON, but it has a syntax error. Check for missing braces, quotes, or trailing commas.',
      }
    }
  }

  if (unfenced.startsWith('[')) {
    return {
      kind: 'invalid',
      reason:
        'Expected a JSON object such as { "mcpServers": { ... } } or a single server object, not a JSON array.',
    }
  }

  // 2. Single-line URL (accept bare `github.com/...` by normalizing to `https://`).
  const hasWhitespace = /\s/.test(unfenced)
  if (!hasWhitespace) {
    const urlCandidate =
      unfenced.toLowerCase().startsWith('github.com/') ||
      unfenced.toLowerCase().startsWith('www.github.com/')
        ? `https://${unfenced}`
        : unfenced

    if (urlCandidate.includes('://')) {
      let parsed: URL
      try {
        parsed = new URL(urlCandidate)
      } catch {
        return {
          kind: 'invalid',
          reason: 'Enter a valid https:// URL, GitHub link, or mcpServers JSON snippet.',
        }
      }

      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return {
          kind: 'invalid',
          reason: 'Only https:// URLs and GitHub links are supported.',
        }
      }
      if (parsed.username || parsed.password) {
        return {
          kind: 'invalid',
          reason: 'Remove embedded credentials from the URL before adding it.',
        }
      }

      const host = parsed.hostname.toLowerCase()
      const lowerPath = parsed.pathname.toLowerCase()
      const isMcpbRelease = lowerPath.endsWith('.mcpb')
      const isGithubHost = GITHUB_HOSTS.has(host)

      if (isGithubHost || isMcpbRelease) {
        if (parsed.protocol !== 'https:') {
          return {
            kind: 'invalid',
            reason: 'GitHub and .mcpb bundle links must use https://.',
          }
        }
        return {
          kind: 'github_link',
          url: parsed.toString(),
          isMcpbRelease,
          label: isMcpbRelease
            ? 'GitHub .mcpb release bundle'
            : 'GitHub repository or plugin link',
        }
      }

      if (parsed.protocol !== 'https:') {
        return {
          kind: 'invalid',
          reason:
            'Remote MCP URLs must use https://. For local http:// MCP endpoints, paste a JSON snippet or use manual setup.',
        }
      }

      const { suggestedSlug, suggestedName } = suggestRemoteMcpIdentity(parsed)
      return {
        kind: 'remote_mcp_url',
        url: parsed.toString(),
        suggestedSlug,
        suggestedName,
      }
    }
  }

  return {
    kind: 'invalid',
    reason:
      'Paste a GitHub repo or .mcpb link, an https:// Remote MCP URL, or a Claude Desktop / Cursor / VS Code JSON snippet.',
  }
}

export type CatalogFilterTab = 'all' | StarterCatalogCategory

export const CATALOG_FILTER_TABS: readonly {
  id: CatalogFilterTab
  label: string
}[] = [
  { id: 'all', label: 'All' },
  { id: 'cloud_oauth', label: '1-Click Cloud (OAuth)' },
  { id: 'hub_hosted', label: 'Self-Hosted on Hub' },
  { id: 'local_device', label: 'Local Device' },
]

/** Resolve the effective gallery category for any starter catalog item. */
export function resolveCatalogItemCategory(
  item: Pick<StarterCatalogItem, 'category' | 'defaultHostingMode' | 'supportsOAuthDcr' | 'mcp'>,
): StarterCatalogCategory {
  if (item.category) return item.category
  if (item.supportsOAuthDcr) return 'cloud_oauth'
  if (item.defaultHostingMode === 'hub' || item.mcp.type === 'remote') return 'hub_hosted'
  return 'local_device'
}

/** Filter starter catalog items by category pill and optional search query. */
export function filterStarterCatalog<
  T extends Pick<
    StarterCatalogItem,
    'id' | 'name' | 'description' | 'category' | 'defaultHostingMode' | 'supportsOAuthDcr' | 'mcp'
  >,
>(items: readonly T[], filter: CatalogFilterTab, query = ''): T[] {
  const needle = query.trim().toLowerCase()
  return items.filter((item) => {
    if (filter !== 'all' && resolveCatalogItemCategory(item) !== filter) {
      return false
    }
    if (!needle) return true
    return (
      item.name.toLowerCase().includes(needle) ||
      item.description.toLowerCase().includes(needle) ||
      item.id.toLowerCase().includes(needle) ||
      item.mcp.slug.toLowerCase().includes(needle)
    )
  })
}

/**
 * Default hosting/sandbox payload when adding a starter catalog item via
 * `PUT /api/mcp/servers/:name`. Remote servers omit `hostingMode` (hub-only
 * `hostingMode: 'hub'` applies strictly to local stdio MCP servers).
 */
export function resolveCatalogHostingDefaults(
  item: Pick<StarterCatalogItem, 'category' | 'defaultHostingMode' | 'mcp'>,
): { hostingMode?: McpHostingMode; sandboxMode?: McpSandboxMode } {
  if (item.mcp.type !== 'local') {
    return {}
  }
  const shouldHostOnHub =
    item.defaultHostingMode === 'hub' ||
    (item.defaultHostingMode === undefined && item.category === 'hub_hosted')
  return {
    hostingMode: shouldHostOnHub ? 'hub' : 'device',
    sandboxMode: 'process',
  }
}

/** Default hosting mode for a parsed JSON snippet server entry (defaults stdio to Hub). */
export function resolveSnippetDefaultHostingMode(entry: {
  type: 'local' | 'remote'
  defaultHostingMode?: McpHostingMode
}): McpHostingMode {
  if (entry.type !== 'local') return 'device'
  return entry.defaultHostingMode ?? 'hub'
}

/** True when a command executable is one of the standard hub-allowlisted runtimes. */
export function isStandardHubRuntime(command: string | undefined): boolean {
  if (!command) return false
  const normalized = command.replace(/\\/g, '/').trim()
  const parts = normalized.split('/')
  const base = (parts[parts.length - 1] ?? normalized).toLowerCase()
  const stripped = base.endsWith('.exe') ? base.slice(0, -4) : base
  return STANDARD_HUB_RUNTIMES.has(stripped)
}
