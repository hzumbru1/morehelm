/** Which tools may be allowed for a whole chat, and which option means "just once". */
import { hubDesktopTool, isPlanModeMutatingTool } from '../acp/acp.js'

/**
 * Strict fail-closed allowlist of actual built-in OpenCode non-network
 * read/search tools eligible for per-chat "Allow for this chat" approval.
 *
 * Intentionally excludes file write/edit, shell/terminal execution, outbound
 * network tools (`webfetch`, `websearch`), desktop control, hub connectors,
 * MCP tools, and guessed/unshipped free tool names that a device's custom
 * OpenCode tool file could claim (see `PLAN_MODE_READ_ONLY_TOOLS` in
 * `src/acp/acp.ts`). The deterministic `mock` harness's `read_file` tool is
 * permitted only when `harness === 'mock'`.
 */
export const CHAT_ALLOWLIST_SAFE_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'grep',
  'glob',
  'list',
  'lsp',
  'todoread',
  'codesearch',
])

/**
 * Fail-closed check for whether a permission request may offer or be added to
 * the per-chat "Allow for this chat" allowlist. Requires `toolNameVerified === true`
 * (sourced from a structured `toolCall.name`, never prose `toolCall.title`).
 */
export function isChatAllowlistEligibleTool(
  toolName: string,
  context: {
    isConnectorApproval?: boolean
    isComputerUse?: boolean
    isBrowserBridge?: boolean
    planMode?: boolean
    harness?: string
    toolNameVerified?: boolean
  } = {},
): boolean {
  if (context.toolNameVerified !== true) return false
  if (
    context.planMode ||
    context.isConnectorApproval ||
    context.isComputerUse ||
    context.isBrowserBridge
  ) {
    return false
  }
  const normalized = toolName.trim().toLowerCase()
  if (!normalized) return false
  if (isPlanModeMutatingTool(normalized)) return false
  if (hubDesktopTool(normalized) !== null) return false
  if (context.harness === 'mock' && normalized === 'read_file') return true
  return CHAT_ALLOWLIST_SAFE_TOOLS.has(normalized)
}

/**
 * Select the single-use allow option from a permission request's option list.
 * Never returns an "always" or deny/reject option.
 */
export function pickAllowOnceOptionId(
  options: readonly { id: string; label: string }[],
): string | null {
  const exactAllowOnce = options.find((opt) => {
    const id = opt.id.trim().toLowerCase()
    return id === 'allow_once' || id === 'allow-once' || id === 'once' || id === 'allow'
  })
  if (exactAllowOnce) return exactAllowOnce.id
  const fallback = options.find((opt) => {
    const id = opt.id.trim().toLowerCase()
    const label = opt.label.trim().toLowerCase()
    const combined = `${id} ${label}`
    if (/(?:always|deny|reject|cancel|never|for_chat|for-chat|all)/.test(combined)) return false
    return /(?:allow|approve|accept|once)/.test(combined)
  })
  return fallback?.id ?? null
}

export function isSingleUseAllowOption(
  optionId: string,
  options: readonly { id: string; label: string }[],
): boolean {
  const match = options.find((opt) => opt.id === optionId)
  if (!match) return false
  const id = match.id.trim().toLowerCase()
  const label = match.label.trim().toLowerCase()
  if (/(?:always|deny|reject|cancel|never)/.test(`${id} ${label}`)) return false
  return /(?:allow|approve|accept|once)/.test(`${id} ${label}`)
}
