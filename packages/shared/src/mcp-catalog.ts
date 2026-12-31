/**
 * What an admin can add with one click: ready-made MCP servers, and the apps
 * people sign in to with OAuth. Nothing here is on until somebody adds it.
 */
import type { McpUserConfigField } from './mcp-import.js'

export const NATIVE_OAUTH_CONNECTOR_PROVIDERS = [
  'microsoft',
  'google',
  'github',
  'slack',
  'notion',
  'linear',
] as const

export type NativeOAuthConnectorProvider = (typeof NATIVE_OAUTH_CONNECTOR_PROVIDERS)[number]
export type OAuthConnectorProvider = NativeOAuthConnectorProvider | 'generic'

export function isNativeOAuthConnectorProvider(
  provider: string,
): provider is NativeOAuthConnectorProvider {
  return (NATIVE_OAUTH_CONNECTOR_PROVIDERS as readonly string[]).includes(provider)
}

export interface OAuthConnectorPreset {
  provider: NativeOAuthConnectorProvider
  slug: string
  name: string
  shortLabel: string
  authorizationUrl: string
  tokenUrl: string
  recommendedScopes: readonly string[]
  builtInToolsSummary: string
  /** Optional tenant template for Microsoft Entra ID. */
  supportsTenantId?: boolean
  setupHint: string
}

export const OAUTH_CONNECTOR_PRESETS: readonly OAuthConnectorPreset[] = [
  {
    provider: 'microsoft',
    slug: 'microsoft-365',
    name: 'Microsoft 365 (Entra ID)',
    shortLabel: 'Microsoft 365',
    authorizationUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    recommendedScopes: [
      'offline_access',
      'openid',
      'profile',
      'User.Read',
      'Mail.Read',
      'Mail.Send',
      'Calendars.Read',
      'Files.Read',
    ],
    builtInToolsSummary: 'Outlook mail, Calendar, OneDrive (5 built-in tools)',
    supportsTenantId: true,
    setupHint: 'Enter your Entra Tenant ID or leave blank for common multi-tenant endpoints.',
  },
  {
    provider: 'google',
    slug: 'google-workspace',
    name: 'Google Workspace',
    shortLabel: 'Google Workspace',
    authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    recommendedScopes: [
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/gmail.send',
      'https://www.googleapis.com/auth/drive.readonly',
      'https://www.googleapis.com/auth/calendar.events',
    ],
    builtInToolsSummary: 'Gmail, Google Drive, Google Calendar (6 built-in tools)',
    setupHint: 'Create a Web Application OAuth client in Google Cloud Console and add this hub as a redirect URI.',
  },
  {
    provider: 'github',
    slug: 'github',
    name: 'GitHub',
    shortLabel: 'GitHub',
    authorizationUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    recommendedScopes: ['read:user', 'repo'],
    builtInToolsSummary: 'Repositories, Issues, Pull Requests (6 built-in tools)',
    setupHint: 'Register an OAuth App in GitHub Developer Settings with this hub as the callback URL.',
  },
  {
    provider: 'slack',
    slug: 'slack',
    name: 'Slack',
    shortLabel: 'Slack',
    authorizationUrl: 'https://slack.com/oauth/v2/authorize',
    tokenUrl: 'https://slack.com/api/oauth.v2.access',
    recommendedScopes: [
      'channels:read',
      'channels:history',
      'groups:read',
      'groups:history',
      'search:read',
      'chat:write',
    ],
    builtInToolsSummary: 'Channels, Message history, Search, Post (4 built-in tools)',
    setupHint: 'Configure Redirect URLs and OAuth scopes in your Slack App settings.',
  },
  {
    provider: 'notion',
    slug: 'notion',
    name: 'Notion',
    shortLabel: 'Notion',
    authorizationUrl: 'https://api.notion.com/v1/oauth/authorize',
    tokenUrl: 'https://api.notion.com/v1/oauth/token',
    recommendedScopes: [],
    builtInToolsSummary: 'Search, Read pages, Create pages (3 built-in tools)',
    setupHint: 'Create a Public Notion integration (capabilities are configured in Notion; scopes stay empty).',
  },
  {
    provider: 'linear',
    slug: 'linear',
    name: 'Linear',
    shortLabel: 'Linear',
    authorizationUrl: 'https://linear.app/oauth/authorize',
    tokenUrl: 'https://api.linear.app/oauth/token',
    recommendedScopes: ['read', 'write'],
    builtInToolsSummary: 'List issues, Issue details, Create & comment (4 built-in tools)',
    setupHint: 'Create an OAuth2 Application under Linear Workspace Settings → API.',
  },
]

export function findOAuthConnectorPreset(
  provider: string,
): OAuthConnectorPreset | undefined {
  return OAUTH_CONNECTOR_PRESETS.find((preset) => preset.provider === provider)
}

export type StarterCatalogCategory = 'cloud_oauth' | 'hub_hosted' | 'local_device'

export interface StarterCatalogItem {
  id: string
  name: string
  description: string
  category?: StarterCatalogCategory
  defaultHostingMode?: 'hub' | 'device'
  supportsOAuthDcr?: boolean
  iconId?: string
  mcp: {
    slug: string
    userConfig?: McpUserConfigField[]
  } & ({ type: 'local'; command: string; args: string[] } | { type: 'remote'; url: string })
}

/** Ready-made MCP servers. Apps people sign in to are {@link OAUTH_CONNECTOR_PRESETS}. */
export const STARTER_MCP_CATALOG: readonly StarterCatalogItem[] = [
  // ---- Cloud OAuth DCR Remote MCPs (1-click sign-in, works on every device & phone) ----
  {
    id: 'linear',
    name: 'Linear',
    description: 'Search, create, and update Linear issues, projects, and cycles via OAuth.',
    category: 'cloud_oauth',
    supportsOAuthDcr: true,
    iconId: 'linear',
    mcp: {
      slug: 'linear',
      type: 'remote',
      url: 'https://mcp.linear.app/mcp',
    },
  },
  {
    id: 'notion',
    name: 'Notion',
    description: 'Search pages, read databases, and draft updates in your Notion workspace via OAuth.',
    category: 'cloud_oauth',
    supportsOAuthDcr: true,
    iconId: 'notion',
    mcp: {
      slug: 'notion',
      type: 'remote',
      url: 'https://mcp.notion.com/mcp',
    },
  },
  {
    id: 'sentry',
    name: 'Sentry',
    description: 'Inspect production errors, stack traces, releases, and issue trends in Sentry.',
    category: 'cloud_oauth',
    supportsOAuthDcr: true,
    iconId: 'mcp',
    mcp: {
      slug: 'sentry',
      type: 'remote',
      url: 'https://mcp.sentry.dev/mcp',
    },
  },
  {
    id: 'cloudflare-docs',
    name: 'Cloudflare Docs',
    description: 'Query official Cloudflare Workers, Pages, Tunnel, and Zero Trust documentation.',
    category: 'cloud_oauth',
    supportsOAuthDcr: true,
    iconId: 'mcp',
    mcp: {
      slug: 'cloudflare-docs',
      type: 'remote',
      url: 'https://docs.mcp.cloudflare.com/mcp',
    },
  },
  {
    id: 'stripe',
    name: 'Stripe',
    description: 'Look up Stripe customers, invoices, subscriptions, and payment links via OAuth.',
    category: 'cloud_oauth',
    supportsOAuthDcr: true,
    iconId: 'mcp',
    mcp: {
      slug: 'stripe',
      type: 'remote',
      url: 'https://mcp.stripe.com',
    },
  },
  {
    id: 'supabase',
    name: 'Supabase',
    description: 'Inspect Supabase projects, schemas, edge functions, and logs via OAuth.',
    category: 'cloud_oauth',
    supportsOAuthDcr: true,
    iconId: 'database',
    mcp: {
      slug: 'supabase',
      type: 'remote',
      url: 'https://mcp.supabase.com/mcp',
    },
  },
  {
    id: 'figma',
    name: 'Figma',
    description: 'Read Figma frames, design tokens, components, and comments directly in chat.',
    category: 'cloud_oauth',
    supportsOAuthDcr: true,
    iconId: 'mcp',
    mcp: {
      slug: 'figma',
      type: 'remote',
      url: 'https://mcp.figma.com/mcp',
    },
  },
  {
    id: 'vercel',
    name: 'Vercel',
    description: 'Check Vercel deployments, build logs, domains, and project settings via OAuth.',
    category: 'cloud_oauth',
    supportsOAuthDcr: true,
    iconId: 'mcp',
    mcp: {
      slug: 'vercel',
      type: 'remote',
      url: 'https://mcp.vercel.com',
    },
  },
  {
    id: 'atlassian',
    name: 'Atlassian (Jira & Confluence)',
    description: 'Search Jira issues and Confluence pages across your Atlassian cloud site via OAuth.',
    category: 'cloud_oauth',
    supportsOAuthDcr: true,
    iconId: 'mcp',
    mcp: {
      slug: 'atlassian',
      type: 'remote',
      url: 'https://mcp.atlassian.com/v1/sse',
    },
  },

  // ---- Self-Hosted Hub Plugins & Remote Utilities ----
  {
    id: 'fetch',
    name: 'Web pages',
    description: 'Open a web page and read its text.',
    category: 'hub_hosted',
    defaultHostingMode: 'hub',
    iconId: 'browser',
    mcp: {
      slug: 'fetch',
      type: 'local',
      command: 'uvx',
      args: ['mcp-server-fetch'],
    },
  },
  {
    id: 'memory',
    name: 'Memory',
    description: 'Remember people, projects and facts between chats, in a file on your computer.',
    category: 'hub_hosted',
    defaultHostingMode: 'hub',
    iconId: 'mcp',
    mcp: {
      slug: 'memory',
      type: 'local',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-memory'],
    },
  },
  {
    id: 'sequential-thinking',
    name: 'Step-by-step thinking',
    description: 'Work through hard problems one step at a time.',
    category: 'hub_hosted',
    defaultHostingMode: 'hub',
    iconId: 'mcp',
    mcp: {
      slug: 'sequential-thinking',
      type: 'local',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    },
  },
  {
    id: 'playwright',
    name: 'Browser (Playwright)',
    description: 'Click, type and test in a real browser on your computer.',
    category: 'hub_hosted',
    defaultHostingMode: 'hub',
    iconId: 'browser',
    mcp: {
      slug: 'playwright',
      type: 'local',
      command: 'npx',
      args: ['-y', '@playwright/mcp@latest'],
    },
  },
  {
    id: 'postgres',
    name: 'PostgreSQL',
    description: 'Inspect schemas and run read-only SQL queries against a PostgreSQL database.',
    category: 'hub_hosted',
    defaultHostingMode: 'hub',
    iconId: 'database',
    mcp: {
      slug: 'postgres',
      type: 'local',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-postgres'],
      userConfig: [
        {
          key: 'POSTGRES_CONNECTION_STRING',
          targetKey: 'POSTGRES_CONNECTION_STRING',
          label: 'PostgreSQL connection URL',
          description: 'Read-only PostgreSQL URL (postgres://user:pass@host:5432/db).',
          sensitive: true,
          required: true,
        },
      ],
    },
  },
  {
    id: 'sqlite',
    name: 'SQLite',
    description: 'Query and inspect a local SQLite database file directly from the hub.',
    category: 'hub_hosted',
    defaultHostingMode: 'hub',
    iconId: 'database',
    mcp: {
      slug: 'sqlite',
      type: 'local',
      command: 'uvx',
      args: ['mcp-server-sqlite'],
      userConfig: [
        {
          key: 'SQLITE_DB_PATH',
          targetKey: 'SQLITE_DB_PATH',
          label: 'SQLite database path',
          description: 'Path to the SQLite .db file accessible to the runner.',
          sensitive: false,
          required: false,
        },
      ],
    },
  },
  {
    id: 'home-assistant',
    name: 'Home Assistant',
    description: 'Inspect home sensors, scenes, and automations through Home Assistant MCP.',
    category: 'hub_hosted',
    iconId: 'mcp',
    mcp: {
      slug: 'home-assistant',
      type: 'remote',
      url: 'http://homeassistant.local:8123/mcp_server/sse',
      userConfig: [
        {
          key: 'HOME_ASSISTANT_TOKEN',
          targetKey: 'Authorization',
          label: 'Home Assistant Long-Lived Token',
          description: 'Create a long-lived access token under your Home Assistant profile.',
          sensitive: true,
          required: true,
        },
      ],
    },
  },
  {
    id: 'github',
    name: 'GitHub',
    description: 'Work with repositories, issues and pull requests, using your own GitHub token.',
    category: 'cloud_oauth',
    iconId: 'github',
    mcp: {
      slug: 'github',
      type: 'remote',
      url: 'https://api.githubcopilot.com/mcp/',
      userConfig: [
        {
          key: 'GITHUB_PERSONAL_ACCESS_TOKEN',
          targetKey: 'Authorization',
          label: 'GitHub token',
          description: 'Make one at github.com/settings/tokens and paste it here.',
          sensitive: true,
          required: true,
        },
      ],
    },
  },
  {
    id: 'context7',
    name: 'Context7 Docs',
    description: 'Look up current library and framework documentation directly in chat.',
    category: 'hub_hosted',
    iconId: 'mcp',
    mcp: {
      slug: 'context7',
      type: 'remote',
      url: 'https://mcp.context7.com/mcp',
      userConfig: [
        {
          key: 'CONTEXT7_API_KEY',
          targetKey: 'CONTEXT7_API_KEY',
          label: 'Context7 API key',
          description: 'Optional API key for higher rate limits at context7.com.',
          sensitive: true,
          required: false,
        },
      ],
    },
  },
  {
    id: 'huggingface',
    name: 'Hugging Face',
    description: 'Search models, datasets, papers, and Spaces on the Hugging Face Hub.',
    category: 'cloud_oauth',
    iconId: 'huggingface',
    mcp: {
      slug: 'huggingface',
      type: 'remote',
      url: 'https://huggingface.co/mcp',
      userConfig: [
        {
          key: 'HF_TOKEN',
          targetKey: 'Authorization',
          label: 'Hugging Face token',
          description: 'Optional read token from huggingface.co/settings/tokens for private repos.',
          sensitive: true,
          required: false,
        },
      ],
    },
  },
  {
    id: 'unsloth-docs',
    name: 'Unsloth Docs',
    description: 'Search Unsloth fine-tuning guides, quantization notes, and recipes.',
    category: 'hub_hosted',
    iconId: 'unsloth',
    mcp: {
      slug: 'unsloth-docs',
      type: 'remote',
      url: 'https://unsloth.ai/docs/~gitbook/mcp',
    },
  },
  {
    id: 'unsloth-studio',
    name: 'Unsloth Studio',
    description: 'Connect to a local Unsloth Studio MCP server for local model workflows.',
    category: 'local_device',
    defaultHostingMode: 'device',
    iconId: 'unsloth',
    mcp: {
      slug: 'unsloth-studio',
      type: 'remote',
      url: 'http://127.0.0.1:8888/mcp',
      userConfig: [
        {
          key: 'UNSLOTH_STUDIO_TOKEN',
          targetKey: 'Authorization',
          label: 'Unsloth Studio token',
          description: 'Optional bearer token if your Unsloth Studio instance enforces auth.',
          sensitive: true,
          required: false,
        },
      ],
    },
  },

  // ---- Local Device Plugins (need direct workstation files / desktop apps) ----
  {
    id: 'filesystem',
    name: 'Files',
    description: 'Read, search and change files in the folder the chat is using.',
    category: 'local_device',
    defaultHostingMode: 'device',
    iconId: 'filesystem',
    mcp: {
      slug: 'filesystem',
      type: 'local',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
    },
  },
  {
    id: 'solidworks-cad-bridge',
    name: 'SolidWorks and CAD',
    description: 'Inspect SolidWorks assemblies, change dimensions and export STEP, STL or 3MF files.',
    category: 'local_device',
    defaultHostingMode: 'device',
    iconId: 'mcp',
    mcp: {
      slug: 'solidworks-cad-bridge',
      type: 'local',
      command: 'uvx',
      args: ['solidworks-mcp-server'],
      userConfig: [
        {
          key: 'SOLIDWORKS_INSTALL_DIR',
          targetKey: 'SOLIDWORKS_INSTALL_DIR',
          label: 'SolidWorks Install Directory',
          description:
            'Optional path to the local SolidWorks installation folder on the engineering workstation.',
          sensitive: false,
          required: false,
        },
        {
          key: 'CAD_EXPORT_DIR',
          targetKey: 'CAD_EXPORT_DIR',
          label: 'CAD Export Directory',
          description:
            'Local workstation folder where exported STEP, STL, 3MF, and GLB files are written.',
          sensitive: false,
          required: false,
        },
      ],
    },
  },
]
