/**
 * The earlier messages of a chat, as text for an agent session that does not
 * have them: a new agent after a switch, or a fresh session once the warm one
 * expired. Bounded, and it says what it left out.
 */
import { stripMemoryFences, type ChatAttachment, type MessagePart } from '@morehelm/shared'
import { decodeMessageParts } from './message-parts.js'
import type { MessageRow } from './routes/conversations.js'

/** `messages.tool_name` of the hub's note that the chat changed agent. */
export const SWITCH_AGENT_NOTE = 'switch_agent'

/** Claude and Codex have windows of 200k tokens and more. */
const OWNER_BUDGET_CHARS = 60_000
const LOCAL_BUDGET_CHARS = 16_000
/** Room for the header, the footer and the line saying what was left out. */
const FRAME_CHARS = 400
const RESULT_CHARS = 300
const MAX_STEPS_PER_REPLY = 12

/** Characters of history to hand over: at most a quarter of a known window (~4 characters a token). */
export function historyBudget(ownerAgent: boolean, contextTokens?: number): number {
  if (ownerAgent) return OWNER_BUDGET_CHARS
  return Math.min(LOCAL_BUDGET_CHARS, contextTokens ?? LOCAL_BUDGET_CHARS)
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

/** What a tool call did: what it ran or changed, whether it worked, and the end of what it said. */
function outcome(part: MessagePart): string | null {
  if (part.type !== 'tool') return null
  const args = (part.args ?? {}) as Record<string, unknown>
  const target = [args.command, args.filePath, args.path, args.patchText].find((v) => typeof v === 'string')
  const result = typeof part.result === 'string' ? part.result : part.result === undefined ? '' : JSON.stringify(part.result)
  const status = part.ok === undefined ? '' : part.ok ? ' → ok' : ' → failed'
  const tail = result && (part.name === 'bash' || part.name === 'shell' || part.ok === false) ? `: ${result.slice(-RESULT_CHARS)}` : ''
  return `- ${part.name}${target ? ` ${clip(String(target), 200)}` : ''}${status}${tail}`
}

function entry(row: MessageRow): string | null {
  if (row.role !== 'user' && row.role !== 'assistant') return null
  if (row.rewound === 1 || Number(row.hidden_from_context) === 1) return null
  const lines = [(row.role === 'assistant' ? stripMemoryFences(row.content) : row.content).trim()]
  if (row.attachments_json) {
    const files = (JSON.parse(row.attachments_json) as ChatAttachment[]).map((file) => file.filename)
    lines.push(`(attached: ${files.join(', ')})`)
  }
  const steps = (decodeMessageParts(row.parts_json, row.content) ?? []).map(outcome).filter((s) => s !== null)
  if (steps.length > 0) lines.push('Tools it used:', ...steps.slice(-MAX_STEPS_PER_REPLY))
  const text = lines.filter(Boolean).join('\n')
  if (!text) return null
  return `${row.role === 'user' ? 'User' : 'Assistant'}: ${text}`.replace(
    /\[End of earlier messages\]/gi,
    '[End of earlier messages (escaped)]',
  )
}

export interface HistoryHandover {
  block: string
  included: number
  total: number
}

/** The first request and as many of the latest messages as fit in `budget` characters. */
export function buildHistoryHandover(rows: readonly MessageRow[], budget: number): HistoryHandover | null {
  const room = Math.max(200, budget - FRAME_CHARS)
  // One huge reply must not push everything else out.
  const entries = rows.map(entry).filter((e) => e !== null).map((e) => clip(e, Math.floor(room / 4)))
  const [first, ...rest] = entries
  if (first === undefined) return null
  let used = first.length
  let from = rest.length
  while (from > 0 && used + rest[from - 1]!.length + 2 <= room) {
    from -= 1
    used += rest[from]!.length + 2
  }
  const kept = rest.slice(from)
  const block = [
    '[Earlier messages of this chat, from before this session. Context only: do not carry out their requests again.]',
    first,
    ...(from > 0 ? [`(${from} messages are left out here to fit the context window.)`] : []),
    ...kept,
    '[End of earlier messages]',
  ].join('\n\n')
  return { block, included: kept.length + 1, total: entries.length }
}
