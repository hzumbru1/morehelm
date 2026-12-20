/**
 * Per-user custom instructions and response styles (schema v30).
 *
 * Intentionally stored separately from cross-chat memory (`user_memories`):
 * instructions are what the user explicitly declares ("how I want you to work");
 * memory is facts/preferences remembered over time.
 */
import {
  MAX_USER_INSTRUCTIONS_LENGTH,
  RESPONSE_STYLES,
  type ResponseStyle,
  type UserInstructions,
} from '@overseeker/shared'
import { nowIso, type Db } from './db.js'
import { BadRequestError } from './tenancy.js'

const STYLE_PROMPTS: Record<Exclude<ResponseStyle, 'default'>, string> = {
  concise: 'Response style: concise — keep answers brief, tight, and free of filler.',
  explanatory:
    'Response style: explanatory — walk through reasoning, trade-offs, and background clearly.',
  formal: 'Response style: formal — use clear, polished, professional prose suitable for stakeholders.',
  direct:
    'Response style: direct — lead with the bottom line, be candid about gaps, and skip pleasantries.',
}

interface UserInstructionsRow {
  instructions: string
  response_style: string
  updated_at: string
}

export function isResponseStyle(value: unknown): value is ResponseStyle {
  return typeof value === 'string' && (RESPONSE_STYLES as readonly string[]).includes(value)
}

export function parseResponseStyle(value: unknown): ResponseStyle {
  if (!isResponseStyle(value)) {
    throw new BadRequestError(`responseStyle must be one of: ${RESPONSE_STYLES.join(', ')}`)
  }
  return value
}

export function parseUserInstructionsText(value: unknown): string {
  if (value === null) return ''
  if (typeof value !== 'string') throw new BadRequestError('instructions must be a string')
  const trimmed = value.trim()
  if (trimmed.length > MAX_USER_INSTRUCTIONS_LENGTH) {
    throw new BadRequestError(
      `instructions must be ${MAX_USER_INSTRUCTIONS_LENGTH} characters or fewer`,
    )
  }
  return trimmed
}

export async function getUserInstructions(
  db: Db,
  orgId: string,
  userId: string,
): Promise<UserInstructions> {
  const row = await db.get<UserInstructionsRow>(
    `SELECT instructions, response_style, updated_at
       FROM user_instructions
      WHERE org_id = $1 AND user_id = $2`,
    [orgId, userId],
  )
  if (!row) return { instructions: '', responseStyle: 'default' }
  const responseStyle: ResponseStyle = isResponseStyle(row.response_style)
    ? row.response_style
    : 'default'
  return {
    instructions: row.instructions,
    responseStyle,
    updatedAt: row.updated_at,
  }
}

export async function saveUserInstructions(
  db: Db,
  orgId: string,
  userId: string,
  patch: { instructions?: string; responseStyle?: ResponseStyle },
): Promise<UserInstructions> {
  const current = await getUserInstructions(db, orgId, userId)
  const instructions = patch.instructions ?? current.instructions
  const responseStyle = patch.responseStyle ?? current.responseStyle
  const updatedAt = nowIso()
  await db.run(
    `INSERT INTO user_instructions (org_id, user_id, instructions, response_style, updated_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, user_id)
     DO UPDATE SET instructions = EXCLUDED.instructions,
                   response_style = EXCLUDED.response_style,
                   updated_at = EXCLUDED.updated_at`,
    [orgId, userId, instructions, responseStyle, updatedAt],
  )
  return { instructions, responseStyle, updatedAt }
}

/**
 * Build the prompt block carrying the user's profile instructions and style
 * preset, or `null` when both are unset/default.
 */
export async function buildUserInstructionsPromptBlock(
  db: Db,
  orgId: string,
  userId: string,
): Promise<string | null> {
  const profile = await getUserInstructions(db, orgId, userId)
  const parts: string[] = []
  if (profile.responseStyle !== 'default') {
    parts.push(STYLE_PROMPTS[profile.responseStyle])
  }
  if (profile.instructions) {
    parts.push(profile.instructions)
  }
  if (parts.length === 0) return null
  return (
    `[User custom instructions — follow these across all conversations unless overridden by the current prompt:]\n` +
    `${parts.join('\n')}\n` +
    `[End of user custom instructions]`
  )
}
