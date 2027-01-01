/**
 * Pure searchable catalog and shortcut matcher for Settings instant search (`/` / `⌘F`).
 *
 * Kept free of runtime `@morehelm/shared` or DOM imports so `node --test`
 * can verify ranking, role visibility gates, and keyboard handling directly.
 */

export type SettingsSearchTab =
  | 'account'
  | 'remote'
  | 'members'
  | 'providers'
  | 'tools'
  | 'workspace'
  | 'instance'
  | 'desktop'

export type SettingsTabGroupId = 'personal' | 'admin'

export interface SettingsTabDefinition {
  id: SettingsSearchTab
  label: string
  title: string
  group: SettingsTabGroupId
  requiresManageMembers?: boolean
  requiresInstanceAdmin?: boolean
  requiresDesktop?: boolean
}

export interface SettingsTabGroup {
  id: SettingsTabGroupId
  label: string
  tabs: readonly SettingsTabDefinition[]
}

export const SETTINGS_TAB_GROUPS: readonly SettingsTabGroup[] = [
  {
    id: 'personal',
    label: 'Personal',
    tabs: [
      {
        id: 'account',
        label: 'Account',
        title: 'Appearance, default model, password, 2FA, sessions, custom instructions and memory',
        group: 'personal',
      },
      {
        id: 'providers',
        label: 'Providers & models',
        title: 'Models on each computer, local model servers and stored provider API keys',
        group: 'personal',
        requiresManageMembers: true,
      },
      {
        id: 'tools',
        label: 'Apps & tools',
        title: 'Apps, MCP servers, skills and plugins your agents can use',
        group: 'personal',
      },
      {
        id: 'desktop',
        label: 'Desktop',
        title: 'MoreHelm Desktop launch behavior, global keyboard shortcuts, and signed updates',
        group: 'personal',
        requiresDesktop: true,
      },
    ],
  },
  {
    id: 'admin',
    label: 'Admin & Server',
    tabs: [
      {
        id: 'remote',
        label: 'Remote access',
        title: 'Zero-client HTTPS remote access via Tailscale Funnel or Cloudflare Tunnel (instance admin only)',
        group: 'admin',
        requiresInstanceAdmin: true,
      },
      {
        id: 'members',
        label: 'People',
        title: 'Workspace members, roles and invitations',
        group: 'admin',
        requiresManageMembers: true,
      },
      {
        id: 'workspace',
        label: 'Workspace',
        title: "This workspace's token quota, governance, SSO defaults, SCIM and audit log",
        group: 'admin',
        requiresManageMembers: true,
      },
      {
        id: 'instance',
        label: 'Instance',
        title: 'SSO, audit retention, backups and provisioning for this server (instance admin only)',
        group: 'admin',
        requiresInstanceAdmin: true,
      },
    ],
  },
]

export function getVisibleSettingsTabGroups(
  visibility: SettingsSearchVisibility,
): SettingsTabGroup[] {
  const groups: SettingsTabGroup[] = []
  for (const group of SETTINGS_TAB_GROUPS) {
    const visibleTabs = group.tabs.filter((tab) => {
      if (tab.requiresManageMembers && !visibility.canManageMembers) return false
      if (tab.requiresInstanceAdmin && !visibility.canSeeInstance) return false
      if (tab.requiresDesktop && !visibility.isDesktop) return false
      return true
    })
    if (visibleTabs.length > 0) {
      groups.push({ id: group.id, label: group.label, tabs: visibleTabs })
    }
  }
  return groups
}

export type AccountSubTab = 'preferences' | 'security' | 'browser'
export type ToolsSubTab = 'apps' | 'mcp' | 'skills' | 'plugins'
export type WorkspaceSubTab = 'quota' | 'governance' | 'sso' | 'scim' | 'audit'

export interface SettingsSearchEntry {
  id: string
  title: string
  subtitle: string
  tab: SettingsSearchTab
  tabLabel: string
  subTab?: AccountSubTab | ToolsSubTab | WorkspaceSubTab
  subTabLabel?: string
  /** DOM element id to scroll into view and pulse briefly. */
  targetId: string
  /** Optional FoldedSection id to auto-open on jump. */
  foldedSectionId?: string
  keywords: readonly string[]
  requiresManageMembers?: boolean
  requiresInstanceAdmin?: boolean
  requiresDesktop?: boolean
}

export interface SettingsSearchVisibility {
  canManageMembers: boolean
  canSeeInstance: boolean
  isDesktop: boolean
}

export interface SettingsShortcutKeyEvent {
  key: string
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  targetTagName?: string
  targetContentEditable?: boolean
}

export const SETTINGS_SEARCH_INDEX: readonly SettingsSearchEntry[] = [
  // Account -> Preferences
  {
    id: 'account-appearance',
    title: 'Appearance & theme',
    subtitle: 'Dark, OLED, Light surface modes and dynamic accent color',
    tab: 'account',
    tabLabel: 'Account',
    subTab: 'preferences',
    subTabLabel: 'Preferences',
    targetId: 'account-appearance',
    keywords: ['theme', 'dark', 'oled', 'light', 'accent', 'color', 'hex', 'surface'],
  },
  {
    id: 'account-default-model',
    title: 'My default model',
    subtitle: 'Starting model for your new chats',
    tab: 'account',
    tabLabel: 'Account',
    subTab: 'preferences',
    subTabLabel: 'Preferences',
    targetId: 'account-default-model',
    keywords: ['model', 'default', 'llm', 'chat', 'claude', 'gpt', 'ollama'],
  },
  {
    id: 'account-notifications',
    title: 'Notifications & Web Push',
    subtitle: 'Run completion alerts, failures, approvals, and push subscription',
    tab: 'account',
    tabLabel: 'Account',
    subTab: 'preferences',
    subTabLabel: 'Preferences',
    targetId: 'account-notifications',
    keywords: ['alerts', 'push', 'bell', 'approval', 'vapid', 'browser push'],
  },

  // Account -> Security & sessions
  {
    id: 'account-password',
    title: 'Change password',
    subtitle: 'Update your sign-in password and rotate sessions',
    tab: 'account',
    tabLabel: 'Account',
    subTab: 'security',
    subTabLabel: 'Security & sessions',
    targetId: 'account-password',
    keywords: ['password', 'credentials', 'security', 'login'],
  },
  {
    id: 'account-totp',
    title: 'Two-factor authentication (TOTP)',
    subtitle: 'Authenticator app codes and recovery codes',
    tab: 'account',
    tabLabel: 'Account',
    subTab: 'security',
    subTabLabel: 'Security & sessions',
    targetId: 'account-totp',
    keywords: ['2fa', 'totp', 'mfa', 'authenticator', 'otp', 'recovery codes'],
  },
  {
    id: 'account-sso-link',
    title: 'Single sign-on link',
    subtitle: 'Link or unlink your identity provider account',
    tab: 'account',
    tabLabel: 'Account',
    subTab: 'security',
    subTabLabel: 'Security & sessions',
    targetId: 'account-sso-link',
    keywords: ['sso', 'oidc', 'okta', 'entra', 'identity provider'],
  },
  {
    id: 'account-sessions',
    title: 'Active sessions',
    subtitle: 'Inspect signed-in browsers and revoke sessions',
    tab: 'account',
    tabLabel: 'Account',
    subTab: 'security',
    subTabLabel: 'Security & sessions',
    targetId: 'account-sessions',
    keywords: ['sessions', 'sign out', 'revoke', 'devices', 'browsers'],
  },
  {
    id: 'account-api-tokens',
    title: 'Personal API tokens',
    subtitle: 'Bearer tokens for CLI and script access',
    tab: 'account',
    tabLabel: 'Account',
    subTab: 'security',
    subTabLabel: 'Security & sessions',
    targetId: 'account-api-tokens',
    keywords: ['api token', 'pat', 'bearer', 'cli', 'automation'],
  },

  // Account -> Browser & memory
  {
    id: 'account-browser-extension',
    title: 'Browser extension (My Browser)',
    subtitle: 'Pair Chrome extension and review approved tabs',
    tab: 'account',
    tabLabel: 'Account',
    subTab: 'browser',
    subTabLabel: 'Browser & memory',
    targetId: 'account-browser-extension',
    keywords: ['chrome', 'browser', 'extension', 'tabs', 'pairing', 'bridge'],
  },
  {
    id: 'account-instructions',
    title: 'Custom instructions',
    subtitle: 'Personal style and behavior guidance applied to chats',
    tab: 'account',
    tabLabel: 'Account',
    subTab: 'browser',
    subTabLabel: 'Browser & memory',
    targetId: 'account-instructions',
    keywords: ['system prompt', 'instructions', 'preferences', 'persona'],
  },
  {
    id: 'account-memory',
    title: 'Memory & auto-save',
    subtitle: 'Cross-chat remembered facts and approval control',
    tab: 'account',
    tabLabel: 'Account',
    subTab: 'browser',
    subTabLabel: 'Browser & memory',
    targetId: 'account-memory',
    keywords: ['memory', 'remember', 'auto-save', 'approval', 'facts', 'recall'],
  },
  {
    id: 'account-prompts',
    title: 'My saved prompts',
    subtitle: 'Personal reusable prompt templates',
    tab: 'account',
    tabLabel: 'Account',
    subTab: 'browser',
    subTabLabel: 'Browser & memory',
    targetId: 'account-prompts',
    keywords: ['prompts', 'templates', 'library', 'slash'],
  },

  // People
  {
    id: 'members-add',
    title: 'Add workspace member',
    subtitle: 'Create an account or invite teammates by link or email',
    tab: 'members',
    tabLabel: 'People',
    targetId: 'settings-members-add',
    keywords: ['invite', 'member', 'user', 'role', 'teammate', 'people'],
    requiresManageMembers: true,
  },
  {
    id: 'members-list',
    title: 'Workspace members & roles',
    subtitle: 'Manage owners, admins, members, and password recovery',
    tab: 'members',
    tabLabel: 'People',
    targetId: 'settings-members-list',
    keywords: ['members', 'roles', 'owner', 'admin', 'remove', 'reset'],
    requiresManageMembers: true,
  },

  // Providers & models
  {
    id: 'providers-subscriptions',
    title: 'Your subscriptions (Claude, ChatGPT / Codex, Gemini)',
    subtitle: 'Pair your personal Claude, ChatGPT / Codex, or Google Gemini CLI login on your computer',
    tab: 'providers',
    tabLabel: 'Providers & models',
    targetId: 'providers-subscriptions',
    keywords: [
      'subscriptions',
      'your subscriptions',
      'claude subscription',
      'chatgpt subscription',
      'gemini subscription',
      'claude',
      'codex',
      'codex login',
      'gemini',
      'gemini cli',
      'google ai ultra',
      'google-ai-plan',
      'opencode connect',
      'google ai',
      'pro',
      'max',
      'plus',
      'acp',
      'cli login',
    ],
    requiresManageMembers: true,
  },
  {
    id: 'providers-catalog',
    title: 'Connect AI provider or local server',
    subtitle: 'Unsloth, Ollama, LM Studio, Claude, OpenAI, Gemini, and 25+ more',
    tab: 'providers',
    tabLabel: 'Providers & models',
    targetId: 'providers-catalog',
    keywords: [
      'providers',
      'unsloth',
      'ollama',
      'lm studio',
      'vllm',
      'llama.cpp',
      'anthropic',
      'claude',
      'openai',
      'gemini',
      'openrouter',
      'groq',
      'deepseek',
      'mistral',
      'xai',
    ],
    requiresManageMembers: true,
  },
  {
    id: 'providers-computers',
    title: 'Models on your computers',
    subtitle: 'Inspect discovered models and sync providers to devices',
    tab: 'providers',
    tabLabel: 'Providers & models',
    targetId: 'providers-computers',
    keywords: ['computers', 'devices', 'sync', 'models', 'local'],
    requiresManageMembers: true,
  },
  {
    id: 'providers-default-model',
    title: 'Workspace default model',
    subtitle: 'Default model for new chats across the workspace',
    tab: 'providers',
    tabLabel: 'Providers & models',
    targetId: 'providers-default-model',
    keywords: ['default model', 'workspace default', 'org model'],
    requiresManageMembers: true,
  },
  {
    id: 'providers-shared',
    title: 'Shared workspace models',
    subtitle: 'Hub-proxied model servers shared with groups or everyone',
    tab: 'providers',
    tabLabel: 'Providers & models',
    targetId: 'providers-shared',
    keywords: ['shared', 'groups', 'proxy', 'workspace models'],
    requiresManageMembers: true,
  },
  {
    id: 'providers-keys',
    title: 'Saved API keys',
    subtitle: 'Encrypted cloud provider keys stored on the hub',
    tab: 'providers',
    tabLabel: 'Providers & models',
    targetId: 'providers-keys',
    keywords: ['api key', 'secret', 'credentials', 'delete key'],
    requiresManageMembers: true,
  },

  // Apps & tools
  {
    id: 'tools-apps',
    title: 'Connected apps (OAuth)',
    subtitle: 'Google Workspace, Microsoft 365, GitHub, Slack, Notion, Linear',
    tab: 'tools',
    tabLabel: 'Apps & tools',
    subTab: 'apps',
    subTabLabel: 'Apps',
    targetId: 'tools-apps',
    keywords: ['oauth', 'google', 'microsoft', 'github', 'slack', 'notion', 'linear', 'connectors'],
  },
  {
    id: 'tools-activepieces',
    title: 'Activepieces',
    subtitle: 'Connect 700+ apps via self-hosted Activepieces MCP',
    tab: 'tools',
    tabLabel: 'Apps & tools',
    subTab: 'apps',
    subTabLabel: 'Apps',
    targetId: 'tools-activepieces',
    keywords: ['activepieces', 'workflows', 'integrations', '700'],
  },
  {
    id: 'tools-web-search',
    title: 'Web search',
    subtitle: 'Configure SearXNG, Brave Search, or Tavily',
    tab: 'tools',
    tabLabel: 'Apps & tools',
    subTab: 'apps',
    subTabLabel: 'Apps',
    targetId: 'tools-web-search',
    keywords: ['search', 'duckduckgo', 'keyless', 'searxng', 'brave', 'tavily', 'web'],
  },
  {
    id: 'tools-mcp',
    title: 'MCP servers',
    subtitle: 'Manage workspace MCP extensions, keys, and device access',
    tab: 'tools',
    tabLabel: 'Apps & tools',
    subTab: 'mcp',
    subTabLabel: 'MCP servers',
    targetId: 'tools-mcp',
    keywords: ['mcp', 'mcpb', 'extensions', 'tools', 'servers', 'allowlist'],
  },
  {
    id: 'tools-hub-hosted-plugins',
    title: 'Hub-hosted plugins & MCP servers',
    subtitle: 'Self-host stdio MCP plugins on your hub so they work on phone and every device',
    tab: 'tools',
    tabLabel: 'Apps & tools',
    subTab: 'mcp',
    subTabLabel: 'MCP servers',
    targetId: 'tools-mcp',
    keywords: [
      'hub-hosted',
      'hub hosted',
      'hub-hosted plugins',
      'self-hosted',
      'plugins',
      'mcp',
      'docker',
      'phone',
      'mobile',
      'json snippet',
    ],
  },
  {
    id: 'tools-skills',
    title: 'Skills',
    subtitle: 'Reusable SKILL.md agent instructions invoked with @',
    tab: 'tools',
    tabLabel: 'Apps & tools',
    subTab: 'skills',
    subTabLabel: 'Skills',
    targetId: 'tools-skills',
    keywords: ['skills', 'skill.md', 'instructions', 'slash'],
  },
  {
    id: 'tools-plugins',
    title: 'Plugins',
    subtitle: 'Bundled MCP servers, skills, and workspace rules',
    tab: 'tools',
    tabLabel: 'Apps & tools',
    subTab: 'plugins',
    subTabLabel: 'Plugins',
    targetId: 'tools-plugins',
    keywords: ['plugins', 'bundles', 'rules'],
  },

  // Workspace
  {
    id: 'workspace-quota',
    title: 'Monthly token quota',
    subtitle: 'Workspace and per-member monthly token limits',
    tab: 'workspace',
    tabLabel: 'Workspace',
    subTab: 'quota',
    subTabLabel: 'Quota',
    targetId: 'workspace-quota',
    keywords: ['quota', 'tokens', 'limit', 'billing', 'usage'],
    requiresManageMembers: true,
  },
  {
    id: 'workspace-governance',
    title: 'Workspace governance & guardrails',
    subtitle: 'Mandatory instructions, allowed models, and sandbox policy',
    tab: 'workspace',
    tabLabel: 'Workspace',
    subTab: 'governance',
    subTabLabel: 'Governance',
    targetId: 'workspace-governance',
    keywords: ['governance', 'policy', 'guardrails', 'sandbox', 'computer use', 'allowed models'],
    requiresManageMembers: true,
  },
  {
    id: 'workspace-retention',
    title: 'Conversation retention & compression',
    subtitle: 'Archive and compress inactive conversations after N days',
    tab: 'workspace',
    tabLabel: 'Workspace',
    subTab: 'governance',
    subTabLabel: 'Governance',
    targetId: 'workspace-retention',
    keywords: ['retention', 'archive', 'compress', 'days', 'compliance'],
    requiresManageMembers: true,
  },
  {
    id: 'workspace-siem',
    title: 'SIEM audit webhook',
    subtitle: 'Forward workspace audit events to your SIEM collector',
    tab: 'workspace',
    tabLabel: 'Workspace',
    subTab: 'governance',
    subTabLabel: 'Governance',
    targetId: 'workspace-siem',
    keywords: ['siem', 'webhook', 'hmac', 'collector', 'audit forwarding'],
    requiresManageMembers: true,
  },
  {
    id: 'workspace-sso',
    title: 'Single sign-on (workspace defaults)',
    subtitle: 'Issuer lock, default role, and IdP group mappings',
    tab: 'workspace',
    tabLabel: 'Workspace',
    subTab: 'sso',
    subTabLabel: 'Single sign-on',
    targetId: 'workspace-sso',
    keywords: ['sso', 'oidc', 'idp', 'groups', 'entra', 'okta'],
    requiresManageMembers: true,
  },
  {
    id: 'workspace-scim',
    title: 'SCIM 2.0 provisioning',
    subtitle: 'Automated user and group sync with bearer tokens',
    tab: 'workspace',
    tabLabel: 'Workspace',
    subTab: 'scim',
    subTabLabel: 'SCIM 2.0',
    targetId: 'workspace-scim',
    keywords: ['scim', 'provisioning', 'okta', 'entra', 'bearer token'],
    requiresManageMembers: true,
  },
  {
    id: 'workspace-audit',
    title: 'Audit log',
    subtitle: 'Searchable security and administration event stream',
    tab: 'workspace',
    tabLabel: 'Workspace',
    subTab: 'audit',
    subTabLabel: 'Audit log',
    targetId: 'workspace-audit',
    keywords: ['audit', 'log', 'events', 'export', 'compliance'],
    requiresManageMembers: true,
  },

  // Remote access (instance admin)
  {
    id: 'remote-access-overview',
    title: 'Remote access (Cloudflare Tunnel & Tailscale Funnel)',
    subtitle: 'Reach your hub over HTTPS from phones and laptops without a client VPN',
    tab: 'remote',
    tabLabel: 'Remote access',
    targetId: 'remote-access-status',
    keywords: [
      'remote access',
      'cloudflare',
      'cloudflare tunnel',
      'cloudflared',
      'tailscale',
      'tailscale funnel',
      'funnel',
      'https',
      'phone',
      'mobile',
      'no vpn',
      'zero client',
    ],
    requiresInstanceAdmin: true,
  },
  {
    id: 'remote-access-public-url',
    title: 'Public URL & tunnel mode',
    subtitle: 'Configure custom https:// domain, Cloudflare tunnel token, or quick test URL',
    tab: 'remote',
    tabLabel: 'Remote access',
    targetId: 'remote-access-mode',
    keywords: [
      'public url',
      'custom domain',
      'trycloudflare',
      'quick tunnel',
      'named tunnel',
      'tunnel token',
      'cloudflare',
      'tailscale funnel',
      'remote access',
    ],
    requiresInstanceAdmin: true,
  },

  // Instance
  {
    id: 'instance-oidc',
    title: 'Server OIDC & email settings',
    subtitle: 'Deployment-wide SSO provider, SMTP mail, and container images',
    tab: 'instance',
    tabLabel: 'Instance',
    targetId: 'instance-settings-form',
    keywords: ['instance', 'oidc', 'smtp', 'email', 'openchamber', 'open-terminal', 'server'],
    requiresInstanceAdmin: true,
  },
  {
    id: 'instance-backup',
    title: 'Backup & restore',
    subtitle: 'Download encrypted database backups or restore from archive',
    tab: 'instance',
    tabLabel: 'Instance',
    targetId: 'instance-backup',
    keywords: ['backup', 'restore', 'export', 'database', 'disaster recovery'],
    requiresInstanceAdmin: true,
  },
  {
    id: 'instance-runtime',
    title: 'Runtime & hub updates',
    subtitle: 'Server version, image upgrades, and restart controls',
    tab: 'instance',
    tabLabel: 'Instance',
    targetId: 'instance-runtime',
    keywords: ['runtime', 'upgrade', 'update', 'version', 'restart', 'docker'],
    requiresInstanceAdmin: true,
  },

  // Desktop
  {
    id: 'desktop-prefs',
    title: 'Desktop hub, launch & global shortcuts',
    subtitle: 'Switch hub URL, start at login, quick-entry hotkeys, and signed app updates',
    tab: 'desktop',
    tabLabel: 'Desktop',
    targetId: 'desktop-prefs',
    keywords: [
      'desktop',
      'hub',
      'url',
      'switch hub',
      'cloudflare',
      'tailscale',
      'autostart',
      'shortcuts',
      'hotkeys',
      'quick entry',
      'updates',
    ],
    requiresDesktop: true,
  },
]

function scoreEntry(entry: SettingsSearchEntry, tokens: readonly string[], fullQuery: string): number {
  const titleLower = entry.title.toLowerCase()
  const subLower = entry.subtitle.toLowerCase()
  const tabLower = `${entry.tabLabel} ${entry.subTabLabel ?? ''}`.toLowerCase()
  const kwLower = entry.keywords.join(' ').toLowerCase()
  const haystack = `${titleLower} ${subLower} ${tabLower} ${kwLower}`

  for (const token of tokens) {
    if (!haystack.includes(token)) return 0
  }

  let score = 10
  if (titleLower === fullQuery) score += 100
  else if (titleLower.startsWith(fullQuery)) score += 60
  else if (titleLower.includes(fullQuery)) score += 35

  for (const token of tokens) {
    if (titleLower.startsWith(token)) score += 20
    else if (titleLower.includes(token)) score += 12
    else if (entry.keywords.some((k) => k.toLowerCase() === token)) score += 10
    else if (tabLower.includes(token)) score += 6
  }
  return score
}

export function filterSettingsSearch(
  query: string,
  visibility: SettingsSearchVisibility,
): SettingsSearchEntry[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return []
  const tokens = normalized.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return []

  const scored: Array<{ entry: SettingsSearchEntry; score: number }> = []
  for (const entry of SETTINGS_SEARCH_INDEX) {
    if (entry.requiresManageMembers && !visibility.canManageMembers) continue
    if (entry.requiresInstanceAdmin && !visibility.canSeeInstance) continue
    if (entry.requiresDesktop && !visibility.isDesktop) continue
    const score = scoreEntry(entry, tokens, normalized)
    if (score > 0) scored.push({ entry, score })
  }

  scored.sort((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title))
  return scored.map((item) => item.entry)
}

const TYPING_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT'])

export function isSettingsSearchShortcut(event: SettingsShortcutKeyEvent): boolean {
  const key = event.key.toLowerCase()
  if ((event.metaKey || event.ctrlKey) && !event.altKey && key === 'f') {
    return true
  }
  if (key !== '/' || event.metaKey || event.ctrlKey || event.altKey) {
    return false
  }
  if (event.targetContentEditable) return false
  const tag = (event.targetTagName ?? '').toUpperCase()
  return !TYPING_TAGS.has(tag)
}
