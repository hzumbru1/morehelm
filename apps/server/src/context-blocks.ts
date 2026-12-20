/**
 * Hub persistence for named context snapshots (Slice 35) and steering note
 * validation helpers (Slice 36).
 *
 * Snapshots live on the hub so inspecting and diffing survive browser changes.
 * Only block metadata and token estimates are stored — never secrets, headers,
 * credentials, or raw prompt text.
 */
import { randomUUID } from 'node:crypto'
import type {
  ContextBlockEntry,
  ContextSnapshot,
  ContextSnapshotDiff,
} from '@overseeker/shared'
import {
  STEERING_NOTE_MAX_BUDGET_TOKENS,
  STEERING_NOTE_MAX_CHARS,
  STEERING_NOTE_MIN_BUDGET_TOKENS,
  diffContextSnapshots,
} from '@overseeker/shared'
import type { Db } from './db.js'
import { nowIso } from './db.js'
import { BadRequestError } from './tenancy.js'

interface ContextSnapshotRow {
  id: string
  org_id: string
  conversation_id: string
  run_id: string | null
  model: string | null
  prompt_budget_tokens: number | null
  total_estimated_tokens: number
  blocks_json: string
  dropped_json: string
  created_at: string
}

function rowToSnapshot(row: ContextSnapshotRow): ContextSnapshot {
  let blocks: ContextBlockEntry[] = []
  let dropped: ContextBlockEntry[] = []
  try {
    const parsed = JSON.parse(row.blocks_json)
    if (Array.isArray(parsed)) blocks = parsed as ContextBlockEntry[]
  } catch {
    blocks = []
  }
  try {
    const parsed = JSON.parse(row.dropped_json)
    if (Array.isArray(parsed)) dropped = parsed as ContextBlockEntry[]
  } catch {
    dropped = []
  }
  return {
    id: row.id,
    conversationId: row.conversation_id,
    runId: row.run_id,
    model: row.model,
    promptBudgetTokens: row.prompt_budget_tokens,
    totalEstimatedTokens: row.total_estimated_tokens,
    blocks,
    dropped,
    createdAt: row.created_at,
  }
}

export interface SaveContextSnapshotInput {
  orgId: string
  conversationId: string
  runId?: string | null
  model?: string | null
  promptBudgetTokens?: number | null
  totalEstimatedTokens: number
  blocks: ContextBlockEntry[]
  dropped: ContextBlockEntry[]
}

export async function saveContextSnapshot(
  db: Db,
  input: SaveContextSnapshotInput,
): Promise<ContextSnapshot> {
  const id = randomUUID()
  const createdAt = nowIso()
  const blocksJson = JSON.stringify(input.blocks)
  const droppedJson = JSON.stringify(input.dropped)
  await db.run(
    `INSERT INTO context_snapshots
       (id, org_id, conversation_id, run_id, model, prompt_budget_tokens,
        total_estimated_tokens, blocks_json, dropped_json, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      id,
      input.orgId,
      input.conversationId,
      input.runId ?? null,
      input.model ?? null,
      input.promptBudgetTokens ?? null,
      input.totalEstimatedTokens,
      blocksJson,
      droppedJson,
      createdAt,
    ],
  )
  return {
    id,
    conversationId: input.conversationId,
    runId: input.runId ?? null,
    model: input.model ?? null,
    promptBudgetTokens: input.promptBudgetTokens ?? null,
    totalEstimatedTokens: input.totalEstimatedTokens,
    blocks: input.blocks,
    dropped: input.dropped,
    createdAt,
  }
}

/**
 * Load the two most recent context snapshots for an already-authorized
 * conversation and compute their diff when both exist.
 */
export async function loadContextInspectorState(
  db: Db,
  orgId: string,
  conversationId: string,
): Promise<{
  latest: ContextSnapshot | null
  previous: ContextSnapshot | null
  diff: ContextSnapshotDiff | null
}> {
  const rows = await db.all<ContextSnapshotRow>(
    `SELECT id, org_id, conversation_id, run_id, model, prompt_budget_tokens,
            total_estimated_tokens, blocks_json, dropped_json, created_at
       FROM context_snapshots
      WHERE org_id = $1 AND conversation_id = $2
      ORDER BY created_at DESC, id DESC
      LIMIT 2`,
    [orgId, conversationId],
  )
  const latest = rows[0] ? rowToSnapshot(rows[0]) : null
  const previous = rows[1] ? rowToSnapshot(rows[1]) : null
  const diff = latest && previous ? diffContextSnapshots(previous, latest) : null
  return { latest, previous, diff }
}

/** Validate a steering note update (Slice 36). */
export function parseSteeringNoteInput(raw: unknown): {
  steeringNote: string | null
  budgetTokens: number | null
} {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new BadRequestError('request body must be a JSON object')
  }
  const record = raw as Record<string, unknown>
  let steeringNote: string | null = null
  if (record.steeringNote !== undefined && record.steeringNote !== null) {
    if (typeof record.steeringNote !== 'string') {
      throw new BadRequestError('steeringNote must be a string or null')
    }
    const trimmed = record.steeringNote.trim()
    if (trimmed.length > STEERING_NOTE_MAX_CHARS) {
      throw new BadRequestError(
        `steeringNote must be at most ${STEERING_NOTE_MAX_CHARS} characters`,
      )
    }
    steeringNote = trimmed.length > 0 ? trimmed : null
  }

  let budgetTokens: number | null = null
  if (record.budgetTokens !== undefined && record.budgetTokens !== null) {
    if (
      typeof record.budgetTokens !== 'number' ||
      !Number.isInteger(record.budgetTokens) ||
      record.budgetTokens < STEERING_NOTE_MIN_BUDGET_TOKENS ||
      record.budgetTokens > STEERING_NOTE_MAX_BUDGET_TOKENS
    ) {
      throw new BadRequestError(
        `budgetTokens must be an integer between ${STEERING_NOTE_MIN_BUDGET_TOKENS} and ${STEERING_NOTE_MAX_BUDGET_TOKENS}`,
      )
    }
    budgetTokens = record.budgetTokens
  }
  return { steeringNote, budgetTokens }
}
