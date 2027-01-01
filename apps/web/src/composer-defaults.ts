/** Pure default-selection rules for MCP servers and connected apps in new chats. */
import type { McpServer } from '@morehelm/shared'

/** True when an MCP server runs on the hub and bridges to every device via the connector proxy. */
export function isHubHostedMcp(srv: Pick<McpServer, 'type' | 'hostingMode'>): boolean {
  return srv.type === 'local' && srv.hostingMode === 'hub'
}

/** True when an enabled MCP server can attach to a new chat on the chosen device/harness without failing. */
export function isMcpServerAttachable(
  srv: McpServer,
  { remoteDevice, opencode }: { remoteDevice: boolean; opencode: boolean },
): boolean {
  if (!srv.enabled) return false
  if (isHubHostedMcp(srv)) return true
  return !remoteDevice && opencode && !srv.hubLocalUnavailableReason && srv.deviceScope !== 'selected'
}

/** Enabled MCP server names that should default ON for a new chat on this device/harness. */
export function defaultEnabledMcpNames(
  servers: readonly McpServer[],
  opts: { remoteDevice: boolean; opencode: boolean },
): string[] {
  return servers.filter((srv) => isMcpServerAttachable(srv, opts)).map((srv) => srv.name)
}

/**
 * Merge newly loaded default-on tool selections without re-enabling anything
 * the user explicitly toggled off in the current composer.
 */
export function mergeDefaultSelections(
  current: readonly string[],
  defaults: readonly string[],
  touched: ReadonlySet<string>,
  allowed?: ReadonlySet<string>,
): string[] {
  const next = allowed ? current.filter((item) => allowed.has(item)) : [...current]
  for (const item of defaults) {
    if (!touched.has(item) && !next.includes(item)) next.push(item)
  }
  return next
}
