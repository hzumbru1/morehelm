/**
 * Curated opt-in starter catalog of common MCP servers and connector hubs.
 *
 * Admin-only, opt-in only: nothing in this catalog is ever auto-enabled.
 * - `device-local` entries stage into the workspace MCP allowlist and run
 *   locally on each member's own device (using per-user credentials under
 *   Account -> MCP credentials).
 * - `hub-connector` entries point to Overseeker's built-in Hub-Terminated MCP
 *   Proxy sections (OAuth 2.1 + PKCE Connectors and self-hosted Activepieces)
 *   so raw OAuth/API tokens never leave the hub.
 */
export interface StarterCatalogItem {
  id: string
  name: string
  category: 'Productivity & Office' | 'Developer & Files' | 'Web & Browser' | 'Reasoning & Memory'
  execution: 'device-local' | 'hub-connector'
  description: string
  /** Target section anchor for `hub-connector` items. */
  setupSection?: 'oauth-connectors' | 'activepieces'
  /** Default org MCP allowlist definition for `device-local` items. */
  mcp?: {
    slug: string
    type: 'local'
    command: string
    args: string[]
    credentialHint?: string
  }
}

export const STARTER_MCP_CATALOG: readonly StarterCatalogItem[] = [
  {
    id: 'microsoft-365-entra',
    name: 'Microsoft 365 (Outlook, Calendar, OneDrive)',
    category: 'Productivity & Office',
    execution: 'hub-connector',
    setupSection: 'oauth-connectors',
    description:
      'Connect each employee under their own Microsoft Entra ID account via OAuth 2.1 + PKCE. Exposes Outlook mail, Calendar, and OneDrive through the hub MCP proxy without tokens ever leaving the hub.',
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
    name: 'GitHub',
    category: 'Developer & Files',
    execution: 'device-local',
    description:
      'Search repositories, read issues and pull requests, and create branches locally on each member\'s device using their own token.',
    mcp: {
      slug: 'github',
      type: 'local',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      credentialHint: 'Each user sets GITHUB_PERSONAL_ACCESS_TOKEN in Account → MCP credentials.',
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
