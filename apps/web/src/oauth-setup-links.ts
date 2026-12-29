/**
 * Pure helpers for:
 * 1. Cross-shell subscription CLI setup commands (PowerShell 5.1 / PS 7 / CMD / zsh / bash).
 * 2. Official Remote MCP servers supporting OAuth 2.1 Dynamic Client Registration (RFC 9728/8414/7591).
 * 3. Pre-filled OAuth app creation URLs (Slack App Manifest, GitHub OAuth App, Google/Microsoft consoles).
 *
 * Kept free of runtime `@morehelm/shared` and DOM dependencies so both Vite and Node 26
 * `node --test` import and verify it directly.
 */

export interface OneClickMcpPreset {
  id: 'notion' | 'linear' | 'atlassian' | 'figma' | 'sentry' | 'stripe'
  name: string
  slug: string
  provider: 'notion' | 'linear' | 'generic'
  icon: 'notion' | 'linear' | 'atlassian' | 'figma' | 'sentry' | 'stripe'
  mcpUrl: string
  summary: string
}

export const ONE_CLICK_MCP_PRESETS: readonly OneClickMcpPreset[] = [
  {
    id: 'notion',
    name: 'Notion',
    slug: 'notion-mcp',
    provider: 'notion',
    icon: 'notion',
    mcpUrl: 'https://mcp.notion.com/mcp',
    summary: 'Pages, databases, search',
  },
  {
    id: 'linear',
    name: 'Linear',
    slug: 'linear-mcp',
    provider: 'linear',
    icon: 'linear',
    mcpUrl: 'https://mcp.linear.app/mcp',
    summary: 'Issues, projects, cycles',
  },
  {
    id: 'atlassian',
    name: 'Atlassian',
    slug: 'atlassian-mcp',
    provider: 'generic',
    icon: 'atlassian',
    mcpUrl: 'https://mcp.atlassian.com/v1/sse',
    summary: 'Jira & Confluence',
  },
  {
    id: 'figma',
    name: 'Figma',
    slug: 'figma-mcp',
    provider: 'generic',
    icon: 'figma',
    mcpUrl: 'https://mcp.figma.com/mcp',
    summary: 'Designs, frames, tokens',
  },
  {
    id: 'sentry',
    name: 'Sentry',
    slug: 'sentry-mcp',
    provider: 'generic',
    icon: 'sentry',
    mcpUrl: 'https://mcp.sentry.dev/mcp',
    summary: 'Errors, traces, releases',
  },
  {
    id: 'stripe',
    name: 'Stripe',
    slug: 'stripe-mcp',
    provider: 'generic',
    icon: 'stripe',
    mcpUrl: 'https://mcp.stripe.com',
    summary: 'Payments, invoices, docs',
  },
] as const

const ONE_CLICK_DCR_NATIVE_PROVIDERS = new Set(['notion', 'linear'])

/** True when a manual OAuth provider also offers 1-click MCP OAuth 2.1 DCR above. */
export function hasOneClickDcrAlternative(provider: string): boolean {
  return ONE_CLICK_DCR_NATIVE_PROVIDERS.has(provider.trim().toLowerCase())
}

/**
 * Build a paste-safe CLI command block for personal AI subscriptions.
 *
 * Uses a newline separator (never `&&`) so pasting works identically in
 * Windows PowerShell 5.1, PowerShell 7, CMD, macOS zsh, and Linux bash.
 */
export function buildSubscriptionSetupCommand(opts: {
  status: 'needs_signin' | 'not_set_up'
  installHint: string
  signInCommand: string
}): string {
  const signIn = opts.signInCommand.trim()
  if (opts.status === 'needs_signin') return signIn
  const install = opts.installHint.trim()
  if (!install) return signIn
  if (!signIn) return install
  return `${install}\n${signIn}`
}

/** Escape a single-line YAML double-quoted string safely (dropping any injected lines & control chars). */
function yamlQuote(raw: string): string {
  const firstLine = (raw.split(/[\r\n]/, 1)[0] ?? '').replace(/[\u0000-\u001f\u007f]+/g, '').trim()
  return `"${firstLine.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

const SLACK_MANIFEST_USER_SCOPES = [
  'channels:read',
  'channels:history',
  'groups:read',
  'groups:history',
  'search:read',
  'chat:write',
] as const

/** Build a clean Slack App Manifest YAML pre-populated with MoreHelm's callback URL and scopes. */
export function buildSlackManifestYaml(callbackUrl: string, appName = 'MoreHelm'): string {
  const safeName = yamlQuote(appName || 'MoreHelm')
  const safeCallback = yamlQuote(callbackUrl)
  const scopeLines = SLACK_MANIFEST_USER_SCOPES.map((scope) => `      - ${scope}`).join('\n')
  return [
    'display_information:',
    `  name: ${safeName}`,
    'oauth_config:',
    '  redirect_urls:',
    `    - ${safeCallback}`,
    '  scopes:',
    '    user:',
    scopeLines,
    'settings:',
    '  org_deploy_enabled: false',
    '  socket_mode_enabled: false',
    '  token_rotation_enabled: false',
  ].join('\n')
}

/** Build Slack's official 1-click "Create App from Manifest" deep link. */
export function buildSlackManifestUrl(callbackUrl: string, appName = 'MoreHelm'): string {
  const yaml = buildSlackManifestYaml(callbackUrl, appName)
  const params = new URLSearchParams({
    new_app: '1',
    manifest_yaml: yaml,
  })
  return `https://api.slack.com/apps?${params.toString()}`
}

/** Build GitHub's pre-filled "Register a new OAuth application" deep link. */
export function buildGitHubOAuthSetupUrl(callbackUrl: string, appName = 'MoreHelm'): string {
  let homepageUrl = 'https://morehelm.example.com'
  try {
    const parsed = new URL(callbackUrl)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      homepageUrl = parsed.origin
    }
  } catch {
    /* keep safe fallback origin */
  }
  const params = new URLSearchParams({
    'oauth_application[name]': appName.trim() || 'MoreHelm',
    'oauth_application[url]': homepageUrl,
    'oauth_application[callback_url]': callbackUrl.trim(),
  })
  return `https://github.com/settings/applications/new?${params.toString()}`
}

export interface OAuthSetupLink {
  url: string
  label: string
  prefilled: boolean
  oneClickAvailable?: boolean
}

/** Resolve a provider's pre-filled OAuth setup link or official developer console deep link. */
export function buildOAuthSetupLink(
  provider: string,
  callbackUrl: string,
): OAuthSetupLink | null {
  const normalized = provider.trim().toLowerCase()
  const trimmedCb = callbackUrl.trim()
  if (normalized === 'slack') {
    if (!trimmedCb) return null
    return {
      url: buildSlackManifestUrl(trimmedCb),
      label: 'Open setup (pre-filled)',
      prefilled: true,
    }
  }
  if (normalized === 'github') {
    if (!trimmedCb) return null
    return {
      url: buildGitHubOAuthSetupUrl(trimmedCb),
      label: 'Open setup (pre-filled)',
      prefilled: true,
    }
  }
  if (normalized === 'google') {
    return {
      url: 'https://console.cloud.google.com/apis/credentials',
      label: 'Open Google Cloud Console',
      prefilled: false,
    }
  }
  if (normalized === 'microsoft') {
    return {
      url: 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade',
      label: 'Open Microsoft Entra',
      prefilled: false,
    }
  }
  if (normalized === 'notion') {
    return {
      url: 'https://www.notion.so/profile/integrations',
      label: 'Open Notion Integrations',
      prefilled: false,
      oneClickAvailable: true,
    }
  }
  if (normalized === 'linear') {
    return {
      url: 'https://linear.app/settings/api/applications',
      label: 'Open Linear API Settings',
      prefilled: false,
      oneClickAvailable: true,
    }
  }
  return null
}

/** Strictly validate a custom Remote MCP URL (`https://` only, no embedded credentials). */
export function validateCustomMcpUrl(
  raw: string,
): { ok: true; url: string; suggestedName: string } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: false, error: 'Enter an https:// Remote MCP URL.' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: 'Enter a valid https:// URL (for example, https://mcp.example.com/mcp).' }
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Remote MCP servers must use https://.' }
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Remove credentials from the MCP URL.' }
  }
  if (!parsed.hostname) {
    return { ok: false, error: 'Enter a Remote MCP URL with a valid hostname.' }
  }

  const hostParts = parsed.hostname.toLowerCase().split('.').filter(Boolean)
  const labelPart =
    hostParts[0] === 'mcp' || hostParts[0] === 'api' || hostParts[0] === 'www'
      ? (hostParts[1] ?? hostParts[0] ?? 'Remote MCP')
      : (hostParts[0] ?? 'Remote MCP')
  const suggestedName = labelPart
    ? `${labelPart.charAt(0).toUpperCase()}${labelPart.slice(1)} MCP`
    : 'Remote MCP'

  return { ok: true, url: parsed.toString(), suggestedName }
}

/** Normalize an MCP URL for case-insensitive matching against already-registered connectors. */
export function normalizeMcpUrlKey(url: string | null | undefined): string {
  if (!url) return ''
  const trimmed = url.trim()
  let end = trimmed.length
  while (end > 0 && trimmed[end - 1] === '/') end -= 1
  return trimmed.slice(0, end).toLowerCase()
}

function isSafeHttpsUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || !raw.trim()) return false
  try {
    const parsed = new URL(raw.trim())
    return parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/**
 * Extract the registered connector id (and any validated https:// authorizeUrl) from
 * `POST /api/oauth-connectors/register-mcp` responses cleanly.
 */
export function extractRegisteredConnectorResult(data: unknown): {
  appId: string | null
  authorizeUrl: string | null
} {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { appId: null, authorizeUrl: null }
  }
  const rec = data as Record<string, unknown>
  const appObj =
    rec.app && typeof rec.app === 'object' && !Array.isArray(rec.app)
      ? (rec.app as Record<string, unknown>)
      : null
  const connectorObj =
    rec.connector && typeof rec.connector === 'object' && !Array.isArray(rec.connector)
      ? (rec.connector as Record<string, unknown>)
      : null

  const rawId = appObj?.id ?? connectorObj?.id ?? rec.id
  const appId = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : null
  const authorizeUrl = isSafeHttpsUrl(rec.authorizeUrl) ? rec.authorizeUrl.trim() : null
  return { appId, authorizeUrl }
}
