/** Pure helpers for one chat turn: request fields, added prompt text and notes. */
import type { PromptEffort, PromptResponseStyle, StreamEvent } from '@morehelm/shared'
import { EFFORT_PROMPT_GUIDANCE, PROMPT_EFFORTS, PROMPT_RESPONSE_STYLES, formatContextLength, hasOpenMarkdownFence, isPromptEffort, isPromptResponseStyle, stripMemoryFences } from '@morehelm/shared'
import { MAX_ATTACHMENTS_PER_PROMPT } from './attachments.js'
import { BadRequestError } from '../tenancy.js'
import { type MessageRow } from './conversations.js'

const MAX_BRANCH_CONTEXT_CHARS = 24_000

/**
 * Format prior branch ancestor messages into a bounded context block for a
 * newly branched turn so the fresh ACP session sees the conversation up to the
 * branch point without altering normal linear prompt assembly.
 */
export function formatBranchTranscriptContext(
  ancestors: readonly MessageRow[],
  about = 'context for the edited message below',
): string | undefined {
  const usable = ancestors
    .filter((row) => row.rewound !== 1 && Number(row.hidden_from_context) !== 1)
    // An unanswered or refused memory suggestion must not come back as history.
    .map((row) => (row.role === 'assistant' ? { ...row, content: stripMemoryFences(row.content) } : row))
    .filter((row) => row.content.trim().length > 0)
  if (usable.length === 0) return undefined
  const neutralise = (value: string) =>
    value.replace(/\[End of prior branch history\]/gi, '[End of prior branch history (escaped)]')
  const entries = usable.map((row) => {
    const speaker =
      row.role === 'user' ? 'User' : row.role === 'assistant' ? 'Assistant' : 'System'
    return `${speaker}: ${neutralise(row.content.trim())}`
  })
  // Keep the most recent turns if total exceeds the bounded char budget.
  const kept: string[] = []
  let totalChars = 0
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!
    const nextLen = totalChars + entry.length + (kept.length > 0 ? 2 : 0)
    if (nextLen > MAX_BRANCH_CONTEXT_CHARS && kept.length > 0) break
    kept.push(
      entry.length > MAX_BRANCH_CONTEXT_CHARS
        ? `${entry.slice(0, MAX_BRANCH_CONTEXT_CHARS - 1)}…`
        : entry,
    )
    totalChars = nextLen
  }
  kept.reverse()
  return (
    `[Prior conversation history on this branch (${about}):]\n` +
    kept.join('\n\n') +
    '\n[End of prior branch history]'
  )
}


/**
 * The hub's own sentence for a finished compaction. Numbers appear
 * only when context reports bracketed it, because the harness only
 * sends both or neither, and the wording says what compaction didn't
 * touch — people reasonably worry it edited their transcript.
 */
export function compactionNote(event: Extract<StreamEvent, { type: 'compaction' }>): string {
  const numbers =
    event.usedBefore !== undefined && event.usedAfter !== undefined
      ? ` (${formatContextLength(event.usedBefore)} → ${formatContextLength(event.usedAfter)})`
      : ''
  return event.status === 'failed'
    ? `The agent tried to compact this run's context${numbers} and couldn't, so the run carried on with the context it had.`
    : `The agent compacted this run's context${numbers} so it could keep going. ` +
        'The transcript here is unchanged — compaction only shrinks what the agent carries ' +
        "inside its own session, and the hub doesn't keep the summary it wrote for itself."
}

const EXPLICIT_CAD_INTENT_RE =
  /\b(?:3d|cad|build123d|openscad|sculta|sculpt(?:ing|ural)?|solidworks|autodesk|autocad|fusion(?:\s*360)?|inventor|freecad|onshape|catia|rhino3d|model3d|step|stp|stl|3mf|glb|gltf|parametric|extrude|fillet|chamfer|loft|revolve|3d[\s-]*print(?:able|ing)?)\b/i

const PHYSICAL_CAD_DESIGN_INTENT_RE =
  /\b(?:design|build|model|create|make|generate|draw|sketch|draft|export)\b[^.\n]{0,60}\b(?:enclosure|housing|bracket|mount|mounting\s+plate|holder|chassis|gear|spur\s+gear|pulley|flange|spacer|washer|hinge|clamp|jig|fixture|coupler|nozzle|impeller|heatsink|heat\s+sink|keycap|bushing|gasket|manifold|propeller|stator|rotor|turntable|(?:phone|laptop|tablet|monitor|desk|headphone|mic(?:rophone)?|charging|display)\s+stand|cable\s+clip|cable\s+organizer|desk\s+organizer|battery\s+tray|(?:phone|pi|raspberry\s+pi|pcb|electronics?)\s+case|(?:project|junction)\s+box)\b/i

/**
 * Detect whether a user prompt is requesting 3D / CAD design or file ingestion
 * so `morehelm-cad` can attach on demand (both local and remote) without
 * perturbing ordinary software-engineering prompts.
 */
export function hasCadPromptIntent(text: string): boolean {
  if (!text) return false
  return EXPLICIT_CAD_INTENT_RE.test(text) || PHYSICAL_CAD_DESIGN_INTENT_RE.test(text)
}

/**
 * Validate the prompt's optional `attachmentIds`: an array of non-empty
 * strings, at most {@link MAX_ATTACHMENTS_PER_PROMPT}, duplicates collapsed
 * in order. Absent/`null` means "no attachments"; anything else is a `400`.
 */
export function parsePromptAttachmentIds(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new BadRequestError('attachmentIds must be an array of attachment ids')
  }
  if (value.length > MAX_ATTACHMENTS_PER_PROMPT) {
    throw new BadRequestError(
      `at most ${MAX_ATTACHMENTS_PER_PROMPT} attachments can be sent with one prompt`,
    )
  }
  const ids: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      throw new BadRequestError('attachmentIds must be an array of attachment ids')
    }
    ids.push(entry.trim())
  }
  return Array.from(new Set(ids))
}

/**
 * Validate the prompt's optional `effort` selector (`none` … `max`).
 * Absent (`undefined`) means no explicit override; any other non-matching value
 * is rejected with a 400.
 */
export function parsePromptEffort(value: unknown): PromptEffort | undefined {
  if (value === undefined) return undefined
  if (!isPromptEffort(value)) {
    throw new BadRequestError(`effort must be one of: ${PROMPT_EFFORTS.join(', ')}`)
  }
  return value
}

/**
 * Validate the prompt's optional `responseStyle` selector (`concise` | `normal` | `detailed`).
 * Absent (`undefined`) means no explicit override; any other non-matching value
 * is rejected with a 400.
 */
export function parsePromptResponseStyle(value: unknown): PromptResponseStyle | undefined {
  if (value === undefined) return undefined
  if (!isPromptResponseStyle(value)) {
    throw new BadRequestError(
      `responseStyle must be one of: ${PROMPT_RESPONSE_STYLES.join(', ')}`,
    )
  }
  return value
}

const PROMPT_RESPONSE_STYLE_GUIDANCE: Record<Exclude<PromptResponseStyle, 'normal'>, string> = {
  concise:
    'Response style: concise — keep this reply brief, focused, and free of unnecessary filler.',
  detailed:
    'Response style: detailed — provide a thorough, well-structured explanation with relevant context, examples, and edge cases.',
}

/**
 * Build the concise, delimited per-turn instruction block for explicit thinking
 * effort and non-normal response style, or `null` when neither adds a directive.
 */
export function buildTurnDirectivesBlock(options: {
  effort?: PromptEffort
  responseStyle?: PromptResponseStyle
}): string | null {
  const lines: string[] = []
  if (options.effort) {
    lines.push(EFFORT_PROMPT_GUIDANCE[options.effort])
  }
  if (options.responseStyle && options.responseStyle !== 'normal') {
    lines.push(PROMPT_RESPONSE_STYLE_GUIDANCE[options.responseStyle])
  }
  if (lines.length === 0) return null
  return (
    '[Turn response preferences — apply to this reply:]\n' +
    lines.join('\n') +
    '\n[End of turn response preferences]'
  )
}

/**
 * Validate the prompt's optional `queueIfOffline` flag: absent means
 * "queue when the device is down" (the web UI's default); anything other
 * than a boolean is a 400 so a typo cannot silently change the contract.
 */
export function parseQueueIfOffline(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value !== 'boolean') throw new BadRequestError('queueIfOffline must be a boolean')
  return value
}
