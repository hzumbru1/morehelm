/**
 * Curated opt-in starter catalog of common MCP servers, native first-party
 * OAuth 2.1 + PKCE hub connectors, and self-hosted connector hubs.
 *
 * Admin-only, opt-in only: nothing in this catalog is ever auto-enabled.
 * - `device-local` entries stage into the workspace MCP allowlist and run
 *   locally on each member's own device (using per-user credentials under
 *   Account -> MCP credentials or the 1-click Extensions Gallery).
 * - `hub-connector` entries point to Overseeker's built-in Hub-Terminated MCP
 *   Proxy sections (OAuth 2.1 + PKCE Connectors and self-hosted Activepieces)
 *   so raw OAuth/API tokens never leave the hub.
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
    setupHint: 'Create a Web Application OAuth client in Google Cloud Console and add the redirect URI above.',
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
    setupHint: 'Register an OAuth App in GitHub Developer Settings with the callback URL above.',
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
  category:
    | 'Productivity & Office'
    | 'Developer & Files'
    | 'Web & Browser'
    | 'CAD & Engineering'
    | 'Reasoning & Memory'
  execution: 'device-local' | 'hub-connector'
  description: string
  /** Target section anchor for `hub-connector` items. */
  setupSection?: 'oauth-connectors' | 'activepieces'
  /** Optional first-party OAuth preset provider for `hub-connector` items. */
  oauthPresetProvider?: NativeOAuthConnectorProvider
  /** Default org MCP allowlist definition for `device-local` items. */
  mcp?: {
    slug: string
    type: 'local'
    command: string
    args: string[]
    credentialHint?: string
    userConfig?: McpUserConfigField[]
  }
}

export const STARTER_MCP_CATALOG: readonly StarterCatalogItem[] = [
  {
    id: 'microsoft-365-entra',
    name: 'Microsoft 365 (Outlook, Calendar, OneDrive)',
    category: 'Productivity & Office',
    execution: 'hub-connector',
    setupSection: 'oauth-connectors',
    oauthPresetProvider: 'microsoft',
    description:
      'Connect each employee under their own Microsoft Entra ID account via OAuth 2.1 + PKCE. Exposes Outlook mail, Calendar, and OneDrive through the hub MCP proxy without tokens ever leaving the hub.',
  },
  {
    id: 'google-workspace-oauth',
    name: 'Google Workspace (Gmail, Drive, Calendar)',
    category: 'Productivity & Office',
    execution: 'hub-connector',
    setupSection: 'oauth-connectors',
    oauthPresetProvider: 'google',
    description:
      'Connect each employee under their own Google account via OAuth 2.1 + PKCE. Exposes Gmail, Google Drive, and Google Calendar tools natively through the hub MCP proxy with approval-gated writes.',
  },
  {
    id: 'github-oauth',
    name: 'GitHub (Hub OAuth Connector)',
    category: 'Developer & Files',
    execution: 'hub-connector',
    setupSection: 'oauth-connectors',
    oauthPresetProvider: 'github',
    description:
      'Connect per-user GitHub accounts via OAuth 2.1 + PKCE for repositories, issues, and pull requests without tokens ever leaving the hub.',
  },
  {
    id: 'slack-oauth',
    name: 'Slack (Channels, Search & Messages)',
    category: 'Productivity & Office',
    execution: 'hub-connector',
    setupSection: 'oauth-connectors',
    oauthPresetProvider: 'slack',
    description:
      'Read channels and search Slack messages through the hub MCP proxy; posting messages always requires explicit in-chat approval.',
  },
  {
    id: 'notion-oauth',
    name: 'Notion (Search & Pages)',
    category: 'Productivity & Office',
    execution: 'hub-connector',
    setupSection: 'oauth-connectors',
    oauthPresetProvider: 'notion',
    description:
      'Search workspace pages, inspect content, and create new Notion pages with per-user OAuth tokens sealed on the hub.',
  },
  {
    id: 'linear-oauth',
    name: 'Linear (Issues & Comments)',
    category: 'Developer & Files',
    execution: 'hub-connector',
    setupSection: 'oauth-connectors',
    oauthPresetProvider: 'linear',
    description:
      'Browse Linear issues and create or comment on issues via GraphQL with hub-enforced write approvals.',
  },
  {
    id: 'activepieces-hub',
    name: 'Activepieces (700+ Apps: Office, Slack, Jira, Google Workspace)',
    category: 'Productivity & Office',
    execution: 'hub-connector',
    setupSection: 'activepieces',
    description:
      'Self-hosted MIT connector hub exposing 700+ business apps (Outlook, Teams, SharePoint, Excel, Word, Slack, Notion, Linear) via the hub MCP proxy with per-user connections and write-action approvals.',
  },
  {
    id: 'filesystem',
    name: 'Filesystem (Local)',
    category: 'Developer & Files',
    execution: 'device-local',
    description:
      'Read, search, and manage local files inside the working directory on each member\'s own device.',
    mcp: {
      slug: 'filesystem',
      type: 'local',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem', '.'],
    },
  },
  {
    id: 'github',
    name: 'GitHub (Device-Local MCP)',
    category: 'Developer & Files',
    execution: 'device-local',
    description:
      'Search repositories, read issues and pull requests, and create branches locally on each member\'s device using their own token.',
    mcp: {
      slug: 'github',
      type: 'local',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      credentialHint: 'Each user sets GITHUB_PERSONAL_ACCESS_TOKEN in Account → Extensions or MCP credentials.',
      userConfig: [
        {
          key: 'GITHUB_PERSONAL_ACCESS_TOKEN',
          targetKey: 'GITHUB_PERSONAL_ACCESS_TOKEN',
          label: 'GitHub Personal Access Token',
          description: 'Fine-grained or classic personal access token for your GitHub account.',
          sensitive: true,
          required: true,
        },
      ],
    },
  },
  {
    id: 'fetch',
    name: 'Fetch (Web to Markdown)',
    category: 'Web & Browser',
    execution: 'device-local',
    description:
      'Fetch web pages and convert HTML to clean Markdown directly from the member\'s device via uvx.',
    mcp: {
      slug: 'fetch',
      type: 'local',
      command: 'uvx',
      args: ['mcp-server-fetch'],
    },
  },
  {
    id: 'playwright',
    name: 'Playwright Browser',
    category: 'Web & Browser',
    execution: 'device-local',
    description:
      'Drive a local Playwright browser from the member\'s device for testing, scraping, and form workflows.',
    mcp: {
      slug: 'playwright',
      type: 'local',
      command: 'npx',
      args: ['-y', '@playwright/mcp@latest'],
    },
  },
  {
    id: 'solidworks-cad-bridge',
    name: 'SolidWorks / CAD Bridge (Device-Local MCP)',
    category: 'CAD & Engineering',
    execution: 'device-local',
    description:
      'Bridge local SolidWorks or parametric CAD installations on an engineering workstation to inspect assemblies, export STEP/STL/3MF geometry, and update driven dimensions via a device-local MCP server.',
    mcp: {
      slug: 'solidworks-cad-bridge',
      type: 'local',
      command: 'uvx',
      args: ['solidworks-mcp-server'],
      credentialHint:
        'Optionally set SOLIDWORKS_INSTALL_DIR and CAD_EXPORT_DIR per engineering workstation in Account → Extensions.',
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
    name: 'Knowledge Graph Memory',
    category: 'Reasoning & Memory',
    execution: 'device-local',
    description:
      'Local entity-and-relation graph memory MCP server stored on the member\'s device.',
    mcp: {
      slug: 'memory',
      type: 'local',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-memory'],
    },
  },
  {
    id: 'sequential-thinking',
    name: 'Sequential Thinking',
    category: 'Reasoning & Memory',
    execution: 'device-local',
    description:
      'Structured step-by-step reasoning and hypothesis revision tool running locally on each device.',
    mcp: {
      slug: 'sequential-thinking',
      type: 'local',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-sequential-thinking'],
    },
  },
]
