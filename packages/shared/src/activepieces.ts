/**
 * Native self-hosted Activepieces connector-hub types & read/write classifier.
 *
 * Activepieces runs as an optional self-hosted container (MIT license, $0)
 * exposing 700+ apps (including Microsoft Outlook, Teams, SharePoint, OneDrive,
 * Excel 365, and Word Documents) as MCP tools with built-in OAuth management.
 *
 * Security model:
 * - Org admins configure the workspace's Activepieces base URL (no secrets).
 * - Each user stores their own Activepieces MCP endpoint URL and optional
 *   Bearer token (sealed under INSTANCE_SECRET_KEY, owner-only).
 * - Tool classification is fail-closed: anything not clearly read-only is
 *   classified as `'write'`.
 */

export type ActivepiecesToolAccess = 'read' | 'write'

export interface ActivepiecesOrgConfig {
  enabled: boolean
  baseUrl: string | null
  updatedAt: string | null
}

export interface ActivepiecesDiscoveredTool {
  name: string
  description?: string
  access: ActivepiecesToolAccess
}

export interface ActivepiecesUserConnection {
  configured: boolean
  mcpUrl: string | null
  hasToken: boolean
  lastProbedAt: string | null
  lastProbeError: string | null
  tools: ActivepiecesDiscoveredTool[]
  updatedAt: string | null
}

export interface ActivepiecesStatusResponse {
  orgConfig: ActivepiecesOrgConfig
  connection: ActivepiecesUserConnection
}

export interface ActivepiecesProbeResponse {
  ok: boolean
  probedAt: string
  tools: ActivepiecesDiscoveredTool[]
  readCount: number
  writeCount: number
  error?: string
}

const READ_VERBS = new Set([
  'get',
  'list',
  'find',
  'search',
  'read',
  'fetch',
  'view',
  'describe',
  'lookup',
  'count',
  'check',
  'export',
  'download',
])

const WRITE_VERBS = new Set([
  'create',
  'update',
  'delete',
  'remove',
  'send',
  'post',
  'put',
  'patch',
  'write',
  'append',
  'insert',
  'upload',
  'move',
  'rename',
  'copy',
  'share',
  'invite',
  'archive',
  'reply',
  'forward',
  'publish',
  'execute',
  'run',
  'trigger',
  'modify',
  'edit',
  'set',
  'add',
  'clear',
  'purge',
  'drop',
  'revoke',
  'destroy',
  'disable',
  'reset',
  'cancel',
  'approve',
  'reject',
  'transfer',
  'charge',
  'refund',
  'overwrite',
  'mark',
  'trash',
  'replace',
  'truncate',
  'merge',
  'grant',
  'marked',
  'updated',
  'deleted',
  'sent',
  'upsert',
  'restore',
  'rotate',
  'regenerate',
  'close',
  'reopen',
  'lock',
  'unlock',
  'subscribe',
  'unsubscribe',
  'sync',
  'import',
  'deploy',
  'rollback',
  'enable',
  'activate',
  'deactivate',
  'assign',
  'resolve',
  'save',
  'apply',
  'attach',
  'detach',
  'install',
  'uninstall',
  'flag',
  'tag',
  'notify',
  'invoke',
  'exec',
  'commit',
  'push',
  'fork',
  'clone',
])

/**
 * Compound/conjunction tokens that make a tool name ambiguous (e.g.
 * `get_and_mark_as_read`, `getAndExport`) and must fail closed as `'write'`.
 */
const COMPOUND_AMBIGUOUS_TOKENS = new Set(['and', 'then', 'or', 'also', 'after', 'before', 'plus'])

const WRITE_DESCRIPTION_RE =
  /\b(delet(?:e|es|ed|ing)|remov(?:e|es|ed|ing)|send(?:s|ing)?|sent|modif(?:y|ies|ied|ying)|updat(?:e|es|ed|ing)|creat(?:e|es|ed|ing)|writ(?:e|es|ing)|overwrit(?:e|es|ing)|revok(?:e|es|ed|ing)|destroy(?:s|ed|ing)?|disabl(?:e|es|ed|ing)|enabl(?:e|es|ed|ing)|reset(?:s|ting)?|cancel(?:s|ed|led|ing|ling)?|approv(?:e|es|ed|ing)|reject(?:s|ed|ing)?|transfer(?:s|red|ring)?|charg(?:e|es|ed|ing)|refund(?:s|ed|ing)?|mark(?:s|ed|ing)?|trash(?:es|ed|ing)?|replac(?:e|es|ed|ing)|truncat(?:e|es|ed|ing)|merg(?:e|es|ed|ing)|grant(?:s|ed|ing)?|drop(?:s|ped|ping)?|archiv(?:e|es|ed|ing)|upsert(?:s|ed|ing)?|restor(?:e|es|ed|ing)|rotat(?:e|es|ed|ing)|regenerat(?:e|es|ed|ing)|clos(?:e|es|ed|ing)|reopen(?:s|ed|ing)?|lock(?:s|ed|ing)?|unlock(?:s|ed|ing)?|subscrib(?:e|es|ed|ing)|unsubscrib(?:e|es|ed|ing)|sync(?:s|ed|ing)?|import(?:s|ed|ing)?|deploy(?:s|ed|ing)?|rollbacks?|activat(?:e|es|ed|ing)|deactivat(?:e|es|ed|ing)|assign(?:s|ed|ing)?|resolv(?:e|es|ed|ing)|sav(?:e|es|ing)|appl(?:y|ies|ied|ying)|attach(?:es|ed|ing)?|detach(?:es|ed|ing)?|install(?:s|ed|ing)?|uninstall(?:s|ed|ing)?|flag(?:s|ged|ging)?|tag(?:s|ged|ging)?|notif(?:y|ies|ied|ying)|invok(?:e|es|ed|ing)|exec(?:ut(?:e|es|ed|ing))?|commit(?:s|ted|ting)?|push(?:es|ed|ing)?|fork(?:s|ed|ing)?|clon(?:e|es|ed|ing))\b/

function tokenizeToolName(name: string): string[] {
  return name
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

/**
 * Fail-closed read-vs-write classifier for Activepieces MCP tool names.
 * Any ambiguous, compound, or mutating name is classified as `'write'`.
 * Always inspect the FULL description string (do not pre-truncate before
 * calling this classifier).
 */
export function classifyActivepiecesTool(
  name: string,
  description?: string,
): ActivepiecesToolAccess {
  const tokens = tokenizeToolName(name)
  if (tokens.length === 0) return 'write'

  for (const token of tokens) {
    if (WRITE_VERBS.has(token) || COMPOUND_AMBIGUOUS_TOKENS.has(token)) {
      return 'write'
    }
  }

  // Require the read verb to be at tokens[0], or immediately after a single
  // service prefix noun (tokens[1]) that is not in the write verb list.
  const first = tokens[0]
  const second = tokens[1]
  const isReadPrefix =
    READ_VERBS.has(first) || (second !== undefined && !WRITE_VERBS.has(first) && READ_VERBS.has(second))

  if (isReadPrefix) {
    if (description && WRITE_DESCRIPTION_RE.test(description.toLowerCase())) {
      return 'write'
    }
    return 'read'
  }

  // Fail closed when unknown.
  return 'write'
}
