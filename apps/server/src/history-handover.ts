/**
 * Context handoffs across agent switches and cold session starts:
 * - Model-window-aware budgets reserving explicit token allowances for current
 *   turn image/file attachments, prompt text, and response headroom.
 * - Per-harness handoff watermarks so A -> B -> A switches send compact
 *   `delta_since_target_last_seen` updates instead of repeating full history.
 * - Non-destructive, secret-free idle context compaction summaries.
 */
import { stripMemoryFences, type ChatAttachment, type MessagePart } from '@morehelm/shared'
import { nowIso, type Db } from './db.js'
import { decodeMessageParts } from './message-parts.js'
import type { MessageRow } from './routes/conversations.js'

/** `messages.tool_name` of the hub's note that the chat changed agent. */
export const SWITCH_AGENT_NOTE = 'switch_agent'

const CHARS_PER_TOKEN = 4
/** Default assumed context windows when a model does not advertise one explicitly. */
const DEFAULT_OWNER_CONTEXT_TOKENS = 200_000
const DEFAULT_LOCAL_CONTEXT_TOKENS = 32_000
/** Minimum and maximum character budgets for a handover block. */
const MIN_HISTORY_BUDGET_CHARS = 1_200
const MAX_HISTORY_BUDGET_CHARS = 240_000
/** Explicit token reserves for multimodal & file attachments on the active turn. */
const IMAGE_ATTACHMENT_RESERVE_TOKENS = 4_096
const FILE_ATTACHMENT_RESERVE_TOKENS = 2_048
const MAX_FILE_ATTACHMENT_RESERVE_TOKENS = 8_192
/** Headroom reserved for the model's reply, system instructions, and tool schemas. */
const WORK_RESERVE_MIN_TOKENS = 4_096
const WORK_RESERVE_MAX_TOKENS = 32_000
/** At most 35% of remaining usable window goes to handover history. */
const HANDOVER_WINDOW_SHARE = 0.35

/** Room for the header, the footer, and the line saying what was left out. */
const FRAME_CHARS = 450
const DEFAULT_RESULT_CHARS = 300
const MAX_STEPS_PER_REPLY = 12

export interface HistoryBudgetAttachmentHint {
  mimeType?: string
  sizeBytes?: number
}

export interface HistoryBudgetOptions {
  /** Model's served/known context window in tokens, when known. */
  contextTokens?: number
  /** Character length of the active turn's assembled prompt text. */
  promptChars?: number
  /** Attachments included on the active turn for multimodal/file token reservation. */
  attachments?: readonly HistoryBudgetAttachmentHint[]
  /** Optional explicit per-tool-call output character cap. */
  maxToolOutputChars?: number
}

export interface HistoryBudgetPlan {
  /** Final character budget for the handover block. */
  budgetChars: number
  /** Effective context window (tokens) used for planning. */
  contextTokens: number
  /** Tokens reserved for image and file attachments on the active turn. */
  attachmentReserveTokens: number
  /** Tokens reserved for the active turn's prompt text. */
  promptReserveTokens: number
  /** Tokens reserved for model response and tool execution headroom. */
  workReserveTokens: number
  /** Per-tool-call output character cap scaled to the available budget. */
  toolOutputCapChars: number
}

/**
 * Compute a model-window-aware and attachment-aware handover budget plan.
 * Reserving tokens for images, attached files, current prompt text, and reply
 * headroom prevents handover blocks from crowding out active-turn context.
 */
export function computeHistoryBudgetPlan(
  ownerAgent: boolean,
  options: HistoryBudgetOptions = {},
): HistoryBudgetPlan {
  const rawContext = options.contextTokens
  const contextTokens =
    typeof rawContext === 'number' && Number.isFinite(rawContext) && rawContext > 0
      ? Math.floor(rawContext)
      : ownerAgent
        ? DEFAULT_OWNER_CONTEXT_TOKENS
        : DEFAULT_LOCAL_CONTEXT_TOKENS

  const promptChars =
    typeof options.promptChars === 'number' && Number.isFinite(options.promptChars) && options.promptChars > 0
      ? Math.floor(options.promptChars)
      : 0
  const promptReserveTokens = Math.ceil(promptChars / CHARS_PER_TOKEN)

  let attachmentReserveTokens = 0
  for (const att of options.attachments ?? []) {
    if (typeof att.mimeType === 'string' && att.mimeType.toLowerCase().startsWith('image/')) {
      attachmentReserveTokens += IMAGE_ATTACHMENT_RESERVE_TOKENS
    } else {
      const sizeBytes =
        typeof att.sizeBytes === 'number' && Number.isFinite(att.sizeBytes) && att.sizeBytes > 0
          ? att.sizeBytes
          : 0
      const estimated = Math.max(FILE_ATTACHMENT_RESERVE_TOKENS, Math.ceil(sizeBytes / 16))
      attachmentReserveTokens += Math.min(MAX_FILE_ATTACHMENT_RESERVE_TOKENS, estimated)
    }
  }

  const workReserveTokens = Math.min(
    WORK_RESERVE_MAX_TOKENS,
    Math.max(WORK_RESERVE_MIN_TOKENS, Math.floor(contextTokens * 0.25)),
  )
  const availableTokens = Math.max(
    0,
    contextTokens - workReserveTokens - promptReserveTokens - attachmentReserveTokens,
  )
  const handoverTokens = Math.floor(availableTokens * HANDOVER_WINDOW_SHARE)
  const floorChars = Math.min(
    MIN_HISTORY_BUDGET_CHARS,
    Math.max(600, Math.floor(contextTokens * CHARS_PER_TOKEN * 0.1)),
  )
  const budgetChars = Math.min(
    MAX_HISTORY_BUDGET_CHARS,
    Math.max(floorChars, handoverTokens * CHARS_PER_TOKEN),
  )

  const toolOutputCapChars =
    typeof options.maxToolOutputChars === 'number' &&
    Number.isFinite(options.maxToolOutputChars) &&
    options.maxToolOutputChars > 0
      ? Math.floor(options.maxToolOutputChars)
      : Math.min(800, Math.max(120, Math.floor(budgetChars / 40)))

  return {
    budgetChars,
    contextTokens,
    attachmentReserveTokens,
    promptReserveTokens,
    workReserveTokens,
    toolOutputCapChars,
  }
}

/** Characters of history to hand over for the given model window and active turn. */
export function historyBudget(
  ownerAgent: boolean,
  contextTokens?: number,
  options?: Omit<HistoryBudgetOptions, 'contextTokens'>,
): number {
  return computeHistoryBudgetPlan(ownerAgent, { ...options, contextTokens }).budgetChars
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text)

/** What a tool call did: what it ran or changed, whether it worked, and the end of what it said. */
function outcome(part: MessagePart, toolOutputCapChars: number): string | null {
  if (part.type !== 'tool') return null
  const args = (part.args ?? {}) as Record<string, unknown>
  const target = [args.command, args.filePath, args.path, args.patchText].find((v) => typeof v === 'string')
  const result =
    typeof part.result === 'string'
      ? part.result
      : part.result === undefined
        ? ''
        : JSON.stringify(part.result)
  const status = part.ok === undefined ? '' : part.ok ? ' → ok' : ' → failed'
  const tail =
    result && (part.name === 'bash' || part.name === 'shell' || part.ok === false)
      ? `: ${result.slice(-toolOutputCapChars)}`
      : ''
  return `- ${part.name}${target ? ` ${clip(String(target), 200)}` : ''}${status}${tail}`
}

function formatEntry(row: MessageRow, toolOutputCapChars: number): { id: string; text: string } | null {
  if (row.role !== 'user' && row.role !== 'assistant') return null
  if (row.rewound === 1 || Number(row.hidden_from_context) === 1) return null
  const lines = [(row.role === 'assistant' ? stripMemoryFences(row.content) : row.content).trim()]
  if (row.attachments_json) {
    try {
      const parsed = JSON.parse(row.attachments_json) as ChatAttachment[]
      if (Array.isArray(parsed) && parsed.length > 0) {
        const files = parsed.map((file) => file.filename).filter(Boolean)
        if (files.length > 0) lines.push(`(attached: ${files.join(', ')})`)
      }
    } catch {
      /* ignore malformed attachment metadata */
    }
  }
  const steps = (decodeMessageParts(row.parts_json, row.content) ?? [])
    .map((part) => outcome(part, toolOutputCapChars))
    .filter((s): s is string => s !== null)
  if (steps.length > 0) lines.push('Tools it used:', ...steps.slice(-MAX_STEPS_PER_REPLY))
  const text = lines.filter(Boolean).join('\n')
  if (!text) return null
  return {
    id: row.id,
    text: `${row.role === 'user' ? 'User' : 'Assistant'}: ${text}`.replace(
      /\[End of earlier messages\]/gi,
      '[End of earlier messages (escaped)]',
    ),
  }
}

export type HistoryHandoverMode = 'full' | 'delta_since_target_last_seen'

export interface HistoryHandoverOptions {
  /** Last message id observed by the target harness, enabling compact delta handoffs. */
  lastSeenMessageId?: string | null
  /** Per-tool-call output character cap (defaults to 300). */
  toolOutputCapChars?: number
  /** Optional bounded summary of omitted earlier turns (e.g. from idle compaction). */
  compactionSummary?: string | null
}

export interface HistoryHandover {
  block: string
  included: number
  total: number
  mode: HistoryHandoverMode
  omitted: number
  latestMessageId?: string
}

/**
 * Build a bounded handover block from `rows` within `budget` characters.
 *
 * When `options.lastSeenMessageId` matches a message on the active path, emits a
 * compact `delta_since_target_last_seen` block carrying only turns after that
 * watermark (or `null` if the target harness is already caught up). When the
 * watermark is absent or no longer on the active path (e.g. after branching or
 * rewind), falls back cleanly to `full` mode.
 */
export function buildHistoryHandover(
  rows: readonly MessageRow[],
  budget: number,
  options: HistoryHandoverOptions = {},
): HistoryHandover | null {
  const toolOutputCapChars = options.toolOutputCapChars ?? DEFAULT_RESULT_CHARS
  const room = Math.max(200, budget - FRAME_CHARS)
  const entryCap = Math.max(120, Math.floor(room / 4))

  if (options.lastSeenMessageId) {
    const watermarkIdx = rows.findIndex((row) => row.id === options.lastSeenMessageId)
    if (watermarkIdx >= 0) {
      const deltaEntries = rows
        .slice(watermarkIdx + 1)
        .map((row) => formatEntry(row, toolOutputCapChars))
        .filter((e): e is { id: string; text: string } => e !== null)
        .map((e) => ({ id: e.id, text: clip(e.text, entryCap) }))
      if (deltaEntries.length === 0) return null

      let used = 0
      let from = deltaEntries.length
      while (from > 0) {
        const candidate = deltaEntries[from - 1]!.text
        const addition = candidate.length + (used > 0 ? 2 : 0)
        if (used + addition > room && from < deltaEntries.length) break
        from -= 1
        used += addition
      }
      const kept = deltaEntries.slice(from)
      const omitted = deltaEntries.length - kept.length
      const block = [
        "[Delta updates since this agent's last turn in this chat. Earlier messages before this point are already in your session history. Context only: do not carry out their requests again.]",
        ...(omitted > 0 ? [`(${omitted} earlier delta messages are left out here to fit the context window.)`] : []),
        ...kept.map((e) => e.text),
        '[End of earlier messages]',
      ].join('\n\n')
      return {
        block,
        included: kept.length,
        total: deltaEntries.length,
        mode: 'delta_since_target_last_seen',
        omitted,
        latestMessageId: kept[kept.length - 1]?.id,
      }
    }
  }

  const entries = rows
    .map((row) => formatEntry(row, toolOutputCapChars))
    .filter((e): e is { id: string; text: string } => e !== null)
    .map((e) => ({ id: e.id, text: clip(e.text, entryCap) }))
  const [first, ...rest] = entries
  if (first === undefined) return null

  const summaryBlock =
    options.compactionSummary && options.compactionSummary.trim().length > 0
      ? clip(
          options.compactionSummary
            .trim()
            .replace(/\[End of earlier messages\]/gi, '[End of earlier messages (escaped)]'),
          Math.floor(room / 3),
        )
      : null

  let used = first.text.length + (summaryBlock ? summaryBlock.length + 2 : 0)
  let from = rest.length
  while (from > 0 && used + rest[from - 1]!.text.length + 2 <= room) {
    from -= 1
    used += rest[from]!.text.length + 2
  }
  const kept = rest.slice(from)
  const omitted = from
  const block = [
    '[Earlier messages of this chat, from before this session. Context only: do not carry out their requests again.]',
    first.text,
    ...(omitted > 0 && summaryBlock ? [summaryBlock] : []),
    ...(omitted > 0 ? [`(${omitted} messages are left out here to fit the context window.)`] : []),
    ...kept.map((e) => e.text),
    '[End of earlier messages]',
  ].join('\n\n')
  return {
    block,
    included: kept.length + 1,
    total: entries.length,
    mode: 'full',
    omitted,
    latestMessageId: (kept[kept.length - 1] ?? first).id,
  }
}

/* ------------------------------------------------------------------------ */
/* Idle context compaction helper                                            */
/* ------------------------------------------------------------------------ */

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}={0,2}/gi,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g,
  /\bovk_[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
]

function redactSecretsForCompaction(value: string): string {
  let out = value
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '[redacted]')
  }
  return out
}

export interface IdleCompactionCheckOptions {
  /** Idle elapsed time in ms (optional; checked against `minIdleMs` when supplied). */
  idleSinceMs?: number
  /** Minimum idle duration before compacting (default 10 min). */
  minIdleMs?: number
  /** Minimum eligible message count before compacting (default 12). */
  minMessages?: number
}

/** True when a conversation's active path has grown past its handover budget and warrants idle compaction. */
export function shouldCompactIdleConversation(
  rows: readonly MessageRow[],
  budgetChars: number,
  options: IdleCompactionCheckOptions = {},
): boolean {
  const minMessages = options.minMessages ?? 12
  const minIdleMs = options.minIdleMs ?? 10 * 60_000
  if (typeof options.idleSinceMs === 'number' && options.idleSinceMs < minIdleMs) {
    return false
  }
  const eligible = rows
    .map((row) => formatEntry(row, DEFAULT_RESULT_CHARS))
    .filter((e): e is { id: string; text: string } => e !== null)
  if (eligible.length < minMessages) return false
  const totalChars = eligible.reduce((sum, e) => sum + e.text.length + 2, 0)
  return totalChars > budgetChars
}

export interface IdleCompactionSummary {
  /** Bounded, secret-free summary covering the compacted prefix. */
  summary: string
  /** Number of eligible messages condensed into `summary`. */
  compactedMessageCount: number
  /** Number of recent eligible messages left uncompacted for verbatim handover. */
  keptRecentCount: number
  /** Last message id covered by the compacted summary. */
  coversThroughMessageId: string
  /** Estimated tokens consumed by `summary`. */
  estimatedTokens: number
}

/**
 * Produce a non-destructive, secret-free digest of the older turns of an idle
 * conversation so cold restarts preserve goals, milestones, and tool touchpoints
 * without deleting or mutating stored messages.
 */
export function buildIdleCompactionSummary(
  rows: readonly MessageRow[],
  options: { maxChars?: number; keepRecentCount?: number; toolOutputCapChars?: number } = {},
): IdleCompactionSummary | null {
  const maxChars = Math.max(400, options.maxChars ?? 3_200)
  const keepRecentCount = Math.max(2, options.keepRecentCount ?? 6)
  const toolCap = options.toolOutputCapChars ?? 160

  const eligible = rows.filter(
    (row) =>
      (row.role === 'user' || row.role === 'assistant') &&
      row.rewound !== 1 &&
      Number(row.hidden_from_context) !== 1 &&
      row.content.trim().length > 0,
  )
  if (eligible.length <= keepRecentCount) return null

  const compacted = eligible.slice(0, eligible.length - keepRecentCount)
  const lastCompacted = compacted[compacted.length - 1]!

  const lines: string[] = [
    `[Idle context summary covering ${compacted.length} earlier messages]`,
  ]
  const firstUser = compacted.find((m) => m.role === 'user')
  if (firstUser) {
    const cleanGoal = redactSecretsForCompaction(firstUser.content.replace(/\s+/g, ' ').trim())
    lines.push(`Initial request: ${clip(cleanGoal, 240)}`)
  }

  const userTurns = compacted
    .filter((m) => m.role === 'user' && m.id !== firstUser?.id)
    .slice(-8)
  if (userTurns.length > 0) {
    lines.push('Key user requests covered:')
    for (const turn of userTurns) {
      const clean = redactSecretsForCompaction(turn.content.replace(/\s+/g, ' ').trim())
      lines.push(`- ${clip(clean, 160)}`)
    }
  }

  const toolNotes = new Set<string>()
  for (const msg of compacted) {
    if (msg.role !== 'assistant') continue
    const parts = decodeMessageParts(msg.parts_json, msg.content) ?? []
    for (const part of parts) {
      const line = outcome(part, toolCap)
      if (line) {
        toolNotes.add(redactSecretsForCompaction(clip(line, 180)))
        if (toolNotes.size >= 10) break
      }
    }
    if (toolNotes.size >= 10) break
  }
  if (toolNotes.size > 0) {
    lines.push('Notable tools & outcomes:', ...toolNotes)
  }

  const footer = '[End of idle context summary]'
  let body = lines.join('\n')
  const budgetForBody = maxChars - footer.length - 1
  if (body.length > budgetForBody) {
    body = clip(body, budgetForBody)
  }
  const summary = `${body}\n${footer}`

  return {
    summary,
    compactedMessageCount: compacted.length,
    keptRecentCount: eligible.length - compacted.length,
    coversThroughMessageId: lastCompacted.id,
    estimatedTokens: Math.ceil(summary.length / CHARS_PER_TOKEN),
  }
}

/* ------------------------------------------------------------------------ */
/* Persisted per-harness handoff watermarks                                  */
/* ------------------------------------------------------------------------ */

/** Last message id observed by `harness` in `conversationId`, or null when unseen. */
export async function readHandoffWatermark(
  db: Db,
  orgId: string,
  conversationId: string,
  harness: string,
): Promise<string | null> {
  const row = await db.get<{ last_message_id: string }>(
    `SELECT last_message_id
       FROM conversation_handoff_watermarks
      WHERE conversation_id = $1 AND org_id = $2 AND harness = $3`,
    [conversationId, orgId, harness],
  )
  return row?.last_message_id ?? null
}

/** Record the latest message id observed by `harness` in `conversationId`. */
export async function recordHandoffWatermark(
  db: Db,
  orgId: string,
  conversationId: string,
  harness: string,
  lastMessageId: string,
): Promise<void> {
  if (!lastMessageId) return
  const now = nowIso()
  await db.run(
    `INSERT INTO conversation_handoff_watermarks (
       conversation_id, org_id, harness, last_message_id, updated_at
     ) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (conversation_id, harness) DO UPDATE
       SET last_message_id = EXCLUDED.last_message_id,
           updated_at      = EXCLUDED.updated_at
     WHERE conversation_handoff_watermarks.org_id = EXCLUDED.org_id`,
    [conversationId, orgId, harness, lastMessageId, now],
  )
}

/** Clear all per-harness watermarks for a conversation (e.g. on rewind, truncation, or deletion). */
export async function clearHandoffWatermarks(
  db: Db,
  orgId: string,
  conversationId: string,
): Promise<void> {
  await db.run(
    'DELETE FROM conversation_handoff_watermarks WHERE conversation_id = $1 AND org_id = $2',
    [conversationId, orgId],
  )
}
