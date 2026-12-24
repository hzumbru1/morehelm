/**
 * The ordered timeline of one assistant reply.
 *
 * An agent turn interleaves prose, thinking and tool calls. The hub stores
 * that order with the message and the chat view renders it; both build it with
 * the same pure reducer over {@link StreamEvent}, so a reloaded reply reads
 * exactly like the live one did.
 *
 * Invariant: the `text` parts, joined in order, are the reply's full text
 * (`ChatMessage.content`). Nothing is ever dropped from or added to them.
 */
import { isMarkdownFenceClose, matchMarkdownFence } from './artifacts.js'
import type { ConversationApprovalMode, DeviceSandboxMode, StreamEvent } from './index.js'

export interface MessageTextPart {
  type: 'text'
  text: string
}

export interface MessageThinkingPart {
  type: 'thinking'
  text: string
  /** True when the hub stored only the start of it. */
  truncated?: boolean
}

export interface MessageToolPart {
  type: 'tool'
  /** The agent's tool call id. Agents may reuse one, so it is not a unique key. */
  id: string
  name: string
  args: unknown
  /** Absent until a result arrived (or for good, when the run ended first). */
  ok?: boolean
  result?: unknown
  /** Set when the hub's approval mode allowed the call without asking. */
  autoApproved?: {
    approvalMode: ConversationApprovalMode
    sandboxMode: DeviceSandboxMode
  }
  /** True when the stored arguments were shortened or had binary data removed. */
  argsTruncated?: boolean
  /** True when the stored result was shortened or had binary data removed. */
  resultTruncated?: boolean
  /**
   * Canonical tool name when the call acted on the owner's desktop or browser.
   * Everyone but the owner gets such a part without its arguments and result.
   */
  ownerOnly?: string
}

/** Stands in for steps past the per-message limit, which are not stored. */
export interface MessageOmittedPart {
  type: 'omitted'
  count: number
}

export type MessagePart =
  | MessageTextPart
  | MessageThinkingPart
  | MessageToolPart
  | MessageOmittedPart

export interface ReplyTimeline {
  readonly parts: readonly MessagePart[]
  /** Calls known only from their auto-approval; their `tool.call` fills the part in. */
  readonly awaitingCall: readonly string[]
}

export const EMPTY_REPLY_TIMELINE: ReplyTimeline = { parts: [], awaitingCall: [] }

/** True when `text` ends inside an unclosed markdown/artifact code fence. */
export function hasOpenMarkdownFence(text: string): boolean {
  let open: { char: '`' | '~'; length: number } | null = null
  for (const line of text.split(/\r?\n/)) {
    if (!open) {
      const fence = matchMarkdownFence(line)
      if (fence) open = { char: fence.char, length: fence.length }
    } else if (isMarkdownFenceClose(line, open.char, open.length)) {
      open = null
    }
  }
  return open !== null
}

function findLastPart(
  parts: readonly MessagePart[],
  matches: (part: MessagePart) => boolean,
): number {
  for (let i = parts.length - 1; i >= 0; i -= 1) if (matches(parts[i]!)) return i
  return -1
}

function toolIndex(parts: readonly MessagePart[], id: string): number {
  return findLastPart(parts, (part) => part.type === 'tool' && part.id === id)
}

function replaceAt(
  parts: readonly MessagePart[],
  index: number,
  part: MessagePart,
): readonly MessagePart[] {
  const next = parts.slice()
  next[index] = part
  return next
}

/** True when the timeline already holds a part for this tool call id. */
export function hasToolPart(timeline: ReplyTimeline, toolCallId: string): boolean {
  return toolIndex(timeline.parts, toolCallId) >= 0
}

/**
 * Fold one stream event into the timeline. Pure: returns the same object when
 * the event does not belong in it (approval cards, usage, compaction, ...).
 */
export function reduceReplyTimeline(timeline: ReplyTimeline, event: StreamEvent): ReplyTimeline {
  const { parts, awaitingCall } = timeline
  switch (event.type) {
    case 'message.delta': {
      if (event.text.length === 0) return timeline
      const index = findLastPart(parts, (part) => part.type === 'text')
      const last = index >= 0 ? (parts[index] as MessageTextPart) : null
      // A step reported while an artifact fence is still open must not cut the
      // artifact in two, so text keeps flowing into that part until it closes.
      if (last && (index === parts.length - 1 || hasOpenMarkdownFence(last.text))) {
        const grown: MessageTextPart = { type: 'text', text: last.text + event.text }
        return { parts: replaceAt(parts, index, grown), awaitingCall }
      }
      return { parts: [...parts, { type: 'text', text: event.text }], awaitingCall }
    }
    case 'thinking.delta': {
      if (event.text.length === 0) return timeline
      const last = parts[parts.length - 1]
      if (last?.type === 'thinking') {
        const grown: MessageThinkingPart = { ...last, text: last.text + event.text }
        return { parts: replaceAt(parts, parts.length - 1, grown), awaitingCall }
      }
      return { parts: [...parts, { type: 'thinking', text: event.text }], awaitingCall }
    }
    case 'tool.call': {
      if (awaitingCall.includes(event.id)) {
        const index = toolIndex(parts, event.id)
        const known = parts[index] as MessageToolPart
        return {
          parts: replaceAt(parts, index, { ...known, name: event.name, args: event.args }),
          awaitingCall: awaitingCall.filter((id) => id !== event.id),
        }
      }
      return {
        parts: [...parts, { type: 'tool', id: event.id, name: event.name, args: event.args }],
        awaitingCall,
      }
    }
    case 'tool.result': {
      const index = toolIndex(parts, event.id)
      // A result nobody announced has no name to show, or to redact by.
      if (index < 0) return timeline
      const known = parts[index] as MessageToolPart
      const done: MessageToolPart = { ...known, ok: event.ok }
      if (event.result !== undefined) done.result = event.result
      return { parts: replaceAt(parts, index, done), awaitingCall }
    }
    case 'permission.auto_approved': {
      const autoApproved = { approvalMode: event.approvalMode, sandboxMode: event.sandboxMode }
      const id = (event.toolCallId ?? '').trim()
      const index = id ? toolIndex(parts, id) : -1
      if (index >= 0) {
        const known = parts[index] as MessageToolPart
        return { parts: replaceAt(parts, index, { ...known, autoApproved }), awaitingCall }
      }
      return {
        parts: [
          ...parts,
          {
            type: 'tool',
            id: id || `auto-approved-${parts.length}`,
            name: event.tool || 'tool',
            args: {},
            autoApproved,
          },
        ],
        awaitingCall: id ? [...awaitingCall, id] : awaitingCall,
      }
    }
    default:
      return timeline
  }
}

/** The reply's full text: every text part in order, nothing between them. */
export function timelineText(parts: readonly MessagePart[]): string {
  return parts.map((part) => (part.type === 'text' ? part.text : '')).join('')
}

/** The tool calls of a reply, in order (sources and citations derive from these). */
export function timelineTools(parts: readonly MessagePart[]): MessageToolPart[] {
  return parts.filter((part): part is MessageToolPart => part.type === 'tool')
}

/** True when the reply did something besides write text. */
export function timelineHasSteps(parts: readonly MessagePart[]): boolean {
  return parts.some(
    (part) =>
      part.type === 'tool' ||
      part.type === 'omitted' ||
      (part.type === 'thinking' && part.text.trim().length > 0),
  )
}
