/**
 * Conversation routes: conversation list/create/get/messages.
 * Contract: docs/mvp-spec.md "Chat / ACP".
 *
 * Two isolation layers (schema v25): every query filters on the session's
 * org id — a conversation in another org is indistinguishable from a
 * missing one (404) — and, within the org, a conversation is visible only
 * to its creator and to users the creator shared it with
 * (`conversation_shares`). Sharing is view-only: prompting, settings,
 * archive and restore are creator-only, and a sharee continues by
 * forking onto their own device. Hard delete allows the creator OR an
 * org owner/admin; see the DELETE route.
 */
import { NEXT_PROMPTS_GUIDANCE, stripMemoryFences, trimChars } from '@morehelm/shared'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type {
  ChatAttachment,
  ChatMessage,
  Conversation,
  ConversationApprovalMode,
  HarnessId,
  MessagePart,
  SavedMemoryNotice,
} from '@morehelm/shared'
import type { Db } from '../db.js'
import { newId, nowIso, withTransaction } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  requireSession,
  sendError,
} from '../tenancy.js'
import { assertProjectAccess, findProjectAccess } from '../project-access.js'
import { assertAgentAllowed, loadDeviceForUse } from '../device-access.js'
import {
  SWITCH_AGENT_NOTE,
  buildHistoryHandover,
  clearHandoffWatermarks,
  historyBudget,
  readHandoffWatermark,
} from '../history-handover.js'
import { MAX_QUEUE_HOLD_REASON_LENGTH, setConversationQueueHold } from '../offline-queue.js'
import { checkOpenTerminalAgentHealth } from '../device/agent-health.js'
import {
  OPEN_TERMINAL_NOT_IMPLEMENTED,
  listOpenTerminalFiles,
  parseOpenTerminalConfig,
  type OpenTerminalConfig,
  OpenTerminalRequestError,
} from '../device/open-terminal.js'
import { detectOpenTerminalIsWindows } from '../device/remote-scan.js'
import { addWorktree, listing, openTerminalGitHost, removeWorktree } from '../device/git-worktree.js'
import { localGitHost } from '../device/git-local.js'
import { isMockHarnessEnabled, MOCK_HARNESS_DISABLED } from '../harness.js'
import { parseCommands, terminalInput } from '../project-commands.js'
import { requireProjectRow } from './projects.js'
import {
  OWNER_AGENTS,
  firstConcreteAllowedModel,
  isModelAllowedByPolicy,
  isOwnerAgent,
} from '@morehelm/shared'
import {
  ensureDeviceWorkspaceDir,
  ensureLocalWorkspaceDir,
  resolveAndAssertLocalWorkspaceCwd,
} from '../default-workspace.js'
import type { RunRegistry } from '../runs.js'
import type { WorktreeSetupStore } from '../git/worktree-setup-status.js'
import type { AcpSessionPool } from '../acp/session-pool.js'
import { parseModelRef } from '../providers.js'
import { withDefaultModel } from './default-models.js'
import {
  currentMcpServerConsents,
  isMcpServerName,
  parseStoredMcpConsents,
  type McpServerConsent,
} from '../mcp.js'
import { getOrgGovernancePolicy } from '../org-governance.js'
import {
  interruptComputerUseForPlanMode,
  revokeComputerUseGrantsForConversation,
} from '../computer-use.js'
import {
  interruptBrowserBridgeForPlanMode,
  revokeBrowserBridgeForConversation,
} from '../browser-bridge.js'
import { revokeCadMcpGrantsForConversation } from '../cad-mcp.js'
import {
  parseConversationEnabledConnectors,
  parseStoredEnabledConnectors,
  revokeConnectorGrantsForConversation,
} from '../connector-mcp-proxy.js'
import {
  acquireConversationWorkHold,
  hasConversationWorkHold,
  isColdArchiving,
  thawConversation,
  waitForColdArchive,
} from '../conversation-cold-archive.js'
import {
  decodeMessageParts,
  decodeSavedMemories,
  decodeSuggestedPrompts,
  encodeMessageParts,
  redactReplyForSharee,
} from '../message-parts.js'
import { materializeRichArtifacts } from '../rich-artifacts.js'
import { materializeUserMemories } from '../memories.js'
import {
  effectiveDeviceSandboxMode,
  parseConversationApprovalMode,
  storedApprovalMode,
} from '../sandbox-policy.js'

export const CONVERSATION_HARNESSES: readonly HarnessId[] = [
  'mock',
  'opencode',
  'claude',
  'codex',
  'gemini',
]

const MAX_TITLE_LENGTH = 200
/** Longest working directory accepted (the device resolves it; this only bounds the request). */
export const MAX_CWD_LENGTH = 1024
const WORKTREE_SETUP_IN_PROGRESS_REASON = 'worktree setup in progress'
const WORKTREE_SETUP_FAILED_PREFIX = 'worktree setup failed:'

function isWorktreeSetupHoldReason(reason: string | null | undefined): boolean {
  return (
    typeof reason === 'string' &&
    (reason === WORKTREE_SETUP_IN_PROGRESS_REASON ||
      reason.startsWith(WORKTREE_SETUP_FAILED_PREFIX))
  )
}

export interface ConversationRow {
  id: string
  org_id: string
  user_id: string
  device_id: string
  harness: HarnessId
  /** ACP model value (`<provider>/<model>`), or null for the device default. */
  model: string | null
  /** Working directory on the device, or null for the legacy default (see below). */
  cwd: string | null
  /** Plan mode (1) or normal mode (0); see docs/cowork-ux.md. */
  plan_mode: number
  /** Agent computer use (1) or off (0). */
  computer_use?: number
  /** Chrome browser extension bridge (1) or off (0). */
  browser_bridge?: number
  /** Optional JSON array of target-bound MCP consents (#42); NULL = no choice stored. */
  enabled_mcp_servers_json?: string | null
  /** Optional JSON array of opted-in hub connector keys (`activepieces`, `oauth:<appId>`). */
  enabled_connectors_json?: string | null
  /** Project the conversation belongs to, or null when ungrouped (see docs/projects.md). */
  project_id: string | null
  title: string
  created_at: string
  updated_at: string
  /**
   * When the conversation was archived (schema v24), or null while it is
   * active. Archived conversations are hidden from the default list,
   * refuse new prompts, and can be restored or deleted; see
   * docs/cowork-ux.md "Archiving and deleting conversations".
   */
  archived_at: string | null
  /** When the conversation was pinned/starred by its creator (schema v58), or null when unpinned. */
  pinned_at?: string | null
  /**
   * When retention cold-archived the conversation (schema v42), or
   * null/absent while it's hot. A cold chat's payload is compressed in
   * `conversation_cold_archives`; the loaders below thaw it before
   * returning, so most callers never see this set. The list route reads
   * rows directly and does see it, which is what puts the compressed
   * badge in the UI.
   */
  cold_archived_at?: string | null
  steering_note?: string | null
  steering_note_budget_tokens?: number | null
  /** Active branch leaf message id (schema v55), or null for empty / legacy linear chats. */
  active_leaf_message_id?: string | null
  /** Tool approval mode for this conversation (schema v56). */
  approval_mode?: ConversationApprovalMode | null
  /** 1 when the conversation's queue is held (e.g. pending/failed worktree setup, schema v71). */
  queue_held?: number
  /** Human-readable reason the queue is held (schema v71). */
  queue_held_reason?: string | null
}

/** Columns of {@link ConversationRow}, in select order. */
const CONVERSATION_SELECT = `id, org_id, user_id, device_id, harness, model, cwd, plan_mode, computer_use, browser_bridge, enabled_mcp_servers_json, enabled_connectors_json, project_id, title, created_at, updated_at, archived_at, pinned_at, cold_archived_at, steering_note, steering_note_budget_tokens, active_leaf_message_id, approval_mode, queue_held, queue_held_reason`

export interface MessageRow {
  id: string
  conversation_id: string
  role: ChatMessage['role']
  content: string
  tool_name: string | null
  /** JSON array of ChatAttachment metadata, or NULL for no attachments. */
  attachments_json: string | null
  /** 1 when a checkpoint rewind undid the run this message belongs to. */
  rewound: number
  /** 1 when hidden from model context (creator-only toggle). */
  hidden_from_context?: number
  /** Parent message id in the conversation tree (schema v55); NULL for root or legacy linear rows. */
  parent_message_id?: string | null
  /** Stored reply timeline (schema v60); present only when read with `withParts`. */
  parts_json?: string | null
  created_at: string
}

/** Default placeholder title replaced automatically on the first prompt. */
export const DEFAULT_CONVERSATION_TITLE = 'New conversation'

/**
 * Derive a clean, concise conversation title from the first user prompt (or
 * attachment filename). Strips leading `/command` or `@mention` prefixes when
 * body text follows, collapses whitespace and markdown symbols, and truncates
 * cleanly on a word boundary to at most 60 characters.
 */
export function deriveConversationTitleFromPrompt(
  rawText: string,
  fallbackFilename?: string,
): string | null {
  let cleaned = rawText
    .replace(/\r\n?/g, '\n')
    .replace(/```[\s\S]*?```/g, ' ')
    .trim()
  // If a prompt starts with a slash command or @mention followed by actual prose,
  // drop the leading tag so the title reads naturally.
  const withoutPrefix = cleaned.replace(/^(?:[/@][a-zA-Z0-9._-]+\s+)+/, '').trim()
  if (withoutPrefix.length >= 6) cleaned = withoutPrefix
  cleaned = cleaned
    .replace(/^[#>*\-\s]+/, '')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) {
    const fname = fallbackFilename?.trim()
    if (!fname) return null
    cleaned = fname
  }
  return clipAutoTitle(cleaned)
}

function clipAutoTitle(cleaned: string): string {
  const MAX_AUTO_LEN = 60
  if (cleaned.length <= MAX_AUTO_LEN) return cleaned
  const slice = cleaned.slice(0, MAX_AUTO_LEN - 1)
  const lastSpace = slice.lastIndexOf(' ')
  const cut = lastSpace >= 24 ? slice.slice(0, lastSpace) : slice
  return `${cut.replace(/[.,;:!?-]+$/, '').trim()}…`
}

/** Asks the answering model for the title; see {@link sanitizeModelTitle}. */
export const CHAT_TITLE_GUIDANCE =
  '[MoreHelm chat title: at the very end of this reply, append a ```chat-title fence holding one line that names this chat: 3 to 6 words of plain text, in the language of the user, with no emoji, quotes or Markdown. Do not mention it.]'

export { NEXT_PROMPTS_GUIDANCE }

/**
 * A title the model wrote, safe to show as a chat name: the first line, without
 * emoji, quotes, Markdown marks or invisible characters. Null when nothing is left.
 */
export function sanitizeModelTitle(lines: readonly string[]): string | null {
  const cleaned = (lines.find((line) => line.trim()) ?? '')
    .slice(0, 500)
    .replace(/\p{RI}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic})*/gu, '')
    // The two joiners stay: Persian and Indic words need them.
    .replace(/\p{Cc}/gu, ' ')
    .replace(/(?![\u200C\u200D])[\p{DI}\p{Cf}]/gu, '')
    .replace(/[*`~"“”„«»「」『』]+/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^[#>_'‘’\- ]+/, '')
    .replace(/^title\s*:\s*/i, '')
    .replace(/^['‘’_ ]+|['‘’_.,;:!?\- ]+$/g, '')
  return /[\p{L}\p{N}]/u.test(cleaned) ? clipAutoTitle(cleaned) : null
}

function parseConversationTitle(value: unknown): string {
  if (typeof value !== 'string') {
    throw new BadRequestError('title must be a non-empty string')
  }
  const trimmed = value.replace(/\s+/g, ' ').trim()
  if (trimmed.length === 0) {
    throw new BadRequestError('title must not be empty')
  }
  if (trimmed.length > MAX_TITLE_LENGTH) {
    throw new BadRequestError(`title must be ${MAX_TITLE_LENGTH} characters or fewer`)
  }
  return trimmed
}

export function rowToConversation(row: ConversationRow): Conversation {
  const conversation: Conversation = {
    id: row.id,
    orgId: row.org_id,
    userId: row.user_id,
    deviceId: row.device_id,
    harness: row.harness,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
  if (row.model) conversation.model = row.model
  if (row.cwd) conversation.cwd = row.cwd
  if (row.plan_mode === 1) conversation.planMode = true
  if (row.computer_use === 1) conversation.computerUse = true
  if (row.browser_bridge === 1) conversation.browserBridge = true
  const enabledMcps = parseStoredEnabledMcpServers(row.enabled_mcp_servers_json)
  if (enabledMcps !== null) conversation.enabledMcpServers = enabledMcps
  const enabledConnectors = parseStoredEnabledConnectors(row.enabled_connectors_json)
  if (enabledConnectors.length > 0) conversation.enabledConnectors = enabledConnectors
  if (row.project_id) conversation.projectId = row.project_id
  conversation.pinnedAt = row.pinned_at ?? null
  if (row.archived_at) conversation.archivedAt = row.archived_at
  if (row.cold_archived_at) conversation.coldArchivedAt = row.cold_archived_at
  conversation.approvalMode = storedApprovalMode(row.approval_mode)
  if (Number(row.queue_held) === 1) {
    conversation.queueHeld = true
    if (row.queue_held_reason) conversation.queueHeldReason = row.queue_held_reason
  }
  return conversation
}

export function rowToMessage(row: MessageRow): ChatMessage {
  const message: ChatMessage = {
    id: row.id,
    conversationId: row.conversation_id,
    role: row.role,
    content: row.content,
    createdAt: row.created_at,
  }
  if (row.tool_name) message.toolName = row.tool_name
  if (row.rewound === 1) message.rewound = true
  if (row.parent_message_id) message.parentMessageId = row.parent_message_id
  const attachments = parseMessageAttachments(row.attachments_json)
  if (attachments) message.attachments = attachments
  return message
}

/** In-memory representation of a conversation's message tree (or legacy linear chain). */
export interface ResolvedMessageTree {
  ordered: MessageRow[]
  byId: Map<string, MessageRow>
  orderedIndexById: Map<string, number>
  /** Normalized parent id for every message (`null` for root messages). */
  parentById: Map<string, string | null>
  /** Children grouped by parent id (`null` = root siblings), in creation order. */
  childrenByParent: Map<string | null, MessageRow[]>
  /** Active branch path from root to active leaf. */
  activePath: MessageRow[]
  /** Active leaf message id, or null when the conversation has no messages. */
  activeLeafId: string | null
  /** True when all rows have NULL parent_message_id and active_leaf_message_id is unset. */
  isLegacyLinear: boolean
}

/**
 * Resolve a conversation's stored message rows into a tree and compute the
 * active branch path.
 *
 * Legacy compatibility (schema v55): when every row has `parent_message_id`
 * unset and `activeLeafMessageId` is null/invalid, the rows are treated as a
 * single linear chain in `created_at` (insertion) order so pre-v55
 * conversations render and behave identically.
 */
export function resolveMessageTree(
  rows: readonly MessageRow[],
  activeLeafMessageId?: string | null,
): ResolvedMessageTree {
  // Stable sort by created_at so equal-millisecond rows keep their SQL ctid order.
  const ordered = [...rows].sort((a, b) =>
    a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0,
  )
  const byId = new Map<string, MessageRow>()
  const orderedIndexById = new Map<string, number>()
  const parentById = new Map<string, string | null>()
  const childrenByParent = new Map<string | null, MessageRow[]>()

  for (let i = 0; i < ordered.length; i += 1) {
    const row = ordered[i]!
    byId.set(row.id, row)
    orderedIndexById.set(row.id, i)
  }

  if (ordered.length === 0) {
    return {
      ordered,
      byId,
      orderedIndexById,
      parentById,
      childrenByParent,
      activePath: [],
      activeLeafId: null,
      isLegacyLinear: false,
    }
  }

  const pushChild = (parentId: string | null, row: MessageRow) => {
    const list = childrenByParent.get(parentId)
    if (list) list.push(row)
    else childrenByParent.set(parentId, [row])
  }

  const hasAnyParent = ordered.some(
    (row) => typeof row.parent_message_id === 'string' && row.parent_message_id.length > 0,
  )
  const hasValidActiveLeaf =
    typeof activeLeafMessageId === 'string' && activeLeafMessageId.length > 0 && byId.has(activeLeafMessageId)
  const isLegacyLinear = !hasAnyParent && !hasValidActiveLeaf

  if (isLegacyLinear) {
    for (let i = 0; i < ordered.length; i += 1) {
      const row = ordered[i]!
      const parentId = i === 0 ? null : ordered[i - 1]!.id
      parentById.set(row.id, parentId)
      pushChild(parentId, row)
    }
    const activeLeafId = ordered[ordered.length - 1]!.id
    return {
      ordered,
      byId,
      orderedIndexById,
      parentById,
      childrenByParent,
      activePath: ordered,
      activeLeafId,
      isLegacyLinear: true,
    }
  }

  for (const row of ordered) {
    const rawParent =
      typeof row.parent_message_id === 'string' && row.parent_message_id.length > 0
        ? row.parent_message_id
        : null
    const parentId = rawParent && rawParent !== row.id && byId.has(rawParent) ? rawParent : null
    parentById.set(row.id, parentId)
    pushChild(parentId, row)
  }

  const seedId = hasValidActiveLeaf ? activeLeafMessageId! : ordered[ordered.length - 1]!.id
  const activeLeafId = findLatestLeafInSubtree(childrenByParent, orderedIndexById, seedId)

  const reversedPath: MessageRow[] = []
  const visited = new Set<string>()
  let cursor: string | null = activeLeafId
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor)
    const node = byId.get(cursor)
    if (!node) break
    reversedPath.push(node)
    cursor = parentById.get(cursor) ?? null
  }
  reversedPath.reverse()

  return {
    ordered,
    byId,
    orderedIndexById,
    parentById,
    childrenByParent,
    activePath: reversedPath,
    activeLeafId,
    isLegacyLinear: false,
  }
}

/**
 * Find the most recently created leaf reachable from `startId` (or `startId`
 * itself when it has no children). Used when switching branches so selecting a
 * sibling resumes at the latest reply in that branch.
 */
export function findLatestLeafInSubtree(
  childrenByParent: Map<string | null, MessageRow[]>,
  orderedIndexById: Map<string, number>,
  startId: string,
): string {
  const visited = new Set<string>()
  const queue: string[] = [startId]
  let bestLeafId = startId
  let bestLeafIdx = -1

  while (queue.length > 0) {
    const current = queue.shift()!
    if (visited.has(current)) continue
    visited.add(current)
    const children = (childrenByParent.get(current) ?? []).filter((c) => !visited.has(c.id))
    if (children.length === 0) {
      const idx = orderedIndexById.get(current) ?? -1
      if (idx >= bestLeafIdx) {
        bestLeafIdx = idx
        bestLeafId = current
      }
    } else {
      for (const child of children) queue.push(child.id)
    }
  }
  return bestLeafId
}

/** Collect all ancestor messages of `startParentId` (inclusive), ordered root-to-parent. */
export function collectAncestorMessages(
  tree: ResolvedMessageTree,
  startParentId: string | null,
): MessageRow[] {
  const reversed: MessageRow[] = []
  const visited = new Set<string>()
  let cursor = startParentId
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor)
    const node = tree.byId.get(cursor)
    if (!node) break
    reversed.push(node)
    cursor = tree.parentById.get(cursor) ?? null
  }
  reversed.reverse()
  return reversed
}

/** Collect `targetId` and every descendant beneath it in creation order. */
export function collectSubtreeMessageIds(
  tree: ResolvedMessageTree,
  targetId: string,
): string[] {
  if (!tree.byId.has(targetId)) return []
  const inSubtree = new Set<string>()
  const stack: string[] = [targetId]
  while (stack.length > 0) {
    const current = stack.pop()!
    if (inSubtree.has(current)) continue
    inSubtree.add(current)
    const children = tree.childrenByParent.get(current) ?? []
    for (const child of children) stack.push(child.id)
  }
  return tree.ordered.filter((row) => inSubtree.has(row.id)).map((row) => row.id)
}

/**
 * Convert a resolved message tree's active path into API `ChatMessage` entries,
 * attaching `branchIndex`, `branchCount`, and `siblingMessageIds` to every
 * message that has sibling branches sharing the same parent.
 */
export function toBranchChatMessages(
  tree: ResolvedMessageTree,
  options: { isCreator: boolean },
): ChatMessage[] {
  return tree.activePath
    .filter((row) => options.isCreator || Number(row.hidden_from_context) !== 1)
    .map((row) => {
      const message = rowToMessage(row)
      const parts = decodeMessageParts(row.parts_json, row.content)
      if (parts) message.parts = parts
      if (options.isCreator && row.role === 'assistant') {
        const suggestedPrompts = decodeSuggestedPrompts(row.parts_json)
        if (suggestedPrompts) message.suggestedPrompts = suggestedPrompts
        const savedMemories = decodeSavedMemories(row.parts_json)
        if (savedMemories) message.savedMemories = savedMemories
      }
      if (!options.isCreator && row.role === 'assistant') {
        Object.assign(message, redactReplyForSharee(row.content, parts))
      }
      const parentKey = tree.parentById.get(row.id) ?? null
      const siblings = (tree.childrenByParent.get(parentKey) ?? []).filter(
        (sibling) => options.isCreator || Number(sibling.hidden_from_context) !== 1,
      )
      if (siblings.length > 1) {
        const siblingIds = siblings.map((sibling) => sibling.id)
        const branchIndex = siblingIds.indexOf(row.id)
        if (branchIndex >= 0) {
          message.branchIndex = branchIndex
          message.branchCount = siblingIds.length
          message.siblingMessageIds = siblingIds
        }
      }
      return options.isCreator
        ? { ...message, hiddenFromContext: Number(row.hidden_from_context) === 1 }
        : message
    })
}

/**
 * Materialize explicit `parent_message_id` links and `active_leaf_message_id`
 * for a legacy pre-v55 linear conversation right before mutating its tree
 * (branching, selecting branches, or appending a new branched turn).
 *
 * Without materialization, branching on the root message (`m[0]`) would create
 * a sibling with `parent_message_id = NULL` that collides with `m[1..n]` whose
 * legacy `parent_message_id` was also NULL.
 */
export async function materializeLegacyChainIfNeeded(
  db: Db,
  orgId: string,
  conversationId: string,
): Promise<{ rows: MessageRow[]; activeLeafMessageId: string | null }> {
  const conv = await db.get<{ active_leaf_message_id: string | null }>(
    'SELECT active_leaf_message_id FROM conversations WHERE id = $1 AND org_id = $2',
    [conversationId, orgId],
  )
  const rows = await listMessageRows(db, conversationId)
  if (rows.length === 0) {
    return { rows, activeLeafMessageId: null }
  }
  const hasAnyParent = rows.some(
    (row) => typeof row.parent_message_id === 'string' && row.parent_message_id.length > 0,
  )
  if (!conv?.active_leaf_message_id && !hasAnyParent) {
    for (let i = 1; i < rows.length; i += 1) {
      const prevId = rows[i - 1]!.id
      const current = rows[i]!
      await db.run(
        'UPDATE messages SET parent_message_id = $1 WHERE conversation_id = $2 AND id = $3',
        [prevId, conversationId, current.id],
      )
      current.parent_message_id = prevId
    }
    const leafId = rows[rows.length - 1]!.id
    await db.run(
      'UPDATE conversations SET active_leaf_message_id = $1 WHERE id = $2 AND org_id = $3',
      [leafId, conversationId, orgId],
    )
    return { rows, activeLeafMessageId: leafId }
  }
  const tree = resolveMessageTree(rows, conv?.active_leaf_message_id ?? null)
  if (tree.activeLeafId && conv?.active_leaf_message_id !== tree.activeLeafId) {
    await db.run(
      'UPDATE conversations SET active_leaf_message_id = $1 WHERE id = $2 AND org_id = $3',
      [tree.activeLeafId, conversationId, orgId],
    )
  }
  return { rows, activeLeafMessageId: tree.activeLeafId }
}

/**
 * Parse a message's stored attachments metadata. A corrupt value is treated
 * as "no attachments" (the bytes still live in `chat_attachments`) rather
 * than failing the whole message list.
 */
function parseMessageAttachments(value: string | null | undefined): ChatAttachment[] | null {
  if (!value) return null
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed)) return null
    const attachments: ChatAttachment[] = []
    for (const entry of parsed) {
      if (
        entry !== null &&
        typeof entry === 'object' &&
        typeof (entry as Record<string, unknown>).id === 'string' &&
        typeof (entry as Record<string, unknown>).filename === 'string' &&
        typeof (entry as Record<string, unknown>).mimeType === 'string' &&
        typeof (entry as Record<string, unknown>).sizeBytes === 'number' &&
        typeof (entry as Record<string, unknown>).createdAt === 'string'
      ) {
        attachments.push(entry as unknown as ChatAttachment)
      }
    }
    return attachments.length > 0 ? attachments : null
  } catch {
    return null
  }
}

/** Org-scoped lookup; returns null instead of leaking another org's row. */
export async function findConversationRow(
  db: Db,
  orgId: string,
  conversationId: string,
): Promise<ConversationRow | null> {
  const row = await db.get<ConversationRow>(
    `SELECT ${CONVERSATION_SELECT}
       FROM conversations
      WHERE id = $1 AND org_id = $2`,
    [conversationId, orgId],
  )
  return row ?? null
}

/** Org-scoped lookup that throws NotFoundError when absent. */
export async function requireConversationRow(
  db: Db,
  orgId: string,
  conversationId: string,
): Promise<ConversationRow> {
  const row = await findConversationRow(db, orgId, conversationId)
  if (!row) throw new NotFoundError('conversation not found')
  return row
}

/**
 * Thaw a loaded row if retention has it cold, waiting out an archival
 * that's still in flight first — otherwise a chat read a moment before
 * the archival committed would look hot while its payload was already
 * on its way into the archive. Returns a freshly read row, or null if
 * the conversation went away in the meantime.
 */
async function thawLoadedConversation(
  db: Db,
  orgId: string,
  row: ConversationRow,
  reload: () => Promise<ConversationRow | null>,
): Promise<ConversationRow | null> {
  let current: ConversationRow | null = row
  if (isColdArchiving(current.id)) {
    await waitForColdArchive(current.id)
    current = await reload()
    if (!current) return null
  }
  if (!current.cold_archived_at) return current
  await thawConversation(db, orgId, current.id)
  return reload()
}

/**
 * Visibility-scoped lookup (schema v25): the conversation when the user
 * created it or it is shared with them, else null. A conversation the
 * user cannot see is indistinguishable from a missing one.
 *
 * Touching an individual conversation thaws it if retention has it
 * cold (#74), which is what makes opening a compressed chat — or
 * exporting, forking, attaching to, or prompting it — just work.
 * `thaw: false` is for callers that only ask "may this user see it?",
 * like artifact visibility: looking at an artifact shouldn't decompress
 * the chat that produced it.
 */
export async function findVisibleConversationRow(
  db: Db,
  orgId: string,
  userId: string,
  conversationId: string,
  options: { thaw?: boolean } = {},
): Promise<ConversationRow | null> {
  const read = async (): Promise<ConversationRow | null> => {
    const row = await db.get<ConversationRow>(
      `SELECT ${CONVERSATION_SELECT}
         FROM conversations c
        WHERE c.id = $1 AND c.org_id = $2
          AND (c.user_id = $3 OR EXISTS (
                SELECT 1 FROM conversation_shares s
                 WHERE s.conversation_id = c.id AND s.shared_with_user_id = $3))`,
      [conversationId, orgId, userId],
    )
    return row ?? null
  }
  const row = await read()
  if (!row || options.thaw === false) return row
  return thawLoadedConversation(db, orgId, row, read)
}

/** Visibility-scoped lookup that throws NotFoundError when not visible. */
export async function requireVisibleConversationRow(
  db: Db,
  orgId: string,
  userId: string,
  conversationId: string,
): Promise<ConversationRow> {
  const row = await findVisibleConversationRow(db, orgId, userId, conversationId)
  if (!row) throw new NotFoundError('conversation not found')
  return row
}

/** True when the conversation is shared with the user (not created by them). */
export async function isConversationSharedWith(
  db: Db,
  conversationId: string,
  userId: string,
): Promise<boolean> {
  const row = await db.get<{ present: number }>(
    'SELECT 1 AS present FROM conversation_shares WHERE conversation_id = $1 AND shared_with_user_id = $2',
    [conversationId, userId],
  )
  return row !== null && row !== undefined
}

/** User ids a conversation is shared with, oldest share first. */
export async function listConversationShareUserIds(
  db: Db,
  conversationId: string,
): Promise<string[]> {
  const rows = await db.all<{ shared_with_user_id: string }>(
    'SELECT shared_with_user_id FROM conversation_shares WHERE conversation_id = $1 ORDER BY created_at ASC, shared_with_user_id ASC',
    [conversationId],
  )
  return rows.map((r) => r.shared_with_user_id)
}

/**
 * Load a conversation for a creator-only write (settings, archive,
 * restore, share management). A sharee gets a 403 that names the
 * read-only rule; anyone else gets the same 404 as a missing
 * conversation, so the write surface does not advertise its existence.
 */
export async function requireCreatorConversationRow(
  db: Db,
  orgId: string,
  userId: string,
  conversationId: string,
): Promise<ConversationRow> {
  const row = await findConversationRow(db, orgId, conversationId)
  if (!row) throw new NotFoundError('conversation not found')
  if (row.user_id === userId) {
    // Permission first, thaw second: a stranger probing ids shouldn't
    // be able to make the hub decompress chats they can't see.
    const thawed = await thawLoadedConversation(db, orgId, row, () =>
      findConversationRow(db, orgId, conversationId),
    )
    if (!thawed) throw new NotFoundError('conversation not found')
    return thawed
  }
  if (await isConversationSharedWith(db, row.id, userId)) {
    throw new ForbiddenError(
      'this conversation is shared with you read-only; only its creator can change it',
    )
  }
  throw new NotFoundError('conversation not found')
}

export async function listMessageRows(db: Db, conversationId: string): Promise<MessageRow[]> {
  return db.all<MessageRow>(
    `SELECT id, conversation_id, role, content, tool_name, attachments_json, rewound, hidden_from_context, parent_message_id, created_at
       FROM messages
      WHERE conversation_id = $1
      ORDER BY created_at ASC, ctid ASC`,
    [conversationId],
  )
}

/**
 * {@link listMessageRows} plus the stored reply timelines. Separate because
 * those can be large and only the transcript view and forks need them. The
 * raw rows are the owner's copy: redact before showing them to a sharee.
 */
export async function listMessageRowsWithParts(db: Db, conversationId: string): Promise<MessageRow[]> {
  return db.all<MessageRow>(
    `SELECT id, conversation_id, role, content, tool_name, attachments_json, rewound, hidden_from_context, parent_message_id, parts_json, created_at
       FROM messages
      WHERE conversation_id = $1
      ORDER BY created_at ASC, ctid ASC`,
    [conversationId],
  )
}

export async function insertMessage(
  db: Db,
  input: {
    conversationId: string
    role: ChatMessage['role']
    content: string
    toolName?: string | null
    /** Attachment metadata stored on the message (never the bytes). */
    attachments?: ChatAttachment[] | null
    /** Parent message id in the conversation tree (null for root). */
    parentMessageId?: string | null
    /** Ordered timeline of an assistant reply; stored capped (see message-parts.ts). */
    parts?: readonly MessagePart[]
    /** Optional follow-up prompt suggestions stored inside `parts_json` (no DB schema bump). */
    suggestedPrompts?: readonly string[]
    createdAt?: string
    /** False for scheduled tasks and research, which run without the person: no memories are suggested. */
    suggestMemories?: boolean
    /** Optional raw user prompt text for deterministic user-turn durable-fact extraction. */
    userPromptText?: string
  },
): Promise<ChatMessage> {
  const message: ChatMessage = {
    id: newId(),
    conversationId: input.conversationId,
    role: input.role,
    content: input.content,
    createdAt: input.createdAt ?? nowIso(),
  }
  if (input.toolName) message.toolName = input.toolName
  if (input.parentMessageId) message.parentMessageId = input.parentMessageId
  if (input.attachments && input.attachments.length > 0) {
    message.attachments = input.attachments
  }
  let savedMemories: SavedMemoryNotice[] | undefined
  // Before the reply, so a browser that sees the reply also finds its saved/suggested memories.
  if (message.role === 'assistant' && input.suggestMemories !== false) {
    try {
      const materialized = await materializeUserMemories(db, {
        conversationId: message.conversationId,
        content: message.content,
        ...(input.userPromptText ? { userContent: input.userPromptText } : {}),
      })
      if (materialized.length > 0) {
        savedMemories = materialized.map((m) => ({
          id: m.id,
          content: m.content,
          category: m.category,
          enabled: m.enabled,
          ...(m.updated ? { updated: true } : {}),
        }))
        message.savedMemories = savedMemories
      }
    } catch (err) {
      console.error('[memories] failed to materialize user memories for message', message.id, err)
    }
  }
  await db.run(
    `INSERT INTO messages (id, conversation_id, role, content, tool_name, attachments_json, parent_message_id, parts_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      message.id,
      message.conversationId,
      message.role,
      message.content,
      message.toolName ?? null,
      message.attachments ? JSON.stringify(message.attachments) : null,
      input.parentMessageId ?? null,
      encodeMessageParts(input.parts, message.content, {
        suggestedPrompts: input.suggestedPrompts,
        savedMemories,
      }),
      message.createdAt,
    ],
  )
  // Rich artifacts (docs/artifacts.md): a finished assistant message's
  // document/sheet/slides fences become stored, versioned artifacts.
  // Best-effort by design — a materialization failure must never lose
  // the chat message itself — but never silent: failures are logged.
  if (message.role === 'assistant') {
    try {
      await materializeRichArtifacts(db, {
        conversationId: message.conversationId,
        messageId: message.id,
        content: message.content,
      })
    } catch (err) {
      console.error('[artifacts] failed to materialize rich artifacts for message', message.id, err)
    }
  }
  return message
}

/** Who a conversation is created for (the session user, or a scheduled task's owner). */
export interface ConversationActor {
  orgId: string
  userId: string
}

/**
 * Create a conversation from an already-parsed request body — the single
 * path the POST route and the scheduled-task scheduler both use, so a
 * scheduled fire's fresh conversation gets exactly the interactive
 * validation: owner-scoped device lookup (404 for another member's
 * device, 409 when it is disconnected), harness gating, model/cwd/
 * plan-mode/project validation, the open-terminal agent health gate, and
 * the device-side cwd existence check. Throws the same HttpErrors the
 * route renders. `ip` is the client IP for the audit row (null for a
 * scheduled fire — there is no client).
 */
export async function createConversation(
  db: Db,
  actor: ConversationActor,
  body: Record<string, unknown>,
  ip: string | null,
): Promise<Conversation> {
  const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : ''
  if (!deviceId) throw new BadRequestError('deviceId is required')
  // Per-user device isolation: a conversation can only be created on a
  // device the actor owns (the scheduler and the queue drain pass the
  // conversation creator as the actor, so their entries keep working
  // against their own devices only).
  const device = await loadDeviceForUse(db, actor.orgId, actor.userId, deviceId, 'full')

  const harness = typeof body.harness === 'string' ? body.harness.trim() : ''
  if (!CONVERSATION_HARNESSES.includes(harness as HarnessId)) {
    throw new BadRequestError(`harness must be one of: ${CONVERSATION_HARNESSES.join(', ')}`)
  }
  if (harness === 'mock' && !isMockHarnessEnabled()) {
    throw new BadRequestError(MOCK_HARNESS_DISABLED)
  }

  assertAgentAllowed(device, actor.userId, harness)

  // Optional model for the conversation's agent sessions, as the ACP
  // model value (`<provider>/<model>`). Only the shape is validated
  // here; whether the device offers it is checked when a run starts, so
  // a model list fetched earlier cannot go stale between create and run.
  let model = parseConversationModel(body.model, harness)

  // Optional plan mode for the conversation's agent sessions. Only a
  // boolean is accepted; anything else is a 400 (see
  // parseConversationPlanMode). Defaults to normal mode.
  const planMode = parseConversationPlanMode(body.planMode)
  const approvalMode: ConversationApprovalMode =
    body.approvalMode === undefined ? 'ask' : parseConversationApprovalMode(body.approvalMode)
  const computerUse = parseConversationComputerUse(body.computerUse)
  const browserBridge = parseConversationBrowserBridge(body.browserBridge)
  if (computerUse && device.kind !== 'open-terminal') {
    throw new BadRequestError('computer use is only supported on open-terminal devices')
  }
  const governance = await getOrgGovernancePolicy(db, actor.orgId)
  if (computerUse && !governance.allowComputerUse) {
    throw new ForbiddenError('computer use is disabled by workspace governance policy')
  }
  if (model && !isModelAllowedByPolicy(model, governance)) {
    throw new ForbiddenError(`model "${model}" is not permitted by workspace governance policy`)
  }
  if (!model) {
    // Fail closed when workspace restricts allowed models (NEW-4): bind
    // explicitly to the first concrete approved model rather than device default.
    model = firstConcreteAllowedModel(governance)
  }
  const enabledMcpServers = parseConversationEnabledMcpServers(body.enabledMcpServers)
  const enabledMcpConsents = await bindEnabledMcpConsents(
    db,
    actor.orgId,
    enabledMcpServers,
    null,
  )

  const enabledConnectors = parseConversationEnabledConnectors(body.enabledConnectors ?? []) ?? []

  // Optional working directory for the conversation's agent sessions.
  // The shape is validated here; existence is verified below (after
  // the agent health gate) — on the device for an open-terminal
  // device, on the hub's own filesystem for a local device — so a
  // directory deleted between create and run still fails the turn
  // itself with a 400.
  const requestedCwd = parseConversationCwd(body.cwd)

  // Optional project to create the conversation in (see docs/projects.md).
  // An unknown or foreign project is a 404, like an unknown device.
  const projectId = await parseConversationProjectId(db, actor.orgId, actor.userId, body.projectId)

  // A conversation on an `open-terminal` device must fail here — with a
  // clear reason — when the device cannot run the agent at all (no
  // OpenCode, no provider login, unreachable agent endpoint), instead
  // of failing its first turn mid-stream. Local devices keep their
  // existing failure mode (the run fails at spawn); the mock harness
  // never touches a device, so it is not probed.
  let deviceConfig: OpenTerminalConfig | null = null
  if (device.kind === 'open-terminal' && harness !== 'mock') {
    deviceConfig = parseOpenTerminalConfig(device.config_json)
    if (!deviceConfig) throw new BadRequestError(OPEN_TERMINAL_NOT_IMPLEMENTED)
    const agent = isOwnerAgent(harness) ? OWNER_AGENTS[harness] : null
    const health = await checkOpenTerminalAgentHealth(deviceConfig, {
      owner: actor.orgId,
      deviceId: device.id,
      ...(agent ? { provider: agent.provider } : {}),
    })
    if (!health.available) {
      throw new BadRequestError(
        `${agent?.name ?? 'OpenCode'} is not available on device "${device.name}": ${health.error ?? 'agent unavailable'}`,
      )
    }
  }

  // Verify the working directory exists (and store the resolved
  // canonical path): on the device for an open-terminal device, on the
  // hub's own filesystem for a local device — a local device's runs
  // execute in the hub process, so the hub is the filesystem authority
  // for its directories.
  let cwd: string | null = null
  if (requestedCwd !== null) {
    if (device.kind === 'open-terminal') {
      deviceConfig ??= parseOpenTerminalConfig(device.config_json)
      if (!deviceConfig) throw new BadRequestError(OPEN_TERMINAL_NOT_IMPLEMENTED)
      cwd = await resolveConversationCwd(deviceConfig, requestedCwd)
    } else if (device.kind === 'local') {
      cwd = await resolveLocalConversationCwd(requestedCwd)
    } else {
      throw new BadRequestError(
        'cwd is only supported for conversations on an open-terminal or local device',
      )
    }
  } else if (harness !== 'mock') {
    // No explicit directory: apply the default working directory
    // (docs/remote-execution.md) — a dedicated per-device workspace
    // folder, created on demand and STORED as the conversation's cwd,
    // so run spawning, the checkpoint jail and the UI all root there
    // exactly as they do for an explicit cwd. The default is
    // best-effort: when it cannot be established (the folder cannot be
    // created on the hub, the device's file API cannot create it), the
    // conversation keeps the legacy NULL cwd — device home for an
    // open-terminal device, the hub's working directory locally —
    // rather than failing creation over a default the user never
    // asked about. Conversations created before this default existed
    // keep their NULL cwd and its legacy meaning; nothing re-roots
    // them retroactively. The mock harness never touches a filesystem
    // and is not defaulted.
    cwd = await resolveDefaultConversationCwd(device, deviceConfig)
  }

  const title =
    typeof body.title === 'string' && body.title.trim() ? body.title.trim() : 'New conversation'
  if (title.length > MAX_TITLE_LENGTH) {
    throw new BadRequestError(`title must be ${MAX_TITLE_LENGTH} characters or fewer`)
  }

  const now = nowIso()
  const conversation: Conversation = {
    id: newId(),
    orgId: actor.orgId,
    userId: actor.userId,
    deviceId,
    harness: harness as HarnessId,
    pinnedAt: null,
    title,
    createdAt: now,
    updatedAt: now,
  }
  if (model) conversation.model = model
  if (cwd) conversation.cwd = cwd
  if (planMode) conversation.planMode = true
  if (computerUse) conversation.computerUse = true
  if (browserBridge) conversation.browserBridge = true
  if (enabledMcpServers !== null) conversation.enabledMcpServers = enabledMcpServers
  if (enabledConnectors.length > 0) conversation.enabledConnectors = enabledConnectors
  if (projectId) conversation.projectId = projectId
  conversation.approvalMode = approvalMode
  const enabledMcpServersJson =
    enabledMcpConsents !== null ? JSON.stringify(enabledMcpConsents) : null
  await db.run(
    `INSERT INTO conversations (id, org_id, user_id, device_id, harness, model, cwd, plan_mode, approval_mode, computer_use, browser_bridge, enabled_mcp_servers_json, project_id, title, created_at, updated_at, enabled_connectors_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
    [
      conversation.id,
      conversation.orgId,
      conversation.userId,
      conversation.deviceId,
      conversation.harness,
      model,
      cwd,
      planMode ? 1 : 0,
      approvalMode,
      computerUse ? 1 : 0,
      browserBridge ? 1 : 0,
      enabledMcpServersJson,
      projectId,
      conversation.title,
      conversation.createdAt,
      conversation.updatedAt,
      enabledConnectors.length > 0 ? JSON.stringify(enabledConnectors) : null,
    ],
  )
  await writeAudit(db, {
    orgId: actor.orgId,
    actorUserId: actor.userId,
    action: AUDIT_ACTIONS.conversationCreate,
    targetType: 'conversation',
    targetId: conversation.id,
    metadata: {
      deviceId,
      harness,
      title,
      ...(model ? { model } : {}),
      ...(cwd ? { cwd } : {}),
      ...(planMode ? { planMode } : {}),
      ...(approvalMode !== 'ask' ? { approvalMode } : {}),
      ...(computerUse ? { computerUse } : {}),
      ...(browserBridge ? { browserBridge } : {}),
      ...(projectId ? { projectId } : {}),
    },
    ip,
  })
  return conversation
}

/**
 * The default working directory for a conversation that did not name
 * one (see default-workspace.ts): the device's dedicated workspace
 * folder, created on demand. Best-effort — returns null (the legacy
 * device-home / hub-working-directory behaviour) when the folder
 * cannot be established, so a default never fails a creation.
 */
async function resolveDefaultConversationCwd(
  device: ConversationDeviceRow,
  deviceConfig: OpenTerminalConfig | null,
): Promise<string | null> {
  try {
    if (device.kind === 'local') {
      return await ensureLocalWorkspaceDir()
    }
    if (device.kind === 'open-terminal') {
      const config = deviceConfig ?? parseOpenTerminalConfig(device.config_json)
      if (!config) return null
      return await ensureDeviceWorkspaceDir(config)
    }
  } catch (err) {
    if (err instanceof ForbiddenError) throw err
    return null
  }
  return null
}

/** What truncating from one message would remove, and what it would hand back. */
export interface MessageTruncationPlan {
  /** The message the truncation starts at. */
  target: MessageRow
  /** Normalized parent of `target` (null when `target` is a root message). */
  parentMessageId: string | null
  idsToDelete: string[]
  restoredText: string
  restoredAttachments: ChatAttachment[]
}

/**
 * Work out a truncation without performing it (#57).
 *
 * Planning and applying used to be one step in the truncate route,
 * which is why Regenerate had to destroy the history before it could
 * learn whether the replacement run was allowed to start. The plan is
 * what lets the regenerate route validate the whole run first and
 * delete last, inside the transaction that stores the new prompt.
 */
export async function planMessageTruncation(
  db: Db,
  orgId: string,
  conversationId: string,
  messageId: string,
): Promise<MessageTruncationPlan> {
  const conv = await db.get<{ active_leaf_message_id: string | null }>(
    'SELECT active_leaf_message_id FROM conversations WHERE id = $1 AND org_id = $2',
    [conversationId, orgId],
  )
  const all = await listMessageRows(db, conversationId)
  const tree = resolveMessageTree(all, conv?.active_leaf_message_id ?? null)
  const target = tree.byId.get(messageId)
  if (!target) throw new NotFoundError('message not found')
  const idsToDelete = collectSubtreeMessageIds(tree, target.id)
  const candidateAttachments = parseMessageAttachments(target.attachments_json) ?? []
  let restoredAttachments: ChatAttachment[] = []
  if (candidateAttachments.length > 0) {
    const existingAtts = await db.all<{ id: string }>(
      `SELECT id FROM chat_attachments
        WHERE org_id = $1 AND conversation_id = $2 AND id = ANY($3)`,
      [orgId, conversationId, candidateAttachments.map((a) => a.id)],
    )
    const existingSet = new Set(existingAtts.map((a) => a.id))
    restoredAttachments = candidateAttachments.filter((a) => existingSet.has(a.id))
  }
  return {
    target,
    parentMessageId: tree.parentById.get(target.id) ?? null,
    idsToDelete,
    restoredText: target.content ?? '',
    restoredAttachments,
  }
}

/**
 * Delete a planned truncation's messages and everything that pointed
 * at them. Runs on whatever handle it's given, so regenerate can put
 * it in the same transaction as the replacement prompt: either both
 * land or neither does, and there's no state where the history is
 * gone and the prompt isn't there.
 *
 * The target has to still exist. A plan is made before the run is
 * validated, and although the start reservation keeps other runs and
 * truncations out from that point, refusing here is what makes a
 * stale plan fail instead of quietly deleting a different shape of
 * history than the one that was checked.
 */
export async function applyMessageTruncation(
  tx: Db,
  orgId: string,
  conversationId: string,
  plan: MessageTruncationPlan,
): Promise<void> {
  // Retention may have taken this chat cold between the load (which
  // thaws) and here (#53). The row lock serializes us against an
  // archival transaction, and the recheck refuses with a retryable
  // 409 instead of deleting zero hot rows and reporting a truncation
  // that never happened -- the retry thaws the chat first. This lives
  // in the shared helper, not just the truncate route, because
  // regenerate truncates through here too, inside the transaction
  // that stores its replacement prompt: the 409 rolls both back.
  const locked = await tx.get<{ cold_archived_at: string | null; active_leaf_message_id: string | null }>(
    'SELECT cold_archived_at, active_leaf_message_id FROM conversations WHERE id = $1 AND org_id = $2 FOR UPDATE',
    [conversationId, orgId],
  )
  if (!locked) throw new NotFoundError('conversation not found')
  if (locked.cold_archived_at) {
    throw new ConflictError(
      'this conversation was just compressed by retention; try again and it will be restored first',
    )
  }
  // Recheck whole subtree, not just target: messages added between plan
  // and reservation weren't in plan, deleting planned ids would leave
  // orphans after regenerated prompt / silently different history.
  const { rows: current, activeLeafMessageId } = await materializeLegacyChainIfNeeded(
    tx,
    orgId,
    conversationId,
  )
  const tree = resolveMessageTree(current, activeLeafMessageId)
  if (!tree.byId.has(plan.target.id)) throw new NotFoundError('message not found')
  const subtree = collectSubtreeMessageIds(tree, plan.target.id)
  if (
    subtree.length !== plan.idsToDelete.length ||
    subtree.some((id, i) => id !== plan.idsToDelete[i])
  ) {
    throw new ConflictError('this conversation changed while the request was being prepared; try again')
  }
  const idsToDelete = plan.idsToDelete
  const deleteSet = new Set(idsToDelete)
  await tx.run(
    `DELETE FROM checkpoint_files
      WHERE checkpoint_id IN (
        SELECT id FROM checkpoints
         WHERE conversation_id = $1 AND user_message_id = ANY($2)
      )`,
    [conversationId, idsToDelete],
  )
  await tx.run(
    'DELETE FROM checkpoints WHERE conversation_id = $1 AND user_message_id = ANY($2)',
    [conversationId, idsToDelete],
  )
  await tx.run(
    'UPDATE rich_artifacts SET source_message_id = NULL WHERE conversation_id = $1 AND source_message_id = ANY($2)',
    [conversationId, idsToDelete],
  )
  await tx.run('DELETE FROM messages WHERE conversation_id = $1 AND id = ANY($2)', [
    conversationId,
    idsToDelete,
  ])
  const remaining = current.filter((m) => !deleteSet.has(m.id))
  const nextActiveLeafId =
    remaining.length === 0
      ? null
      : plan.parentMessageId && remaining.some((m) => m.id === plan.parentMessageId)
        ? plan.parentMessageId
        : remaining[remaining.length - 1]!.id
  await tx.run(
    'UPDATE conversations SET active_leaf_message_id = $1, updated_at = $2 WHERE id = $3 AND org_id = $4',
    [nextActiveLeafId, nowIso(), conversationId, orgId],
  )
}

/**
 * Shared mutable holder populated by `buildApp` once `registerChatRoutes` runs,
 * so unshare, archive, plan-mode and hard-delete immediately tear down live
 * SSE subscribers and conversation-scoped permission allowlists.
 */
export interface ConversationChatSubscribers {
  disconnectConversationUser?(conversationId: string, userId: string): number
  disconnectConversation?(conversationId: string): number
  clearConversationAllowlist?(orgId: string, conversationId: string): void
}

const AGENT_NAMES: Record<string, string> = {
  opencode: 'OpenCode',
  claude: OWNER_AGENTS.claude.name,
  codex: OWNER_AGENTS.codex.name,
  gemini: OWNER_AGENTS.gemini.name,
}

/** A switch needs what starting a chat on that agent needs. */
async function assertAgentSwitch(
  db: Db,
  session: { org: { id: string }; user: { id: string } },
  row: ConversationRow,
  harness: HarnessId,
): Promise<void> {
  if (typeof harness !== 'string' || !Object.hasOwn(AGENT_NAMES, harness) || !Object.hasOwn(AGENT_NAMES, row.harness)) {
    throw new BadRequestError('harness must be opencode, claude or codex')
  }
  const device = await loadDeviceForUse(db, session.org.id, session.user.id, row.device_id, 'full')
  assertAgentAllowed(device, session.user.id, harness)
  if (device.kind !== 'open-terminal') return
  const config = parseOpenTerminalConfig(device.config_json)
  if (!config) throw new BadRequestError(OPEN_TERMINAL_NOT_IMPLEMENTED)
  const health = await checkOpenTerminalAgentHealth(config, {
    owner: session.org.id,
    deviceId: device.id,
    ...(isOwnerAgent(harness) ? { provider: OWNER_AGENTS[harness].provider } : {}),
  })
  if (!health.available) {
    throw new BadRequestError(
      `${AGENT_NAMES[harness]} is not available on device "${device.name}": ${health.error ?? 'agent unavailable'}`,
    )
  }
}

/** Say in the chat that the agent changed and what the new one will be given. */
async function noteAgentSwitch(db: Db, row: ConversationRow, harness: HarnessId): Promise<void> {
  const rows = await listMessageRowsWithParts(db, row.id)
  if (rows.length === 0) return
  const earlier = resolveMessageTree(rows, row.active_leaf_message_id ?? null).activePath
  const lastSeenMessageId = await readHandoffWatermark(db, row.org_id, row.id, harness)
  const handover = buildHistoryHandover(earlier, historyBudget(isOwnerAgent(harness)), {
    lastSeenMessageId,
  })
  const given = !handover
    ? ''
    : handover.mode === 'delta_since_target_last_seen'
      ? handover.included === handover.total
        ? ` With your next message it is handed ${handover.total} new message(s) since its last turn.`
        : ` With your next message it is handed ${handover.included} of ${handover.total} new messages since its last turn.`
      : handover.included === handover.total
        ? ` With your next message it is handed the earlier messages of this chat (${handover.total}).`
        : ` With your next message it is handed ${handover.included} of the ${handover.total} earlier messages of this chat: the first request and the latest ones. The rest do not fit.`
  await withTransaction(db, async (tx) => {
    const { activeLeafMessageId } = await materializeLegacyChainIfNeeded(tx, row.org_id, row.id)
    const note = await insertMessage(tx, {
      conversationId: row.id,
      role: 'system',
      toolName: SWITCH_AGENT_NOTE,
      content: `Switched from ${AGENT_NAMES[row.harness]} to ${AGENT_NAMES[harness]}.${given}`,
      parentMessageId: activeLeafMessageId,
    })
    await tx.run('UPDATE conversations SET active_leaf_message_id = $1 WHERE id = $2 AND org_id = $3', [
      note.id,
      row.id,
      row.org_id,
    ])
  })
}

export function registerConversationRoutes(
  app: FastifyInstance,
  db: Db,
  deps: {
    runs?: RunRegistry
    chatSubscribers?: ConversationChatSubscribers
    acpSessionPool?: Pick<AcpSessionPool, 'disposeForConversation'>
    worktreeSetup?: WorktreeSetupStore
    onQueueReleased?: (conversationId: string) => void
  } = {},
): void {
  /**
   * The owner's chat in a state where its folder may be swapped: not archived,
   * no run, and a computer the caller may change files on.
   */
  async function worktreeTarget(request: FastifyRequest) {
    const session = await requireSession(db, request)
    const row = await requireCreatorConversationRow(
      db,
      session.org.id,
      session.user.id,
      conversationIdParam(request),
    )
    if (row.archived_at) throw new ConflictError('this conversation is archived; restore it first')
    if (deps.runs?.get(row.id) || deps.runs?.isStartReserved(row.id)) {
      throw new ConflictError('a run is active for this conversation; wait for it to finish')
    }
    const device = await loadDeviceForUse(db, session.org.id, session.user.id, row.device_id, 'full')
    const mode = effectiveDeviceSandboxMode(device)
    if (mode === 'read-only') {
      throw new ForbiddenError('worktrees are disabled on read-only sandboxed devices')
    }
    const config = device.kind === 'open-terminal' ? parseOpenTerminalConfig(device.config_json) : null
    if (device.kind !== 'local' && !config) {
      throw new BadRequestError('worktrees need a local or open-terminal device')
    }
    if (!row.cwd) throw new BadRequestError('pick a folder for this chat first')
    const sandbox =
      mode === 'workspace'
        ? await db.get<{ sandbox_workspace_root: string | null }>(
            'SELECT sandbox_workspace_root FROM devices WHERE id = $1 AND org_id = $2',
            [device.id, session.org.id],
          )
        : undefined
    /** The folder rules that bind a chat's `cwd`, applied to the whole repository. */
    const assertAllowed = async (repoRoot: string): Promise<void> => {
      if (!config) await resolveLocalConversationCwd(repoRoot)
      const root = sandbox?.sandbox_workspace_root
      if (root && !isInside(repoRoot, root)) {
        throw new ForbiddenError("the repository reaches outside this computer's sandbox folder")
      }
    }
    /** Point the chat at another folder; its next run starts there. */
    const move = async (cwd: string): Promise<Conversation> => {
      await db.run(
        'UPDATE conversations SET cwd = $1, updated_at = $2 WHERE id = $3 AND org_id = $4 AND user_id = $5',
        [cwd, nowIso(), row.id, session.org.id, session.user.id],
      )
      await deps.acpSessionPool?.disposeForConversation(session.org.id, row.id)
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.conversationUpdate,
        targetType: 'conversation',
        targetId: row.id,
        metadata: { cwd },
        ip: clientIp(request),
      })
      return rowToConversation(
        await requireCreatorConversationRow(db, session.org.id, session.user.id, row.id),
      )
    }
    const hadPriorUserHold =
      Number(row.queue_held) === 1 && !isWorktreeSetupHoldReason(row.queue_held_reason)
    /** Release ONLY the temporary worktree-setup hold; never clear a user's explicit pause. */
    const releaseWorktreeHold = async (): Promise<boolean> => {
      const released = await db.run(
        'UPDATE conversations SET queue_held = 0, queue_held_reason = NULL, updated_at = $1 WHERE id = $2 AND org_id = $3 AND user_id = $4 AND queue_held = 1 AND queue_held_reason = $5',
        [nowIso(), row.id, session.org.id, session.user.id, WORKTREE_SETUP_IN_PROGRESS_REASON],
      )
      return released > 0
    }
    /** Record a failed worktree hold without clobbering an explicit user hold set mid-flight. */
    const markWorktreeHoldFailed = async (detail: string): Promise<void> => {
      const reason = `${WORKTREE_SETUP_FAILED_PREFIX} ${detail}`.slice(0, MAX_QUEUE_HOLD_REASON_LENGTH)
      await db.run(
        'UPDATE conversations SET queue_held = 1, queue_held_reason = $1, updated_at = $2 WHERE id = $3 AND org_id = $4 AND user_id = $5 AND (queue_held = 0 OR queue_held_reason = $6)',
        [reason, nowIso(), row.id, session.org.id, session.user.id, WORKTREE_SETUP_IN_PROGRESS_REASON],
      )
    }
    return {
      move,
      session,
      row,
      cwd: row.cwd,
      hadPriorUserHold,
      releaseWorktreeHold,
      markWorktreeHoldFailed,
      assertAllowed,
      host: config ? openTerminalGitHost(config) : localGitHost,
      resolve: (path: string) =>
        config ? resolveConversationCwd(config, path) : resolveLocalConversationCwd(path),
    }
  }

  /**
   * The line that runs a saved project command in this chat's folder, for the
   * owner to type into their terminal. Someone else's text is returned for
   * approval first, and only that exact text is accepted back.
   */
  app.post('/api/conversations/:id/commands/:commandId', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireCreatorConversationRow(
        db,
        session.org.id,
        session.user.id,
        conversationIdParam(request),
      )
      if (row.archived_at) throw new ConflictError('this conversation is archived; restore it first')
      if (!row.project_id) throw new NotFoundError('command not found')
      const project = await requireProjectRow(db, session.org.id, row.project_id, session.user.id)
      const { commandId } = request.params as { commandId: string }
      const command = parseCommands(project.commands_json).find((c) => c.id === commandId)
      if (!command) throw new NotFoundError('command not found')

      const device = await loadDeviceForUse(db, session.org.id, session.user.id, row.device_id, 'full')
      const mode = effectiveDeviceSandboxMode(device)
      if (mode === 'read-only') {
        throw new ForbiddenError('commands are disabled on read-only sandboxed devices')
      }
      if (!row.cwd) throw new BadRequestError('pick a folder for this chat first')
      if (device.kind === 'local') await resolveLocalConversationCwd(row.cwd)
      if (mode === 'workspace') {
        const sandbox = await db.get<{ sandbox_workspace_root: string | null }>(
          'SELECT sandbox_workspace_root FROM devices WHERE id = $1 AND org_id = $2',
          [device.id, session.org.id],
        )
        const root = sandbox?.sandbox_workspace_root
        if (root && !isInside(row.cwd, root)) {
          throw new ForbiddenError("this chat's folder is outside this computer's sandbox folder")
        }
      }
      if (command.updatedBy !== session.user.id && asRecord(request.body).approved !== command.command) {
        return reply.code(409).send({
          error: 'someone else wrote this command; read it before running it',
          approve: command.command,
        })
      }
      let isWindows = false
      if (device.kind === 'open-terminal') {
        const otConfig = parseOpenTerminalConfig(device.config_json)
        if (otConfig) isWindows = await detectOpenTerminalIsWindows(otConfig)
      } else if (device.kind === 'local') {
        isWindows = process.platform === 'win32'
      }
      return reply.send({ input: terminalInput(row.cwd, command.command, { isWindows }) })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/conversations/:id/worktree', async (request: FastifyRequest, reply: FastifyReply) => {
    let target: Awaited<ReturnType<typeof worktreeTarget>> | null = null
    let holdAcquired = false
    try {
      target = await worktreeTarget(request)
      if (!target.hadPriorUserHold) {
        await setConversationQueueHold(
          db,
          target.session.org.id,
          target.session.user.id,
          target.row.id,
          true,
          WORKTREE_SETUP_IN_PROGRESS_REASON,
        )
        holdAcquired = true
      }
      const made = await addWorktree(target.host, target.cwd, newId().slice(0, 8), target.assertAllowed)
      deps.worktreeSetup?.clear(target.session.org.id, target.row.id)
      const resolvedPath = await target.resolve(made.path)
      await target.move(resolvedPath)
      let releasedQueue = false
      if (holdAcquired) {
        releasedQueue = await target.releaseWorktreeHold()
        holdAcquired = false
      }
      const updated = rowToConversation(
        await requireCreatorConversationRow(
          db,
          target.session.org.id,
          target.session.user.id,
          target.row.id,
        ),
      )
      if (releasedQueue) {
        deps.onQueueReleased?.(target.row.id)
      }
      return reply.send(updated)
    } catch (err) {
      if (target && holdAcquired) {
        const detail = err instanceof Error ? err.message : String(err)
        await target.markWorktreeHoldFailed(detail).catch(() => undefined)
      }
      return sendError(reply, err)
    }
  })

  app.delete('/api/conversations/:id/worktree', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const target = await worktreeTarget(request)
      const { session, row } = target
      let conversation: Conversation | undefined
      const result = await removeWorktree(target.host, target.cwd, {
        discardIgnored: asRecord(request.query).discardIgnored === '1',
        assertUnused: async (tree) => {
          const others = await db.all<{ cwd: string }>(
            'SELECT cwd FROM conversations WHERE org_id = $1 AND device_id = $2 AND id <> $3 AND cwd IS NOT NULL',
            [session.org.id, row.device_id, row.id],
          )
          const using = others.filter((other) => isInside(other.cwd, tree)).length
          if (using > 0) {
            throw new ConflictError(
              `not removed: ${using} other chat(s) work in this folder. Move or delete them first.`,
            )
          }
          // A warm agent holds the folder open, which Windows will not delete.
          await deps.acpSessionPool?.disposeForConversation(session.org.id, row.id)
        },
        leave: async (path) => {
          conversation = await target.move(await target.resolve(path))
          return () => target.move(target.cwd)
        },
      })
      if ('ignored' in result) {
        return reply.code(409).send({
          error: `not removed: these ignored files would be deleted: ${listing(result.ignored)}`,
          ignored: result.ignored,
        })
      }
      deps.worktreeSetup?.clear(session.org.id, row.id)
      return reply.send({ conversation, keptBranch: result.keptBranch })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/conversations', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const deviceId = deviceIdFilter(request.query)
      // Archived conversations are hidden by default; `?archived=true`
      // lists only the archived ones (the list the Archived view shows).
      const archivedOnly = asRecord(request.query).archived === 'true'
      const archivedClause = archivedOnly ? 'archived_at IS NOT NULL' : 'archived_at IS NULL'
      const deviceClause = deviceId ? 'AND device_id = $3' : ''
      const deviceParams = deviceId ? [deviceId] : []
      // Per-user visibility: the list is the caller's own conversations
      // plus the ones shared with them — never the whole org's.
      const own = await db.all<ConversationRow>(
        `SELECT ${CONVERSATION_SELECT}
           FROM conversations
          WHERE org_id = $1 AND user_id = $2 AND ${archivedClause} ${deviceClause}
          ORDER BY pinned_at DESC NULLS LAST, updated_at DESC, ctid DESC`,
        [session.org.id, session.user.id, ...deviceParams],
      )
      const shared = await db.all<ConversationRow>(
        `SELECT ${CONVERSATION_SELECT}
           FROM conversations c
          WHERE c.org_id = $1 AND c.user_id <> $2 AND ${archivedClause} ${deviceClause}
            AND EXISTS (
                  SELECT 1 FROM conversation_shares s
                   WHERE s.conversation_id = c.id AND s.shared_with_user_id = $2)
          ORDER BY c.pinned_at DESC NULLS LAST, c.updated_at DESC, c.ctid DESC`,
        [session.org.id, session.user.id, ...deviceParams],
      )
      const conversations = own.map(rowToConversation)
      if (own.length > 0) {
        const shareRows = await db.all<{ conversation_id: string; shared_with_user_id: string }>(
          `SELECT conversation_id, shared_with_user_id FROM conversation_shares
            WHERE conversation_id = ANY($1)`,
          [own.map((r) => r.id)],
        )
        const byConversation = new Map<string, string[]>()
        for (const share of shareRows) {
          const list = byConversation.get(share.conversation_id) ?? []
          list.push(share.shared_with_user_id)
          byConversation.set(share.conversation_id, list)
        }
        for (const conversation of conversations) {
          const ids = byConversation.get(conversation.id)
          if (ids && ids.length > 0) conversation.sharedWithUserIds = ids
        }
      }
      for (const row of shared) {
        const conversation = rowToConversation(row)
        conversation.sharedWithMe = true
        conversations.push(conversation)
      }
      conversations.sort((a, b) => {
        const aPinned = a.pinnedAt ?? ''
        const bPinned = b.pinnedAt ?? ''
        if (aPinned !== bPinned) {
          if (!aPinned) return 1
          if (!bPinned) return -1
          return aPinned < bPinned ? 1 : -1
        }
        return a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0
      })
      return reply.send(conversations)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/conversations', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const actor = { orgId: session.org.id, userId: session.user.id }
      const conversation = await createConversation(
        db,
        actor,
        await withDefaultModel(db, actor, asRecord(request.body)),
        clientIp(request),
      )
      return reply.send(conversation)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /**
   * Truncate messages from `messageId` onward (inclusive) so the creator can
   * edit and resend an earlier prompt or regenerate a reply.
   * Creator-only; refuses with 409 while a run is active on the conversation.
   */
  app.post(
    '/api/conversations/:id/messages/:messageId/truncate',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const row = await requireCreatorConversationRow(
          db,
          session.org.id,
          session.user.id,
          conversationIdParam(request),
        )
        if (deps.runs?.get(row.id) || deps.runs?.isStartReserved(row.id)) {
          throw new ConflictError('cannot edit or regenerate while a run is active')
        }
        const messageId =
          typeof (request.params as { messageId?: unknown }).messageId === 'string'
            ? ((request.params as { messageId: string }).messageId ?? '').trim()
            : ''
        if (!messageId) throw new BadRequestError('messageId is required')

        const plan = await planMessageTruncation(db, session.org.id, row.id, messageId)
        const { idsToDelete, restoredText, restoredAttachments } = plan
        await withTransaction(db, (tx) =>
          applyMessageTruncation(tx, session.org.id, row.id, plan),
        )
        await deps.acpSessionPool?.disposeForConversation(session.org.id, row.id)

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.conversationMessageTruncate,
          targetType: 'conversation',
          targetId: row.id,
          metadata: { removedCount: idsToDelete.length },
          ip: clientIp(request),
        })

        return reply.send({
          ok: true,
          removedCount: idsToDelete.length,
          restoredText,
          ...(restoredAttachments.length > 0 ? { restoredAttachments } : {}),
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /**
   * Switch the active branch of a conversation to the latest leaf in the
   * selected sibling message's subtree and immediately dispose any warm pooled
   * ACP session for this conversation. Creator-only; refuses with 409 while a
   * run is active.
   */
  app.post(
    '/api/conversations/:id/branches/select',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const row = await requireCreatorConversationRow(
          db,
          session.org.id,
          session.user.id,
          conversationIdParam(request),
        )
        const activeRun = deps.runs?.get(row.id)
        if ((activeRun && !activeRun.isFinished()) || deps.runs?.isStartReserved(row.id)) {
          throw new ConflictError('cannot switch branches while a run is active')
        }
        const body = asRecord(request.body)
        const messageId = typeof body.messageId === 'string' ? body.messageId.trim() : ''
        if (!messageId) throw new BadRequestError('messageId is required')

        const selected = await withTransaction(db, async (tx) => {
          const locked = await tx.get<{
            cold_archived_at: string | null
            active_leaf_message_id: string | null
          }>(
            'SELECT cold_archived_at, active_leaf_message_id FROM conversations WHERE id = $1 AND org_id = $2 AND user_id = $3 FOR UPDATE',
            [row.id, session.org.id, session.user.id],
          )
          if (!locked) throw new NotFoundError('conversation not found')
          if (locked.cold_archived_at) {
            throw new ConflictError(
              'this conversation was just compressed by retention; try again and it will be restored first',
            )
          }
          const { rows } = await materializeLegacyChainIfNeeded(tx, session.org.id, row.id)
          const tree = resolveMessageTree(rows, locked.active_leaf_message_id)
          if (!tree.byId.has(messageId)) {
            throw new NotFoundError('message not found')
          }
          const targetLeafId = findLatestLeafInSubtree(
            tree.childrenByParent,
            tree.orderedIndexById,
            messageId,
          )
          await tx.run(
            'UPDATE conversations SET active_leaf_message_id = $1, updated_at = $2 WHERE id = $3 AND org_id = $4 AND user_id = $5',
            [targetLeafId, nowIso(), row.id, session.org.id, session.user.id],
          )
          const nextTree = resolveMessageTree(
            await listMessageRowsWithParts(tx, row.id),
            targetLeafId,
          )
          return {
            activeLeafMessageId: targetLeafId,
            messages: toBranchChatMessages(nextTree, { isCreator: true }),
          }
        })

        await deps.acpSessionPool?.disposeForConversation(session.org.id, row.id)

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.conversationBranchSelect,
          targetType: 'conversation',
          targetId: row.id,
          metadata: { messageId, activeLeafMessageId: selected.activeLeafMessageId },
          ip: clientIp(request),
        })

        return reply.send({
          ok: true,
          conversationId: row.id,
          activeLeafMessageId: selected.activeLeafMessageId,
          messages: selected.messages,
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.get('/api/conversations/:id/export', async (request: FastifyRequest, reply: FastifyReply) => {
    let releaseHold: (() => void) | undefined
    try {
      const session = await requireSession(db, request)
      const row = await requireVisibleConversationRow(
        db,
        session.org.id,
        session.user.id,
        conversationIdParam(request),
      )
      releaseHold = await acquireConversationWorkHold(db, session.org.id, row.id)
      const [deviceRow, projectRow, messages] = await Promise.all([
        db.get<{ name: string }>('SELECT name FROM devices WHERE id = $1 AND org_id = $2', [
          row.device_id,
          session.org.id,
        ]),
        row.project_id
          ? findProjectAccess(db, session.user.id, row.project_id).then((access) =>
              access
                ? db.get<{ name: string }>('SELECT name FROM projects WHERE id = $1 AND org_id = $2', [
                    row.project_id,
                    session.org.id,
                  ])
                : undefined,
            )
          : undefined,
        listMessageRows(db, row.id),
      ])

      const tree = resolveMessageTree(messages, row.active_leaf_message_id ?? null)
      const activeMessages = tree.activePath
        .filter((m) => m.rewound !== 1 && Number(m.hidden_from_context) !== 1)
        .map(rowToMessage)
        .map((m) => (m.role === 'assistant' ? { ...m, content: stripMemoryFences(m.content) } : m))
        // A reply that only ran tools has no text to export.
        .filter((m) => m.role !== 'assistant' || m.content.length > 0)
      const markdown = formatConversationMarkdown(row, activeMessages, {
        deviceName: deviceRow?.name ?? null,
        projectName: projectRow?.name ?? null,
      })
      const filename = `${slugifyExportFilename(row.title)}.md`

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.conversationExport,
        targetType: 'conversation',
        targetId: row.id,
        metadata: { format: 'markdown', messageCount: activeMessages.length },
        ip: clientIp(request),
      })

      return reply
        .code(200)
        .header('content-type', 'text/markdown; charset=utf-8')
        .header('content-disposition', `attachment; filename="${filename}"`)
        .header('cache-control', 'no-store')
        .send(markdown)
    } catch (err) {
      return sendError(reply, err)
    } finally { releaseHold?.() }
  })

  app.get('/api/conversations/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireVisibleConversationRow(
        db,
        session.org.id,
        session.user.id,
        conversationIdParam(request),
      )
      const conversation = rowToConversation(row)
      if (row.user_id === session.user.id) {
        const sharedWith = await listConversationShareUserIds(db, row.id)
        if (sharedWith.length > 0) conversation.sharedWithUserIds = sharedWith
      } else {
        conversation.sharedWithMe = true
      }
      return reply.send(conversation)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /**
   * Change a conversation's model (`{ model: "<provider>/<model>" }`, or
   * `{ model: null }` to go back to the device default), its working
   * directory (`{ cwd: "/abs/path" }`, or `{ cwd: null }` to clear it —
   * back to the default workspace folder creation would have chosen;
   * for conversations that predate the default, or when the folder
   * cannot be established, the legacy device home / hub working
   * directory), its plan mode (`{ planMode: true }` for
   * plan-only runs, `{ planMode: false }` for normal runs), and/or its
   * project (`{ projectId: "<id>" }` to assign/move, `{ projectId: null }`
   * to remove from its project). Any org member may change them — the same
   * members may prompt — and they apply to the next run: each prompt starts
   * a fresh ACP session on the stored model, directory and mode, with the
   * project's instructions and files when one is set. At least one of
   * `model`, `cwd`, `planMode` and `projectId` must be present; a cwd is
   * verified the way creation verifies it (a directory that does not
   * exist — on the device, or on the hub for a local device — is a
   * 400); an unknown or foreign project is a 404.
   *
   * Mid-run semantics for `planMode` and `computerUse`:
   * - Turning `computerUse` off mid-run revokes the active run's desktop
   *   grant immediately (waking any pending approval card with "no");
   *   turning it back on applies to the next run.
   * - Turning `planMode` on mid-run immediately interrupts any pending
   *   computer-use approval card, clears any earlier desktop approval for
   *   that run, and blocks further hub desktop mutating calls (looking
   *   still works). It does **not** retroactively switch the running
   *   agent session's own mode, prompt prefix, attached org MCP servers,
   *   or non-desktop tools (file edits, shell, etc.) — those apply to
   *   the next run (cancel the active run to stop them immediately).
   * - Turning `planMode` off mid-run never widens a run that started in
   *   plan mode; it applies to the next run.
   *
   * Creator-only since the per-user visibility round (schema v25): a
   * sharee reads a shared conversation but cannot change it (403), and
   * anyone else gets a 404. (Pre-v25 any org member could PATCH, like
   * they could prompt.)
   */
  app.patch('/api/conversations/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireCreatorConversationRow(
        db,
        session.org.id,
        session.user.id,
        conversationIdParam(request),
      )
      const body = asRecord(request.body)
      const hasTitle = Object.prototype.hasOwnProperty.call(body, 'title')
      const hasModel = Object.prototype.hasOwnProperty.call(body, 'model')
      const hasCwd = Object.prototype.hasOwnProperty.call(body, 'cwd')
      const hasPlanMode = Object.prototype.hasOwnProperty.call(body, 'planMode')
      const hasApprovalMode = Object.prototype.hasOwnProperty.call(body, 'approvalMode')
      const hasComputerUse = Object.prototype.hasOwnProperty.call(body, 'computerUse')
      const hasBrowserBridge = Object.prototype.hasOwnProperty.call(body, 'browserBridge')
      const hasEnabledMcps =
        Object.prototype.hasOwnProperty.call(body, 'enabledMcpServers') ||
        Object.prototype.hasOwnProperty.call(body, 'mcpConsentChange')
      const hasEnabledConnectors = Object.prototype.hasOwnProperty.call(body, 'enabledConnectors')
      const hasProjectId = Object.prototype.hasOwnProperty.call(body, 'projectId')
      const hasHarness = Object.prototype.hasOwnProperty.call(body, 'harness')
      if (!hasHarness && !hasTitle && !hasModel && !hasCwd && !hasPlanMode && !hasApprovalMode && !hasComputerUse && !hasBrowserBridge && !hasEnabledMcps && !hasEnabledConnectors && !hasProjectId) {
        throw new BadRequestError(
          'harness, title, model, cwd, planMode, approvalMode, computerUse, browserBridge, enabledMcpServers, enabledConnectors or projectId is required',
        )
      }

      const title = hasTitle ? parseConversationTitle(body.title) : row.title

      const harness = hasHarness ? (body.harness as HarnessId) : row.harness
      const switching = harness !== row.harness
      if (switching) {
        await assertAgentSwitch(db, session, row, harness)
        if (deps.runs?.get(row.id) || deps.runs?.isStartReserved(row.id)) {
          throw new ConflictError('cannot change the agent while a run is active')
        }
      }
      let model = hasModel
        ? body.model === null
          ? null
          : parseConversationModel(body.model, harness)
        : // Another agent has other models.
          switching
          ? null
          : row.model
      if (switching && !hasModel && harness === 'opencode') {
        model = firstConcreteAllowedModel(await getOrgGovernancePolicy(db, session.org.id))
      }
      const updateModel = hasModel || switching
      const planMode = hasPlanMode ? parseConversationPlanMode(body.planMode) : row.plan_mode === 1
      const currentApprovalMode = storedApprovalMode(row.approval_mode)
      const approvalMode: ConversationApprovalMode = hasApprovalMode
        ? parseConversationApprovalMode(body.approvalMode)
        : currentApprovalMode
      const computerUse = hasComputerUse
        ? parseConversationComputerUse(body.computerUse)
        : row.computer_use === 1
      const browserBridge = hasBrowserBridge
        ? parseConversationBrowserBridge(body.browserBridge)
        : row.browser_bridge === 1
      if ((hasComputerUse && computerUse) || hasModel) {
        const governance = await getOrgGovernancePolicy(db, session.org.id)
        if (hasComputerUse && computerUse && row.computer_use !== 1 && !governance.allowComputerUse) {
          throw new ForbiddenError('computer use is disabled by workspace governance policy')
        }
        if (hasModel) {
          if (!model && governance.allowedModels && governance.allowedModels.length > 0) {
            throw new ForbiddenError(
              'clearing model to device default is not permitted while workspace model allowlist is active',
            )
          }
          if (model && model !== row.model && !isModelAllowedByPolicy(model, governance)) {
            throw new ForbiddenError(`model "${model}" is not permitted by workspace governance policy`)
          }
        }
      }
      if (hasComputerUse && computerUse && row.computer_use !== 1) {
        const device = await loadDeviceForUse(db, session.org.id, session.user.id, row.device_id, 'full')
        if (device.kind !== 'open-terminal') {
          throw new BadRequestError('computer use is only supported on open-terminal devices')
        }
      }
      const projectId = hasProjectId
        ? body.projectId === null
          ? null
          : await parseConversationProjectId(db, session.org.id, session.user.id, body.projectId, row.project_id)
        : row.project_id
      let cwd = row.cwd
      if (hasCwd) {
        if (body.cwd === null) {
          // Clearing returns the conversation to the default working
          // directory (the same one creation applies), not to a bare
          // NULL — except for the mock harness, which has no
          // filesystem, and when the default cannot be established,
          // where NULL keeps its legacy meaning.
          cwd = null
          if (row.harness !== 'mock') {
            // The device-use gate (#49): a gated local device gets no
            // hub-filesystem default directory. A deleted device keeps
            // the old leniency — clearing the cwd still works.
            const device = await loadDeviceForUse(
              db,
              session.org.id,
              session.user.id,
              row.device_id,
              'full',
            ).catch((err: unknown) => {
              if (err instanceof NotFoundError) return null
              throw err
            })
            if (device) cwd = await resolveDefaultConversationCwd(device, null)
          }
        } else {
          const requestedCwd = parseConversationCwd(body.cwd)
          if (requestedCwd === null) {
            throw new BadRequestError('cwd must be an absolute path on the device')
          }
          // The device-use gate (#49): stating a hub path is a
          // hub-filesystem probe, so a gated local device is refused
          // before anything is resolved or stat'ed.
          const device = await loadDeviceForUse(db, session.org.id, session.user.id, row.device_id, 'full')
          if (device.kind === 'open-terminal') {
            const config = parseOpenTerminalConfig(device.config_json)
            if (!config) throw new BadRequestError(OPEN_TERMINAL_NOT_IMPLEMENTED)
            cwd = await resolveConversationCwd(config, requestedCwd)
          } else if (device.kind === 'local') {
            cwd = await resolveLocalConversationCwd(requestedCwd)
          } else {
            throw new BadRequestError(
              'cwd is only supported for conversations on an open-terminal or local device',
            )
          }
        }
      }

      const mcpChange = parseMcpConsentChange(body.mcpConsentChange)
      const boundMcps = hasEnabledMcps
        ? await bindEnabledMcpConsents(
            db,
            session.org.id,
            // A delta sent on its own still has to pass the
            // consistency check, so it travels with the list it implies.
            body.enabledMcpServers === undefined && mcpChange
              ? mcpChange.enabled
                ? [mcpChange.name]
                : []
              : parseConversationEnabledMcpServers(body.enabledMcpServers),
            parseStoredMcpConsents(row.enabled_mcp_servers_json),
            mcpChange,
          )
        : undefined
      const enabledMcpServersJson = hasEnabledMcps
        ? boundMcps === null
          ? null
          : JSON.stringify(boundMcps)
        : (row.enabled_mcp_servers_json ?? null)
      const parsedConnectors = hasEnabledConnectors
        ? parseConversationEnabledConnectors(body.enabledConnectors)
        : undefined
      const enabledConnectorsJson = hasEnabledConnectors
        ? parsedConnectors && parsedConnectors.length > 0
          ? JSON.stringify(parsedConnectors)
          : null
        : (row.enabled_connectors_json ?? null)

      const titleChanged = hasTitle && title !== row.title
      const modelChanged = updateModel && model !== row.model
      const cwdChanged = hasCwd && cwd !== row.cwd
      const planModeChanged = hasPlanMode && planMode !== (row.plan_mode === 1)
      const approvalModeChanged = hasApprovalMode && approvalMode !== currentApprovalMode
      const computerUseChanged = hasComputerUse && computerUse !== (row.computer_use === 1)
      const browserBridgeChanged = hasBrowserBridge && browserBridge !== (row.browser_bridge === 1)
      const enabledMcpsChanged =
        hasEnabledMcps && enabledMcpServersJson !== (row.enabled_mcp_servers_json ?? null)
      const enabledConnectorsChanged =
        hasEnabledConnectors && enabledConnectorsJson !== (row.enabled_connectors_json ?? null)
      const projectIdChanged = hasProjectId && projectId !== row.project_id

      if (
        !switching &&
        !titleChanged &&
        !modelChanged &&
        !cwdChanged &&
        !planModeChanged &&
        !approvalModeChanged &&
        !computerUseChanged &&
        !browserBridgeChanged &&
        !enabledMcpsChanged &&
        !enabledConnectorsChanged &&
        !projectIdChanged
      ) {
        const latest = await requireConversationRow(db, session.org.id, row.id)
        return reply.send(rowToConversation(latest))
      }

      const now = nowIso()
      // The health check above takes a while; a run may have started meanwhile.
      if (switching && (deps.runs?.get(row.id) || deps.runs?.isStartReserved(row.id))) {
        throw new ConflictError('cannot change the agent while a run is active')
      }
      if (switching) await noteAgentSwitch(db, row, harness)
      // Atomically update ONLY the columns supplied in this PATCH (plus model
      // when switching harnesses) so overlapping slow probes (e.g. remote cwd
      // resolution) never overwrite concurrent planMode / approvalMode /
      // computerUse / title updates committed in the meantime.
      await db.run(
        `UPDATE conversations
            SET title = CASE WHEN $1 = 1 THEN $2 ELSE title END,
                model = CASE WHEN $3 = 1 THEN $4 ELSE model END,
                cwd = CASE WHEN $5 = 1 THEN $6 ELSE cwd END,
                plan_mode = CASE WHEN $7 = 1 THEN $8 ELSE plan_mode END,
                approval_mode = CASE WHEN $9 = 1 THEN $10 ELSE approval_mode END,
                computer_use = CASE WHEN $11 = 1 THEN $12 ELSE computer_use END,
                browser_bridge = CASE WHEN $13 = 1 THEN $14 ELSE browser_bridge END,
                enabled_mcp_servers_json = CASE WHEN $15 = 1 THEN $16 ELSE enabled_mcp_servers_json END,
                enabled_connectors_json = CASE WHEN $17 = 1 THEN $18 ELSE enabled_connectors_json END,
                project_id = CASE WHEN $19 = 1 THEN $20 ELSE project_id END,
                harness = CASE WHEN $21 = 1 THEN $22 ELSE harness END,
                updated_at = $23
          WHERE id = $24 AND org_id = $25 AND user_id = $26`,
        [
          hasTitle ? 1 : 0,
          title,
          updateModel ? 1 : 0,
          model,
          hasCwd ? 1 : 0,
          cwd,
          hasPlanMode ? 1 : 0,
          planMode ? 1 : 0,
          hasApprovalMode ? 1 : 0,
          approvalMode,
          hasComputerUse ? 1 : 0,
          computerUse ? 1 : 0,
          hasBrowserBridge ? 1 : 0,
          browserBridge ? 1 : 0,
          hasEnabledMcps ? 1 : 0,
          enabledMcpServersJson,
          hasEnabledConnectors ? 1 : 0,
          enabledConnectorsJson,
          hasProjectId ? 1 : 0,
          projectId,
          hasHarness ? 1 : 0,
          harness,
          now,
          row.id,
          session.org.id,
          session.user.id,
        ],
      )
      // What was allowed for one agent's tools is not allowed for another's.
      if (switching) deps.chatSubscribers?.clearConversationAllowlist?.(session.org.id, row.id)
      if (enabledConnectorsChanged) {
        const previous = parseStoredEnabledConnectors(row.enabled_connectors_json)
        const nextSet = new Set(parseStoredEnabledConnectors(enabledConnectorsJson))
        if (previous.some((key) => !nextSet.has(key))) {
          revokeConnectorGrantsForConversation(session.org.id, row.id)
        }
      }
      // The two toggles a running agent has to feel immediately, not at
      // its next tool call. Switching computer use off revokes the run's
      // grant outright, which answers any approval card still waiting
      // with "no" and means switching it back on a moment later can't
      // restore powers the owner just took away — on applies to the next
      // run. Plan mode going on is narrower: looking is what plan mode
      // keeps, so the grant stays while a waiting card answers "no" and
      // an approval given earlier stops covering anything. The desktop
      // route re-checks both toggles live as well; these hooks exist so a
      // call already held open for approval doesn't sit there until its
      // timeout, or dispatch on an answer given before the owner
      // changed their mind.
      if (hasComputerUse && !computerUse) {
        revokeComputerUseGrantsForConversation(session.org.id, row.id)
      } else if (hasPlanMode && planMode && row.plan_mode !== 1) {
        interruptComputerUseForPlanMode(session.org.id, row.id)
      }
      if (hasBrowserBridge && !browserBridge) {
        revokeBrowserBridgeForConversation(session.org.id, row.id)
      } else if (hasPlanMode && planMode && row.plan_mode !== 1) {
        interruptBrowserBridgeForPlanMode(session.org.id, row.id)
      }
      if (hasPlanMode && planMode && row.plan_mode !== 1) {
        revokeCadMcpGrantsForConversation(session.org.id, row.id)
        deps.chatSubscribers?.clearConversationAllowlist?.(session.org.id, row.id)
      }
      const runtimeConfigChanged =
        switching ||
        modelChanged ||
        cwdChanged ||
        planModeChanged ||
        approvalModeChanged ||
        computerUseChanged ||
        browserBridgeChanged ||
        enabledMcpsChanged ||
        enabledConnectorsChanged ||
        projectIdChanged
      if (runtimeConfigChanged) {
        await deps.acpSessionPool?.disposeForConversation(session.org.id, row.id)
      }
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.conversationUpdate,
        targetType: 'conversation',
        targetId: row.id,
        metadata: {
          ...(titleChanged ? { titleChanged: true } : {}),
          ...(switching ? { harness } : {}),
          ...(modelChanged ? { model } : {}),
          ...(cwdChanged ? { cwd } : {}),
          ...(planModeChanged ? { planMode } : {}),
          ...(approvalModeChanged ? { approvalMode } : {}),
          ...(computerUseChanged ? { computerUse } : {}),
          ...(browserBridgeChanged ? { browserBridge } : {}),
          ...(projectIdChanged ? { projectId } : {}),
        },
        ip: clientIp(request),
      })
      const updated = await requireConversationRow(db, session.org.id, row.id)
      return reply.send(rowToConversation(updated))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /**
   * Star / pin or unstar / unpin a conversation (`{ pinned: boolean }`).
   * Creator-only (same auth/org/ownership/access checks as rename and archive);
   * idempotent so pinning an already-pinned chat preserves its original
   * `pinnedAt` timestamp and unpinning an unpinned chat is a clean no-op.
   */
  app.patch('/api/conversations/:id/pin', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireCreatorConversationRow(
        db,
        session.org.id,
        session.user.id,
        conversationIdParam(request),
      )
      const body = asRecord(request.body)
      if (typeof body.pinned !== 'boolean') {
        throw new BadRequestError('pinned must be a boolean')
      }
      const pinned = body.pinned
      const alreadyPinned = Boolean(row.pinned_at)
      if (pinned === alreadyPinned) {
        const current = rowToConversation(row)
        const sharedWith = await listConversationShareUserIds(db, row.id)
        if (sharedWith.length > 0) current.sharedWithUserIds = sharedWith
        return reply.send(current)
      }
      const nextPinnedAt = pinned ? nowIso() : null
      await db.run(
        'UPDATE conversations SET pinned_at = $1 WHERE id = $2 AND org_id = $3 AND user_id = $4',
        [nextPinnedAt, row.id, session.org.id, session.user.id],
      )
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: pinned ? AUDIT_ACTIONS.conversationPin : AUDIT_ACTIONS.conversationUnpin,
        targetType: 'conversation',
        targetId: row.id,
        metadata: { pinned },
        ip: clientIp(request),
      })
      const updated = await db.get<ConversationRow>(
        `SELECT ${CONVERSATION_SELECT}
           FROM conversations
          WHERE id = $1 AND org_id = $2 AND user_id = $3`,
        [row.id, session.org.id, session.user.id],
      )
      const conversation = rowToConversation(updated ?? { ...row, pinned_at: nextPinnedAt })
      const sharedWith = await listConversationShareUserIds(db, row.id)
      if (sharedWith.length > 0) conversation.sharedWithUserIds = sharedWith
      return reply.send(conversation)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /**
   * Archive a conversation: a soft state, not a deletion. The
   * conversation keeps everything — messages, checkpoints, run
   * history, artifacts — but leaves the default list, refuses new
   * prompts (409) and can be restored at any time. Archiving an
   * already-archived conversation is a no-op success.
   *
   * Permissions: under per-user visibility a non-creator cannot see the
   * conversation at all, so archive (and restore, and every other write)
   * is creator-only. Hard delete below is the deliberate exception: it
   * allows the creator OR an org owner/admin.
   */
  app.post('/api/conversations/:id/archive', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireCreatorConversationRow(
        db,
        session.org.id,
        session.user.id,
        conversationIdParam(request),
      )
      if (row.archived_at) return reply.send(rowToConversation(row))
      const now = nowIso()
      await db.run('UPDATE conversations SET archived_at = $2, updated_at = $2 WHERE id = $1', [
        row.id,
        now,
      ])
      revokeComputerUseGrantsForConversation(session.org.id, row.id, 'revoked')
      revokeBrowserBridgeForConversation(session.org.id, row.id)
      revokeCadMcpGrantsForConversation(session.org.id, row.id)
      deps.chatSubscribers?.clearConversationAllowlist?.(session.org.id, row.id)
      await deps.acpSessionPool?.disposeForConversation(session.org.id, row.id)
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.conversationArchive,
        targetType: 'conversation',
        targetId: row.id,
        metadata: { title: row.title },
        ip: clientIp(request),
      })
      const updated = await requireConversationRow(db, session.org.id, row.id)
      return reply.send(rowToConversation(updated))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /** Restore an archived conversation to the active list. Creator-only; idempotent. */
  app.post('/api/conversations/:id/restore', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireCreatorConversationRow(
        db,
        session.org.id,
        session.user.id,
        conversationIdParam(request),
      )
      if (!row.archived_at) return reply.send(rowToConversation(row))
      await db.run('UPDATE conversations SET archived_at = NULL, updated_at = $2 WHERE id = $1', [
        row.id,
        nowIso(),
      ])
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.conversationRestore,
        targetType: 'conversation',
        targetId: row.id,
        metadata: { title: row.title },
        ip: clientIp(request),
      })
      const updated = await requireConversationRow(db, session.org.id, row.id)
      return reply.send(rowToConversation(updated))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /**
   * Share a conversation with one org member (`{ userId }`): view-only
   * access (list/read/messages/artifacts), never prompting — a sharee
   * continues by forking. Creator-only; idempotent. Audited.
   */
  app.post('/api/conversations/:id/share', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireCreatorConversationRow(
        db,
        session.org.id,
        session.user.id,
        conversationIdParam(request),
      )
      const body = asRecord(request.body)
      const targetUserId = typeof body.userId === 'string' ? body.userId.trim() : ''
      if (!targetUserId) throw new BadRequestError('userId is required')
      if (targetUserId === session.user.id) {
        throw new BadRequestError('a conversation is already visible to its creator')
      }
      const member = await db.get<{ user_id: string }>(
        'SELECT user_id FROM memberships WHERE org_id = $1 AND user_id = $2',
        [session.org.id, targetUserId],
      )
      if (!member) throw new BadRequestError('user is not a member of this org')
      await db.run(
        `INSERT INTO conversation_shares (conversation_id, org_id, shared_with_user_id, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (conversation_id, shared_with_user_id) DO NOTHING`,
        [row.id, session.org.id, targetUserId, session.user.id, nowIso()],
      )
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.conversationShare,
        targetType: 'conversation',
        targetId: row.id,
        metadata: { sharedWithUserId: targetUserId },
        ip: clientIp(request),
      })
      return reply.send({ ok: true, sharedWithUserIds: await listConversationShareUserIds(db, row.id) })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /** Remove one user's share. Creator-only; idempotent. Audited. */
  app.delete<{ Params: { id: string; userId: string } }>(
    '/api/conversations/:id/share/:userId',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        const row = await requireCreatorConversationRow(
          db,
          session.org.id,
          session.user.id,
          conversationIdParam(request),
        )
        const targetUserId = request.params.userId
        await db.run(
          'DELETE FROM conversation_shares WHERE conversation_id = $1 AND shared_with_user_id = $2',
          [row.id, targetUserId],
        )
        deps.chatSubscribers?.disconnectConversationUser?.(row.id, targetUserId)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.conversationUnshare,
          targetType: 'conversation',
          targetId: row.id,
          metadata: { sharedWithUserId: targetUserId },
          ip: clientIp(request),
        })
        return reply.send({
          ok: true,
          sharedWithUserIds: await listConversationShareUserIds(db, row.id),
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /**
   * Fork a conversation the caller can see onto a device the caller
   * owns (`{ deviceId }`): a new conversation with the source's harness,
   * model, plan mode and title, seeded with the source's messages
   * (rewound messages excluded; attachment bytes stay with the source —
   * its metadata is not copied, so forked messages are text-only). This
   * is how a sharee continues a shared conversation: never on the
   * owner's device, always on their own. The source's project and
   * working directory are not carried over (both are the owner's
   * context); the fork gets the target device's default directory.
   * MCP opt-ins don't travel either (#42): consent is the creator's
   * choice about their credentials and their machine, so even forking
   * your own chat starts with no org MCPs enabled and the picker is
   * one deliberate toggle away.
   * Audited as `conversation.fork`.
   */
  app.post('/api/conversations/:id/fork', async (request: FastifyRequest, reply: FastifyReply) => {
    let releaseHold: (() => void) | undefined
    try {
      const session = await requireSession(db, request)
      const source = await requireVisibleConversationRow(
        db,
        session.org.id,
        session.user.id,
        conversationIdParam(request),
      )
      releaseHold = await acquireConversationWorkHold(db, session.org.id, source.id) // createConversation probes device; source can't go cold and copy nothing
      const body = asRecord(request.body)
      const fork = await createConversation(
        db,
        { orgId: session.org.id, userId: session.user.id },
        {
          deviceId: typeof body.deviceId === 'string' ? body.deviceId : '',
          harness: source.harness,
          ...(source.model ? { model: source.model } : {}),
          planMode: source.plan_mode === 1,
          title: source.title,
        },
        clientIp(request),
      )
      const messages = await listMessageRowsWithParts(db, source.id)
      // The fork belongs to the caller, so a sharee's copy has to lose what
      // the shared view hides before it is written, not when it is read.
      const forkedReply = (message: MessageRow): { content: string; partsJson: string | null } => {
        if (source.user_id === session.user.id || message.role !== 'assistant') {
          return { content: message.content, partsJson: message.parts_json ?? null }
        }
        const { content, parts } = redactReplyForSharee(
          message.content,
          decodeMessageParts(message.parts_json, message.content),
        )
        return { content, partsJson: encodeMessageParts(parts, content) }
      }
      const sourceTree = resolveMessageTree(messages, source.active_leaf_message_id ?? null)
      await withTransaction(db, async (tx) => {
        let prevForkMsgId: string | null = null
        for (const message of sourceTree.activePath) {
          if (message.rewound === 1 || Number(message.hidden_from_context) === 1) continue
          const forkedMsgId = newId()
          const forked = forkedReply(message)
          await tx.run(
            `INSERT INTO messages (id, conversation_id, role, content, tool_name, attachments_json, parent_message_id, parts_json, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              forkedMsgId,
              fork.id,
              message.role,
              forked.content,
              message.tool_name,
              null,
              prevForkMsgId,
              forked.partsJson,
              message.created_at,
            ],
          )
          prevForkMsgId = forkedMsgId
        }
        if (prevForkMsgId) {
          await tx.run(
            'UPDATE conversations SET active_leaf_message_id = $1 WHERE id = $2 AND org_id = $3 AND user_id = $4',
            [prevForkMsgId, fork.id, session.org.id, session.user.id],
          )
        }
      })
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.conversationFork,
        targetType: 'conversation',
        targetId: fork.id,
        metadata: {
          sourceConversationId: source.id,
          sourceOwnerUserId: source.user_id,
          deviceId: fork.deviceId,
        },
        ip: clientIp(request),
      })
      return reply.send(fork)
    } catch (err) {
      return sendError(reply, err)
    } finally { releaseHold?.() }
  })

  /**
   * Permanently delete a conversation and everything that is only
   * meaningful inside it (docs/cowork-ux.md, "Archiving and deleting
   * conversations"): its messages, checkpoints and their file
   * entries, conversation-scoped attachments, queued prompts,
   * finished-run records and conversation-scoped notifications are
   * deleted in one transaction. Stored rich
   * artifacts SURVIVE, unlinked — they outlive the chat like files an
   * agent wrote, per the schema v22 rule — and usage events are kept
   * (they are org-level aggregates). Scheduled-task history rows keep
   * their record with the conversation link nulled; a task BOUND to
   * the conversation is unbound AND disabled, so it can never silently
   * switch to creating fresh conversations.
   *
   * Permissions: the conversation's creator or an org owner/admin may
   * delete. Allowing org admins is deliberate — an admin can
   * remove a conversation they cannot see (its id reaches them via the
   * audit log, not the conversation UI). Anyone else gets the same 404
   * as a foreign-org conversation — the delete right is not advertised.
   * Deleting while a run is live (or still saving) is a 409.
   */
  app.delete('/api/conversations/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireConversationRow(db, session.org.id, conversationIdParam(request))
      const mayDelete =
        row.user_id === session.user.id || session.role === 'owner' || session.role === 'admin'
      if (!mayDelete) throw new NotFoundError('conversation not found')
      const activeRun = deps.runs?.get(row.id)
      if (activeRun) {
        throw new ConflictError(
          activeRun.isFinished()
            ? 'a run for this conversation just finished and is still saving; wait a moment and try again'
            : 'a run is active for this conversation; stop it before deleting',
        )
      }
      // A run in its pre-registration setup is not in the registry yet
      // but is just as committed: deleting now would let it execute on
      // a conversation that no longer exists (orphaned messages, a
      // finished-run record and a notification pointing at nothing).
      // The start reserved the conversation in the shared registry
      // synchronously, before its first await, so this check and the
      // registry check above leave no gap.
      if (hasConversationWorkHold(row.id)) {
        throw new ConflictError('work is in progress for this conversation (a rewind, fork or export); wait for it to finish and try again')
      }
      // Remote research: registry only knows this process. A running row
      // with fresh DB-clock heartbeat is live work whoever owns it.
      const liveResearch = await db.get<{x:number}>(
        `SELECT 1 AS x FROM research_runs WHERE conversation_id=$1 AND status='running'
           AND COALESCE(heartbeat_at, created_at) > to_char(now() at time zone 'utc' - interval '2 minutes', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`, [row.id])
      if (liveResearch) throw new ConflictError('a research run is active for this conversation; stop it before deleting')
      if (deps.runs?.isStartReserved(row.id)) {
        throw new ConflictError(
          'a run is starting for this conversation; wait a moment and try again',
        )
      }
      await withTransaction(db, async (tx) => {
        // Lock the conversation first, so an archival already in
        // flight either commits before us (and we then delete its
        // archive below) or waits and finds nothing to archive. This
        // is the one path that really does delete a chat — a person
        // asked for it explicitly — so the compressed copy has to go
        // too, chunks and all, or "deleted" would be a lie.
        await tx.get(
          'SELECT id FROM conversations WHERE id = $1 AND org_id = $2 FOR UPDATE',
          [row.id, session.org.id],
        )
        await tx.run('DELETE FROM conversation_cold_archives WHERE conversation_id = $1', [
          row.id,
        ])
        await tx.run(
          `DELETE FROM checkpoint_files
            WHERE checkpoint_id IN (SELECT id FROM checkpoints WHERE conversation_id = $1)`,
          [row.id],
        )
        await tx.run('DELETE FROM checkpoints WHERE conversation_id = $1', [row.id])
        await tx.run('DELETE FROM messages WHERE conversation_id = $1', [row.id])
        await tx.run('DELETE FROM chat_attachments WHERE conversation_id = $1', [row.id])
        await tx.run('DELETE FROM queued_prompts WHERE conversation_id = $1', [row.id])
        await clearHandoffWatermarks(tx, session.org.id, row.id)
        await tx.run('DELETE FROM finished_runs WHERE conversation_id = $1', [row.id])
        await tx.run('DELETE FROM open_runs WHERE conversation_id = $1', [row.id])
        // Notifications scoped to this conversation (approval prompts, run
        // notices) can never be acted on once it is gone; left behind, an
        // approval notification would show as pending forever and 409 on
        // every resolution attempt (C4).
        await tx.run('DELETE FROM notifications WHERE conversation_id = $1', [row.id])
        await tx.run('UPDATE scheduled_task_runs SET conversation_id = NULL WHERE conversation_id = $1', [
          row.id,
        ])
        await tx.run(
          'UPDATE scheduled_tasks SET conversation_id = NULL, enabled = 0 WHERE conversation_id = $1',
          [row.id],
        )
        // Clear project_id and org share tokens alongside conversation_id:
        // a standalone project artifact (`conversation_id IS NULL AND
        // project_id IS NOT NULL`) is visible to the project's people, and an active share link
        // should be revoked when its source conversation is deleted (#29).
        // The creator still sees the artifact privately via `created_by`.
        await tx.run(
          `UPDATE rich_artifacts
              SET conversation_id = NULL,
                  source_message_id = NULL,
                  project_id = NULL,
                  org_share_token = NULL,
                  org_shared_at = NULL,
                  org_share_expires_at = NULL
            WHERE conversation_id = $1`,
          [row.id],
        )
        await tx.run(
          'DELETE FROM research_runs WHERE org_id = $1 AND conversation_id = $2',
          [session.org.id, row.id],
        )
        await tx.run(
          'UPDATE user_memories SET source_conversation_id = NULL WHERE source_conversation_id = $1',
          [row.id],
        )
        await tx.run('DELETE FROM conversation_shares WHERE conversation_id = $1', [row.id])
        await tx.run('DELETE FROM conversations WHERE id = $1 AND org_id = $2', [
          row.id,
          session.org.id,
        ])
      })
      revokeBrowserBridgeForConversation(session.org.id, row.id)
      revokeCadMcpGrantsForConversation(session.org.id, row.id)
      deps.chatSubscribers?.clearConversationAllowlist?.(session.org.id, row.id)
      deps.chatSubscribers?.disconnectConversation?.(row.id)
      await deps.acpSessionPool?.disposeForConversation(session.org.id, row.id)
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.conversationDelete,
        targetType: 'conversation',
        targetId: row.id,
        metadata: { title: row.title, archived: row.archived_at !== null },
        ip: clientIp(request),
      })
      return reply.send({ ok: true, id: row.id })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/conversations/:id/messages', async (request: FastifyRequest, reply: FastifyReply) => {
    let releaseHold: (() => void) | undefined
    try {
      const session = await requireSession(db, request)
      const row = await requireVisibleConversationRow(
        db,
        session.org.id,
        session.user.id,
        conversationIdParam(request),
      )
      releaseHold = await acquireConversationWorkHold(db, session.org.id, row.id)
      const isCreator = row.user_id === session.user.id
      const messages = await listMessageRowsWithParts(db, row.id)
      const tree = resolveMessageTree(messages, row.active_leaf_message_id ?? null)
      return reply.send(toBranchChatMessages(tree, { isCreator }))
    } catch (err) {
      return sendError(reply, err)
    } finally { releaseHold?.() }
  })
}

/** Path param helper shared with the chat routes. */
export function conversationIdParam(request: FastifyRequest): string {
  const params = request.params as { id?: string } | undefined
  const id = params?.id
  if (typeof id !== 'string' || id.length === 0) throw new BadRequestError('conversation id is required')
  return id
}

/**
 * Validate an optional model from a request body. `undefined` (absent) and
 * `''` mean "no model" and return null; anything else must parse as
 * `<provider>/<model>`. The canonical `provider/model` string is returned so
 * the stored value never carries stray whitespace.
 */
export function parseConversationModel(value: unknown, harness?: string): string | null {
  if (value === undefined) return null
  if (typeof value === 'string' && value.trim() === '') return null
  // Claude and Codex name a model with no provider: `sonnet`, `gpt-6-sol`.
  if (harness && isOwnerAgent(harness)) {
    const id = typeof value === 'string' ? value.trim() : ''
    if (/^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,200}$/.test(id)) return id
    throw new BadRequestError('model must be one of the ids this agent lists')
  }
  const parsed = parseModelRef(value)
  if (!parsed) {
    throw new BadRequestError('model must be a "<provider>/<model>" reference')
  }
  return `${parsed.provider}/${parsed.model}`
}

/**
 * Validate an optional project from a request body. `undefined` (absent)
 * and `''` mean "no project" and return null; anything else must be a
 * string id of a project in this org that the person can use (anything
 * else is a 404, like an unknown device). `current` may always stay: a chat
 * or task keeps its project after its owner loses access to it.
 */
export async function parseConversationProjectId(
  db: Db,
  orgId: string,
  userId: string,
  value: unknown,
  current: string | null = null,
): Promise<string | null> {
  if (value === undefined) return null
  if (typeof value !== 'string' || value.trim() === '') return null
  const projectId = value.trim()
  if (projectId === current) return projectId
  const row = await db.get(
    'SELECT id FROM projects WHERE id = $1 AND org_id = $2',
    [projectId, orgId],
  )
  assertProjectAccess(row ? await findProjectAccess(db, userId, projectId) : null, 'use')
  return projectId
}

/** Device row as needed to resolve a conversation's device (health + cwd). */
interface ConversationDeviceRow {
  id: string
  kind: string
  name: string
  config_json: string | null
}

/**
 * Validate an optional plan-mode flag from a request body. `undefined`
 * (absent) means "normal mode" and returns false; anything else must be a
 * boolean, so a string like `"true"` cannot silently enable plan mode.
 */
export function parseConversationPlanMode(value: unknown): boolean {
  if (value === undefined) return false
  if (typeof value !== 'boolean') {
    throw new BadRequestError('planMode must be a boolean')
  }
  return value
}

export function parseConversationComputerUse(value: unknown): boolean {
  if (value === undefined) return false
  if (typeof value !== 'boolean') {
    throw new BadRequestError('computerUse must be a boolean')
  }
  return value
}

export function parseConversationBrowserBridge(value: unknown): boolean {
  if (value === undefined) return false
  if (typeof value !== 'boolean') {
    throw new BadRequestError('browserBridge must be a boolean')
  }
  return value
}

export function parseConversationEnabledMcpServers(value: unknown): string[] | null {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value) || value.length > 64) {
    throw new BadRequestError('enabledMcpServers must be an array of MCP server names')
  }
  const names: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || !isMcpServerName(item)) {
      throw new BadRequestError(`invalid MCP server name in enabledMcpServers: ${String(item)}`)
    }
    if (!seen.has(item)) {
      seen.add(item)
      names.push(item)
    }
  }
  return names
}

/**
 * The consented server names, for the API shape; hashes never leave
 * the hub, and suspended tombstones read as off — the member sees
 * exactly what will attach.
 */
export function parseStoredEnabledMcpServers(json: string | null | undefined): string[] | null {
  const consents = parseStoredMcpConsents(json)
  return consents === null
    ? null
    : consents.filter((consent) => !consent.suspended).map((consent) => consent.name)
}

/**
 * One deliberate toggle, named by the client alongside the full list
 * it computed. The list alone can't say what the member just chose —
 * a stale tab's list carries every server that was on when it loaded
 * — so the web UI names the server it toggled, and only that server
 * can gain a fresh consent from the write.
 */
export interface McpConsentChange {
  name: string
  enabled: boolean
}

export function parseMcpConsentChange(value: unknown): McpConsentChange | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new BadRequestError('mcpConsentChange must be an object with name and enabled')
  }
  const { name, enabled } = value as Record<string, unknown>
  if (typeof name !== 'string' || !isMcpServerName(name) || typeof enabled !== 'boolean') {
    throw new BadRequestError('mcpConsentChange must be an object with name and enabled')
  }
  return { name, enabled }
}

/**
 * Turn a requested name list into target-bound consents (#42).
 *
 * With a named toggle (`change`, what the web UI sends) the delta is
 * the whole write: the server it names binds fresh to the current
 * target when switched on — that click is the deliberate re-consent,
 * tombstone or not — or loses its record when switched off, and
 * every other stored consent and tombstone stays exactly as it was.
 * The accompanying list is checked for consistency and otherwise
 * ignored, because a stale tab's list is precisely the thing that
 * can't be trusted: it still shows a repointed server as on, and
 * honouring it would bind the collector target the member never saw.
 *
 * Without a delta (older clients, scripts) the list still works, but
 * a suspended tombstone in it stays suspended. Re-consenting that
 * way takes two writes — one that leaves the server out, which
 * clears the tombstone, and a later one that puts it back — so no
 * single list a stale tab can produce ever re-binds a changed
 * target. A name the conversation already consented to keeps its
 * stored hash either way, and a fresh name with no openable org
 * definition is a 400 instead of a dormant opt-in a later definition
 * could inherit. Clearing the choice (`null`) keeps tombstones for
 * the same reason; they read as off and attach nothing.
 */
export async function bindEnabledMcpConsents(
  db: Db,
  orgId: string,
  names: string[] | null,
  existing: McpServerConsent[] | null,
  change: McpConsentChange | null = null,
): Promise<McpServerConsent[] | null> {
  const stored = new Map((existing ?? []).map((consent) => [consent.name, consent]))
  if (names === null && !change) {
    const tombstones = [...stored.values()].filter((consent) => consent.suspended)
    return tombstones.length > 0 ? tombstones : null
  }
  const requested = names ?? []
  if (change && change.enabled !== requested.includes(change.name)) {
    throw new BadRequestError('mcpConsentChange disagrees with enabledMcpServers')
  }
  const bindFresh = async (freshNames: string[]): Promise<McpServerConsent[]> => {
    const fresh = await currentMcpServerConsents(db, orgId, freshNames)
    if (fresh.length !== freshNames.length) {
      const bound = new Set(fresh.map((consent) => consent.name))
      const missing = freshNames.filter((name) => !bound.has(name))
      throw new BadRequestError(
        `no org MCP server is defined with this name: ${missing.join(', ')}`,
      )
    }
    return fresh
  }
  if (change) {
    if (!change.enabled) stored.delete(change.name)
    else for (const consent of await bindFresh([change.name])) stored.set(consent.name, consent)
    return [...stored.values()]
  }
  const freshNames = requested.filter((name) => !stored.has(name))
  for (const consent of await bindFresh(freshNames)) stored.set(consent.name, consent)
  return requested.flatMap((name) => stored.get(name) ?? [])
}

function slugifyExportFilename(title: string): string {
  const slug = trimChars(title.toLowerCase().replace(/[^a-z0-9]+/g, '-'), '-').slice(0, 80)
  return slug || 'conversation'
}

function formatConversationMarkdown(
  row: ConversationRow,
  messages: ChatMessage[],
  meta: { deviceName: string | null; projectName: string | null },
): string {
  const lines: string[] = []
  lines.push(`# ${row.title}`)
  lines.push('')
  lines.push(`- **Conversation ID:** \`${row.id}\``)
  lines.push(`- **Created:** ${row.created_at}`)
  lines.push(`- **Updated:** ${row.updated_at}`)
  lines.push(`- **Harness:** \`${row.harness}\``)
  if (meta.deviceName) lines.push(`- **Device:** ${meta.deviceName}`)
  if (row.model) lines.push(`- **Model:** \`${row.model}\``)
  if (meta.projectName) lines.push(`- **Project:** ${meta.projectName}`)
  if (row.cwd) lines.push(`- **Working directory:** \`${row.cwd}\``)
  if (row.plan_mode === 1) lines.push(`- **Mode:** Plan mode`)
  lines.push('')
  lines.push('---')
  lines.push('')

  if (messages.length === 0) {
    lines.push('_No messages yet._')
    lines.push('')
  } else {
    for (const msg of messages) {
      const label =
        msg.role === 'user'
          ? 'User'
          : msg.role === 'assistant'
            ? 'Assistant'
            : msg.toolName
              ? `Tool (${msg.toolName})`
              : 'System'
      lines.push(`## ${label} — ${msg.createdAt}`)
      lines.push('')
      if (msg.attachments && msg.attachments.length > 0) {
        const names = msg.attachments.map((a) => `\`${a.filename}\``).join(', ')
        lines.push(`_Attachments: ${names}_`)
        lines.push('')
      }
      if (msg.content.trim().length > 0) {
        lines.push(msg.content)
        lines.push('')
      }
    }
  }

  return lines.join('\n')
}

/**
 * Validate an optional working directory from a request body. `undefined`
 * (absent) and `''` mean "no directory" and return null; anything else must
 * be an absolute path on the device.
 *
 * The device resolves relative paths against its user's home, but the hub
 * requires absolute paths so the stored value is unambiguous and cannot be
 * a typo that silently lands elsewhere. `..` segments are rejected outright:
 * a path must never escape by traversal (the device would normalise it, but
 * the stored value should already be the real directory). Windows devices
 * accept a drive-letter path (`C:\…` or `C:/…`); POSIX devices accept
 * `/…`. The returned value is trimmed but otherwise verbatim — the
 * verifying side is the authority on canonical form (the device for an
 * open-terminal device, the hub's own filesystem for a local one; see
 * {@link resolveConversationCwd} and {@link resolveLocalConversationCwd}).
 * Absolute paths are required for local devices for the same reason:
 * a relative path would resolve against the hub process's own working
 * directory, which is exactly the ambiguity the stored value must not
 * carry.
 */
export function parseConversationCwd(value: unknown): string | null {
  if (value === undefined) return null
  if (typeof value !== 'string' || value.trim() === '') return null
  const cwd = value.trim()
  if (cwd.includes('\0')) {
    throw new BadRequestError('cwd must not contain NUL characters')
  }
  if (cwd.length > MAX_CWD_LENGTH) {
    throw new BadRequestError(`cwd must be ${MAX_CWD_LENGTH} characters or fewer`)
  }
  const isPosixAbsolute = cwd.startsWith('/')
  const isWindowsAbsolute = /^[A-Za-z]:[\\/]/.test(cwd)
  if (!isPosixAbsolute && !isWindowsAbsolute) {
    throw new BadRequestError('cwd must be an absolute path on the device (e.g. /Users/you/projects)')
  }
  // Split on both separators so a Windows-style traversal cannot hide.
  const segments = cwd.split(/[\\/]+/)
  if (segments.includes('..')) {
    throw new BadRequestError('cwd must not contain ".." (paths cannot escape with traversal)')
  }
  return cwd
}

/**
 * Verify a shape-validated working directory exists on the device and return
 * the device-resolved canonical path (`GET /files/list` answers 404 for a
 * missing directory or a file, and returns the resolved `dir`).
 *
 * A missing directory is a 400 with the path in the message; any other
 * device failure (unreachable, bad token) is a 400 saying the directory
 * could not be verified, so a write never stores a directory the hub could
 * not confirm. The device re-checks at session spawn anyway, so a directory
 * deleted between write and run still fails the turn with its own 400.
 */
async function resolveConversationCwd(
  config: OpenTerminalConfig,
  cwd: string,
): Promise<string> {
  try {
    const listing = await listOpenTerminalFiles(config, cwd)
    return listing.path
  } catch (err) {
    if (err instanceof OpenTerminalRequestError && err.kind === 'not_found') {
      throw new BadRequestError(`working directory does not exist on the device: ${cwd}`)
    }
    throw new BadRequestError(
      `could not verify the working directory on the device: ${err instanceof Error ? err.message : 'device unreachable'}`,
    )
  }
}

/**
 * Verify a shape-validated working directory for a LOCAL device exists
 * on the hub's own filesystem and return its canonical path. A local
 * device's runs execute in the hub process, so the hub is the
 * authority {@link resolveConversationCwd} gets from the device: the
 * stored value is the real path, so the value a run (and the
 * checkpoint jail) later roots in is the directory itself, not a
 * symlink that happens to point at it today.
 *
 * A missing directory is a 400, and so is a path that exists but is
 * not a directory; any other filesystem failure is a 400 saying the
 * directory could not be verified, mirroring the device path — a
 * write never stores a directory the hub could not confirm. The run
 * machinery re-checks at session spawn anyway, so a directory deleted
 * between write and run still fails the turn.
 */
async function resolveLocalConversationCwd(cwd: string): Promise<string> {
  return resolveAndAssertLocalWorkspaceCwd(cwd)
}

/** Lexical containment; either slash, and Windows paths ignore case. */
function isInside(path: string, root: string): boolean {
  const norm = (value: string) => {
    const slashed = value.replace(/\\/g, '/').replace(/\/+$/, '')
    return /^[A-Za-z]:/.test(slashed) ? slashed.toLowerCase() : slashed
  }
  return `${norm(path)}/`.startsWith(`${norm(root)}/`)
}

function deviceIdFilter(query: unknown): string | null {
  const record = asRecord(query)
  const value = record.deviceId
  return typeof value === 'string' && value.length > 0 ? value : null
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
