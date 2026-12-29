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

export interface StarterCatalogItem {
  id: string
  name: string
  description: string
  mcp: {
    slug: string
    userConfig?: McpUserConfigField[]
  } & ({ type: 'local'; command: string; args: string[] } | { type: 'remote'; url: string })
}

/** Ready-made MCP servers. Apps people sign in to are {@link OAUTH_CONNECTOR_PRESETS}. */
export const STARTER_MCP_CATALOG: readonly StarterCatalogItem[] = [
  {
    id: 'filesystem',
    name: 'Files',
    description: 'Read, search and change files in the folder the chat is using.',
    mcp: {
      slug: 'filesystem',
      type: 'local',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
    },
  },
  {
    id: 'github',
    name: 'GitHub',
    description: 'Work with repositories, issues and pull requests, using your own GitHub token.',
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
    id: 'fetch',
    name: 'Web pages',
    description: 'Open a web page and read its text.',
    mcp: {
      slug: 'fetch',
      type: 'local',
      command: 'uvx',
      args: ['mcp-server-fetch'],
    },
  },
  {
    id: 'playwright',
    name: 'Browser (Playwright)',
    description: 'Click, type and test in a real browser on your computer.',
    mcp: {
      slug: 'playwright',
      type: 'local',
      command: 'npx',
      args: ['-y', '@playwright/mcp@latest'],
    },
  },
  {
    id: 'solidworks-cad-bridge',
    name: 'SolidWorks and CAD',
    description: 'Inspect SolidWorks assemblies, change dimensions and export STEP, STL or 3MF files.',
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
  {
    id: 'memory',
    name: 'Memory',
    description: 'Remember people, projects and facts between chats, in a file on your computer.',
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
    mcp: {
      slug: 'sequential-thinking',
      type: 'local',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    },
  },
  {
    id: 'context7',
    name: 'Context7 Docs',
    description: 'Look up current library and framework documentation directly in chat.',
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
]
