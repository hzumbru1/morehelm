/**
 * Unified registry of first-party hub-proxied OAuth 2.1 connector providers.
 *
 * When an org configures an OAuth connector app with a native provider
 * (`microsoft`, `google`, `github`, `slack`, `notion`, `linear`) and leaves
 * `mcp_url` empty, the hub exposes that provider's built-in read and
 * approval-gated write MCP tools directly — raw OAuth tokens never leave
 * the hub.
 */
import {
  isNativeOAuthConnectorProvider,
  type NativeOAuthConnectorProvider,
} from '@overseeker/shared'
import { M365_GRAPH_TOOLS, callM365GraphTool } from '../connector-mcp-proxy.js'
import { googleWorkspaceProvider } from './google.js'
import { githubProvider } from './github.js'
import { slackProvider } from './slack.js'
import { notionProvider } from './notion.js'
import { linearProvider } from './linear.js'
import type {
  NativeConnectorCallContext,
  NativeConnectorProviderModule,
  NativeConnectorToolDefinition,
} from './types.js'

export type {
  NativeConnectorCallContext,
  NativeConnectorProviderModule,
  NativeConnectorToolDefinition,
} from './types.js'
export { GOOGLE_WORKSPACE_TOOLS, callGoogleWorkspaceTool } from './google.js'
export { GITHUB_TOOLS, callGitHubTool } from './github.js'
export { SLACK_TOOLS, callSlackTool } from './slack.js'
export { NOTION_TOOLS, callNotionTool } from './notion.js'
export { LINEAR_TOOLS, callLinearTool } from './linear.js'

const microsoftProvider: NativeConnectorProviderModule = {
  provider: 'microsoft',
  label: 'Microsoft 365',
  tools: M365_GRAPH_TOOLS,
  callTool(ctx, toolName, args) {
    return callM365GraphTool(ctx.accessToken, ctx.tokenType, toolName, args, ctx.fetchFn)
  },
}

const PROVIDERS: Readonly<Record<NativeOAuthConnectorProvider, NativeConnectorProviderModule>> = {
  microsoft: microsoftProvider,
  google: googleWorkspaceProvider,
  github: githubProvider,
  slack: slackProvider,
  notion: notionProvider,
  linear: linearProvider,
}

export function getNativeConnectorProvider(
  provider: string,
): NativeConnectorProviderModule | null {
  if (!isNativeOAuthConnectorProvider(provider)) return null
  return PROVIDERS[provider]
}

export function listNativeConnectorTools(
  provider: string,
): readonly NativeConnectorToolDefinition[] {
  return getNativeConnectorProvider(provider)?.tools ?? []
}

export function findNativeConnectorTool(
  provider: string,
  toolName: string,
): NativeConnectorToolDefinition | null {
  const mod = getNativeConnectorProvider(provider)
  if (!mod) return null
  return mod.tools.find((t) => t.name === toolName) ?? null
}

export async function callNativeConnectorTool(
  provider: string,
  ctx: NativeConnectorCallContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const mod = getNativeConnectorProvider(provider)
  if (!mod) {
    throw new Error(`No native hub connector tools are available for provider "${provider}"`)
  }
  return mod.callTool(ctx, toolName, args)
}
