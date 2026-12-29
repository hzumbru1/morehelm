/**
 * Storage and redaction for a reply's ordered timeline (`messages.parts_json`).
 *
 * The timeline itself is built by the shared reducer in
 * packages/shared/src/message-parts.ts. This module decides what of it is
 * kept, and what someone other than the conversation's owner may see.
 *
 * - Text is not stored twice: a text part is saved as the length of its slice
 *   of `messages.content`, which stays the only copy of the reply.
 * - Tool arguments, results and thinking are agent-controlled and unbounded,
 *   so each value and the whole message are capped, and image or other binary
 *   payloads are replaced by a short marker. Shortened values are flagged.
 * - What the agent typed or saw on the owner's desktop or browser is never
 *   stored: those steps keep only their canonical name and outcome.
 */
import {
  MAX_MEMORY_CONTENT_LENGTH,
  MEMORY_CATEGORIES,
  createMemoryFenceFilter,
  sanitizeSuggestedPrompts,
  timelineHasSteps,
  timelineText,
  truncateToUtf16Length,
  type MemoryCategory,
  type MessagePart,
  type MessageToolPart,
  type SavedMemoryNotice,
} from '@morehelm/shared'
import { SHAREE_REDACTED_VALUE, computerUseToolName } from './computer-use.js'

/** Most characters kept of one argument object, result or thinking block. */
export const MAX_STORED_VALUE_CHARS = 32_000
/** Most characters kept across all of one message's steps. */
export const MAX_STORED_STEPS_CHARS = 400_000
/** Most steps kept for one message; later ones are only counted. */
export const MAX_STORED_STEPS = 500

const FORMAT_VERSION = 1
const MAX_LABEL_CHARS = 200
const MAX_DEPTH = 16

const BINARY_MARKER = '[binary data not saved]'
const DATA_URL_RE = /data:[\w.+-]+\/[\w.+-]+(?:;[\w=.+-]+)*;base64,[A-Za-z0-9+/=_-]*/g
/** Base64 of PNG, GIF, WebP and JPEG files, recognisable by how it starts. */
const IMAGE_BASE64_RE = /(?:iVBORw0KGgo|R0lGOD|UklGR|\/9j\/)[A-Za-z0-9+/=_-]{32,}/g
/** Any long unbroken run of base64 characters. */
const LONG_BASE64_RE = /[A-Za-z0-9+/_-]{1024,}={0,2}/g
/** The same, wrapped at 60-76 columns (newlines may be JSON-escaped). */
const WRAPPED_BASE64_RE =
  /(?:[A-Za-z0-9+/]{60,76}(?:\r?\n|(?:\\r)?\\n)){8,}[A-Za-z0-9+/]*={0,2}/g
const TRAILING_BASE64_RE = /[A-Za-z0-9+/_=-]{64,}$/
const BINARY_TYPES = new Set(['image', 'audio', 'video', 'base64', 'input_image', 'Buffer'])
const BINARY_MIME_RE = /^(?:image|audio|video|font)\/|^application\/(?:octet-stream|pdf|zip)/i
const BINARY_KEYS = new Set(['data', 'blob', 'base64', 'bytes'])

function stripBinary(value: string, limit: number): string {
  // Look only a bounded distance past what could be kept: results can be huge.
  let text = value
  if (text.length > limit * 4) {
    text = text.slice(0, limit * 4).replace(TRAILING_BASE64_RE, BINARY_MARKER)
  }
  return text
    .replace(DATA_URL_RE, BINARY_MARKER)
    .replace(IMAGE_BASE64_RE, BINARY_MARKER)
    .replace(WRAPPED_BASE64_RE, BINARY_MARKER)
    .replace(LONG_BASE64_RE, BINARY_MARKER)
}

function isByteArray(value: readonly unknown[]): boolean {
  return (
    value.length >= 256 &&
    value.every((item) => typeof item === 'number' && Number.isInteger(item) && item >= 0 && item <= 255)
  )
}

function holdsBinary(record: Record<string, unknown>): boolean {
  if (typeof record.type === 'string' && BINARY_TYPES.has(record.type)) return true
  return ['mimeType', 'mime_type', 'mediaType', 'media_type'].some((key) => {
    const mime = record[key]
    return typeof mime === 'string' && BINARY_MIME_RE.test(mime)
  })
}

/** Copy a JSON-like value within `limit` characters, keeping its shape. */
function capValue(input: unknown, limit: number): { value: unknown; size: number; truncated: boolean } {
  let left = limit
  let truncated = false
  const visit = (value: unknown, depth: number): unknown => {
    if (typeof value === 'string') {
      const clean = stripBinary(value, limit)
      if (clean !== value) truncated = true
      if (clean.length <= left) {
        left -= clean.length + 2
        return clean
      }
      truncated = true
      const kept = truncateToUtf16Length(clean, Math.max(0, left))
      left = 0
      return `${kept}… [rest not saved]`
    }
    if (value === null || typeof value !== 'object') {
      left -= 8
      return typeof value === 'number' || typeof value === 'boolean' ? value : null
    }
    if (depth >= MAX_DEPTH) {
      truncated = true
      return '[nested data not saved]'
    }
    if (Array.isArray(value)) {
      if (isByteArray(value)) {
        truncated = true
        return BINARY_MARKER
      }
      const out: unknown[] = []
      for (const item of value) {
        if (left <= 0) {
          truncated = true
          out.push(`[${value.length - out.length} more not saved]`)
          break
        }
        left -= 1
        out.push(visit(item, depth + 1))
      }
      return out
    }
    const record = value as Record<string, unknown>
    const binary = holdsBinary(record)
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(record)) {
      if (left <= 0) {
        truncated = true
        out['…'] = '[more fields not saved]'
        break
      }
      if (key === '__proto__') continue
      const label = truncateToUtf16Length(key, MAX_LABEL_CHARS)
      left -= label.length + 4
      if (binary && BINARY_KEYS.has(key) && item !== null && typeof item !== 'number') {
        truncated = true
        out[label] = BINARY_MARKER
      } else {
        out[label] = visit(item, depth + 1)
      }
    }
    return out
  }
  const value = visit(input, 0)
  return { value, size: limit - left, truncated }
}

/**
 * Serialise a timeline for `messages.parts_json`. Null when there is nothing
 * worth storing (no steps), or when the parts do not add up to `content` —
 * the message then simply renders from its content.
 */
function sanitizeSavedMemories(
  items: readonly SavedMemoryNotice[] | undefined,
): SavedMemoryNotice[] {
  if (!items || items.length === 0) return []
  const out: SavedMemoryNotice[] = []
  for (const item of items.slice(0, 10)) {
    if (!item || typeof item !== 'object') continue
    if (typeof item.id !== 'string' || !item.id.trim()) continue
    if (typeof item.content !== 'string' || !item.content.trim()) continue
    const category: MemoryCategory = (MEMORY_CATEGORIES as readonly string[]).includes(item.category)
      ? item.category
      : 'fact'
    out.push({
      id: item.id.trim(),
      content: truncateToUtf16Length(item.content.trim(), MAX_MEMORY_CONTENT_LENGTH),
      category,
      enabled: Boolean(item.enabled),
      ...(item.updated ? { updated: true } : {}),
    })
  }
  return out
}

export function encodeMessageParts(
  parts: readonly MessagePart[] | undefined,
  content: string,
  options?: {
    suggestedPrompts?: readonly string[]
    savedMemories?: readonly SavedMemoryNotice[]
  },
): string | null {
  const suggestedPrompts =
    options?.suggestedPrompts && options.suggestedPrompts.length > 0
      ? sanitizeSuggestedPrompts(options.suggestedPrompts)
      : []
  const savedMemories = sanitizeSavedMemories(options?.savedMemories)
  const hasSteps = Boolean(parts && timelineHasSteps(parts) && timelineText(parts) === content)
  if (!hasSteps) {
    if (suggestedPrompts.length === 0 && savedMemories.length === 0) return null
    return JSON.stringify({
      v: FORMAT_VERSION,
      parts: [],
      ...(suggestedPrompts.length > 0 ? { suggestedPrompts } : {}),
      ...(savedMemories.length > 0 ? { savedMemories } : {}),
    })
  }
  const stored: Record<string, unknown>[] = []
  let left = MAX_STORED_STEPS_CHARS
  let steps = 0
  let omitted: { type: 'omitted'; count: number } | null = null
  const keep = (value: unknown) => {
    const capped = capValue(value, Math.max(0, Math.min(MAX_STORED_VALUE_CHARS, left)))
    left -= capped.size
    return capped
  }
  // Desktop and browser steps lose their input and output before they are
  // stored, for the owner too: typed text can be a password (see computer-use.ts).
  for (const part of redactPartsForSharee(parts!)) {
    if (part.type === 'text') {
      const last = stored[stored.length - 1]
      if (last?.type === 'text') last.length = (last.length as number) + part.text.length
      else stored.push({ type: 'text', length: part.text.length })
      continue
    }
    const count = part.type === 'omitted' ? part.count : 1
    if (part.type === 'omitted' || steps >= MAX_STORED_STEPS) {
      if (omitted) omitted.count += count
      else stored.push((omitted = { type: 'omitted', count }))
      continue
    }
    steps += 1
    if (part.type === 'thinking') {
      const text = keep(part.text)
      stored.push({
        type: 'thinking',
        text: text.value,
        ...(text.truncated || part.truncated ? { truncated: true } : {}),
      })
      continue
    }
    const args = keep(part.args)
    const result = part.result === undefined ? null : keep(part.result)
    stored.push({
      type: 'tool',
      id: truncateToUtf16Length(part.id, MAX_LABEL_CHARS),
      name: truncateToUtf16Length(part.name, MAX_LABEL_CHARS),
      args: args.value,
      ...(part.ok === undefined ? {} : { ok: part.ok }),
      ...(result ? { result: result.value } : {}),
      ...(part.autoApproved ? { autoApproved: part.autoApproved } : {}),
      ...(args.truncated || part.argsTruncated ? { argsTruncated: true } : {}),
      ...(result?.truncated || part.resultTruncated ? { resultTruncated: true } : {}),
      ...(part.ownerOnly ? { ownerOnly: part.ownerOnly } : {}),
    })
  }
  return JSON.stringify({
    v: FORMAT_VERSION,
    parts: stored,
    ...(suggestedPrompts.length > 0 ? { suggestedPrompts } : {}),
    ...(savedMemories.length > 0 ? { savedMemories } : {}),
  })
}

/** Read `messages.parts_json` back. Undefined means "render the content". */
export function decodeMessageParts(
  json: string | null | undefined,
  content: string,
): MessagePart[] | undefined {
  if (!json) return undefined
  try {
    const stored = JSON.parse(json) as { v?: unknown; parts?: unknown }
    if (stored?.v !== FORMAT_VERSION || !Array.isArray(stored.parts) || stored.parts.length === 0) {
      return undefined
    }
    const parts: MessagePart[] = []
    let offset = 0
    for (const raw of stored.parts as (Record<string, unknown> | null)[]) {
      if (raw?.type === 'text' && Number.isInteger(raw.length) && (raw.length as number) >= 0) {
        const end = offset + (raw.length as number)
        parts.push({ type: 'text', text: content.slice(offset, end) })
        offset = end
      } else if (
        (raw?.type === 'thinking' && typeof raw.text === 'string') ||
        (raw?.type === 'tool' && typeof raw.id === 'string' && typeof raw.name === 'string') ||
        (raw?.type === 'omitted' && typeof raw.count === 'number')
      ) {
        parts.push(raw as unknown as MessagePart)
      } else {
        return undefined
      }
    }
    return offset === content.length ? parts : undefined
  } catch {
    return undefined
  }
}

/** Read optional follow-up prompt suggestions stored in `messages.parts_json`. */
export function decodeSuggestedPrompts(json: string | null | undefined): string[] | undefined {
  if (!json) return undefined
  try {
    const stored = JSON.parse(json) as { v?: unknown; suggestedPrompts?: unknown }
    if (stored?.v !== FORMAT_VERSION || !Array.isArray(stored.suggestedPrompts)) return undefined
    const rawStrings = stored.suggestedPrompts.filter((item): item is string => typeof item === 'string')
    const cleaned = sanitizeSuggestedPrompts(rawStrings)
    return cleaned.length > 0 ? cleaned : undefined
  } catch {
    return undefined
  }
}

/** Read creator-only auto-saved memory notices stored in `messages.parts_json`. */
export function decodeSavedMemories(
  json: string | null | undefined,
): SavedMemoryNotice[] | undefined {
  if (!json) return undefined
  try {
    const stored = JSON.parse(json) as { v?: unknown; savedMemories?: unknown }
    if (stored?.v !== FORMAT_VERSION || !Array.isArray(stored.savedMemories)) return undefined
    const cleaned = sanitizeSavedMemories(stored.savedMemories as SavedMemoryNotice[])
    return cleaned.length > 0 ? cleaned : undefined
  } catch {
    return undefined
  }
}

/**
 * Record which calls acted on the owner's desktop or browser, while that is
 * still known: a permission request can identify a call whose own title does
 * not (`ownerOnlyCalls`, call id to canonical tool name).
 */
export function markOwnerOnlyParts(
  parts: readonly MessagePart[],
  ownerOnlyCalls: ReadonlyMap<string, string>,
): MessagePart[] {
  return parts.map((part) => {
    if (part.type !== 'tool') return part
    const ownerOnly = computerUseToolName(part.name) ?? ownerOnlyCalls.get(part.id)
    return ownerOnly ? { ...part, ownerOnly } : part
  })
}

/**
 * The timeline as someone other than the owner may see it: the same rule as
 * the live stream's `createShareeEventRedactor`, applied to stored parts.
 */
export function redactPartsForSharee(parts: readonly MessagePart[]): MessagePart[] {
  return parts.map((part) => {
    if (part.type !== 'tool') return part
    const name = computerUseToolName(part.name) ?? part.ownerOnly
    if (!name) return part
    const redacted: MessageToolPart = {
      type: 'tool',
      id: part.id,
      // Canonical, because a title can quote the typed text.
      name,
      args: SHAREE_REDACTED_VALUE,
      ownerOnly: name,
    }
    if (part.ok !== undefined) redacted.ok = part.ok
    if (part.result !== undefined) redacted.result = SHAREE_REDACTED_VALUE
    if (part.autoApproved) redacted.autoApproved = part.autoApproved
    return redacted
  })
}

/**
 * An assistant reply as someone other than the owner may see it: without its
 * memory suggestions, which are about the owner, and with
 * {@link redactPartsForSharee} applied. Matches the live stream's text exactly,
 * so an open tab can tell that the saved reply arrived.
 */
export function redactReplyForSharee(
  content: string,
  parts: readonly MessagePart[] | undefined,
): { content: string; parts?: MessagePart[] } {
  const visible = createMemoryFenceFilter()
  return {
    content: createMemoryFenceFilter()(content),
    ...(parts
      ? {
          parts: redactPartsForSharee(parts).map((part) =>
            part.type === 'text' ? { ...part, text: visible(part.text) } : part,
          ),
        }
      : {}),
  }
}
