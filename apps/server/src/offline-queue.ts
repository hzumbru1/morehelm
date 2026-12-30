/**
 * Offline queue: prompts sent to an existing conversation whose
 * open-terminal device is currently unhealthy are queued instead of
 * failing (see docs/offline-queue.md).
 *
 * Phase 1 behaviour was fail-fast everywhere: conversation creation still
 * fail-fasts on an unusable device (unchanged), and a prompt to a healthy
 * device still runs immediately through the chat routes' `startRun`.
 * Only the prompt route's device-down branch changed: it validates the
 * prompt exactly as a normal send (text/attachments), stores a
 * `queued_prompts` row, and returns a distinct queued result. Scheduled
 * tasks never touch this module — they call `startRun` directly and keep
 * their fail-visibly behaviour.
 *
 * The drain loop ({@link drainQueuedPrompts}) follows the scheduled-task
 * scheduler's shape: a periodic sweep (plus a boot sweep) that, per
 * conversation in FIFO order, checks the device health again and starts
 * at most one queued prompt through the normal run machinery — quota,
 * RunRegistry and notifications all apply because the drain calls the
 * same `startRun` the scheduled tasks use. One run at a time per
 * conversation: a conversation with a live run is skipped until a later
 * tick, as is an item whose org's quota is exhausted at drain time (the
 * item stays queued; it is never dropped for quota).
 *
 * Expiry: an item lives 24 h from enqueue. Expired items are marked
 * `expired`, a system message is inserted into the conversation so the
 * drop is visible in the transcript, and the owner gets a `run_failed`
 * notification. They are never silently deleted.
 */
import type { QueuedPrompt, QueuedPromptStatus } from '@morehelm/shared'
import type { Db } from './db.js'
import { newId, nowIso, withTransaction } from './db.js'
import { AUDIT_ACTIONS, writeAudit } from './audit.js'
import { createNotification } from './notifications.js'
import { BadRequestError, ConflictError, ForbiddenError, HttpError, NotFoundError } from './tenancy.js'
import { loadDeviceForUse } from './device-access.js'
import { checkOpenTerminalAgentHealth } from './device/agent-health.js'
import { parseOpenTerminalConfig } from './device/open-terminal.js'
import type { RunRegistry } from './runs.js'
import type { StartConversationRunInput } from './routes/chat.js'
import {
  findConversationRow,
  insertMessage,
  type ConversationRow,
} from './routes/conversations.js'
import { OWNER_AGENTS, isOwnerAgent } from '@morehelm/shared'

/** How long a queued prompt waits for its device before it expires. */
export const QUEUE_TTL_MS = 24 * 60 * 60 * 1000
/** Maximum allowed length of a queued prompt's text when edited. */
export const MAX_QUEUED_PROMPT_LENGTH = 100_000
/** Maximum length of a conversation queue-hold reason message. */
export const MAX_QUEUE_HOLD_REASON_LENGTH = 240

/** Raw `queued_prompts` row. */
export interface QueuedPromptRow {
  id: string
  org_id: string
  conversation_id: string
  user_id: string
  device_id: string
  text: string
  attachment_ids_json: string | null
  status: QueuedPromptStatus
  error: string | null
  created_at: string
  expires_at: string
  resolved_at: string | null
  sort_order: number | null
}

const QUEUED_PROMPT_SELECT = `id, org_id, conversation_id, user_id, device_id, text, attachment_ids_json, status, error, created_at, expires_at, resolved_at, sort_order`
const QUEUED_PROMPT_ORDER_SQL = `ORDER BY COALESCE(sort_order, 2147483647) ASC, created_at ASC, ctid ASC`

/** Map a queue row onto the API shape. */
export function rowToQueuedPrompt(row: QueuedPromptRow): QueuedPrompt {
  const item: QueuedPrompt = {
    id: row.id,
    conversationId: row.conversation_id,
    userId: row.user_id,
    deviceId: row.device_id,
    text: row.text,
    attachmentIds: parseAttachmentIds(row.attachment_ids_json),
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  }
  if (row.error) item.error = row.error
  if (row.resolved_at) item.resolvedAt = row.resolved_at
  return item
}

function parseAttachmentIds(json: string | null): string[] {
  if (!json) return []
  try {
    const parsed: unknown = JSON.parse(json)
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []
  } catch {
    return []
  }
}

/* ------------------------------------------------------------------------ */
/* Device health for a conversation                                          */
/* ------------------------------------------------------------------------ */

export interface ConversationDeviceHealth {
  /**
   * True when a health verdict exists for this conversation (an
   * open-terminal device running OpenCode). False for the mock harness,
   * local devices, a missing device or an unparseable device config —
   * those keep their existing send-path behaviour and never queue.
   */
  applicable: boolean
  /** Whether the device can run a turn right now (true when not applicable). */
  available: boolean
  /** Human reason when unavailable. */
  error?: string
  deviceName?: string
}

/** Injectable health check (tests stub this; production uses the agent probe). */
export type ConversationHealthCheck = (
  db: Db,
  orgId: string,
  conversation: ConversationRow,
) => Promise<ConversationDeviceHealth>

/**
 * The production health check: the same cached agent-health probe that
 * backs conversation creation and `GET /api/devices/:deviceId/health`
 * (60 s cache, see src/device/agent-health.ts).
 */
export const checkConversationDeviceHealth: ConversationHealthCheck = async (
  db,
  orgId,
  conversation,
) => {
  if (conversation.harness === 'mock') return { applicable: false, available: true }
  // Owner- or active full-grant-scoped on the conversation's creator: a
  // device that is not theirs (or whose grant ended) is not usable, and a
  // disconnected device counts as unavailable so prompts queue until back.
  let device
  try {
    device = await loadDeviceForUse(db, orgId, conversation.user_id, conversation.device_id, 'full')
  } catch (err) {
    if (err instanceof ConflictError) {
      return { applicable: true, available: false, error: 'device is disconnected' }
    }
    if (err instanceof NotFoundError || err instanceof ForbiddenError) {
      return { applicable: false, available: true }
    }
    throw err
  }
  if (device.kind !== 'open-terminal') return { applicable: false, available: true }
  const config = parseOpenTerminalConfig(device.config_json)
  if (!config) return { applicable: false, available: true }
  const health = await checkOpenTerminalAgentHealth(config, {
    owner: orgId,
    deviceId: device.id,
    ...(isOwnerAgent(conversation.harness) ? { provider: OWNER_AGENTS[conversation.harness].provider } : {}),
  })
  return {
    applicable: true,
    available: health.available,
    ...(health.error ? { error: health.error } : {}),
    deviceName: device.name,
  }
}

/* ------------------------------------------------------------------------ */
/* Enqueue / list / cancel                                                   */
/* ------------------------------------------------------------------------ */

/** Store one prompt in the queue and audit it. Returns the API shape. */
export async function enqueuePrompt(
  db: Db,
  input: {
    orgId: string
    userId: string
    conversation: ConversationRow
    text: string
    attachmentIds?: string[]
    ip?: string | null
    now?: Date
  },
): Promise<QueuedPrompt> {
  const now = input.now ?? new Date()
  const createdAt = now.toISOString()
  const expiresAt = new Date(now.getTime() + QUEUE_TTL_MS).toISOString()
  const id = newId()
  const maxOrderRow = await db.get<{ max_order: number | null }>(
    `SELECT MAX(sort_order) AS max_order FROM queued_prompts
      WHERE org_id = $1 AND conversation_id = $2 AND status IN ('queued', 'paused')`,
    [input.orgId, input.conversation.id],
  )
  const nextOrder =
    typeof maxOrderRow?.max_order === 'number' && Number.isFinite(maxOrderRow.max_order)
      ? maxOrderRow.max_order + 1
      : 1
  await db.run(
    `INSERT INTO queued_prompts (
       id, org_id, conversation_id, user_id, device_id, text, attachment_ids_json,
       status, error, created_at, expires_at, resolved_at, sort_order
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', NULL, $8, $9, NULL, $10)`,
    [
      id,
      input.orgId,
      input.conversation.id,
      input.userId,
      input.conversation.device_id,
      input.text,
      input.attachmentIds && input.attachmentIds.length > 0
        ? JSON.stringify(input.attachmentIds)
        : null,
      createdAt,
      expiresAt,
      nextOrder,
    ],
  )
  await writeAudit(db, {
    orgId: input.orgId,
    actorUserId: input.userId,
    action: AUDIT_ACTIONS.chatPromptQueued,
    targetType: 'conversation',
    targetId: input.conversation.id,
    metadata: {
      conversationId: input.conversation.id,
      queuedPromptId: id,
      textLength: input.text.length,
      expiresAt,
    },
    ip: input.ip ?? null,
  })
  const row = await db.get<QueuedPromptRow>(
    `SELECT ${QUEUED_PROMPT_SELECT} FROM queued_prompts WHERE id = $1`,
    [id],
  )
  return rowToQueuedPrompt(row!)
}

/**
 * Visible queue items for one conversation, oldest first: still-queued
 * items plus the terminal records a user should see (`expired`,
 * `failed`). `started` items disappear — the run's own user message
 * replaces them in the transcript — and `cancelled` items are deleted at
 * cancel time.
 */
export async function listQueuedPrompts(
  db: Db,
  orgId: string,
  conversationId: string,
): Promise<QueuedPrompt[]> {
  const rows = await db.all<QueuedPromptRow>(
    `SELECT ${QUEUED_PROMPT_SELECT} FROM queued_prompts
      WHERE org_id = $1 AND conversation_id = $2 AND status IN ('queued', 'paused', 'expired', 'failed')
      ${QUEUED_PROMPT_ORDER_SQL}`,
    [orgId, conversationId],
  )
  return rows.map(rowToQueuedPrompt)
}

/** One queue item by id, scoped to its org and conversation; null when absent. */
export async function findQueuedPrompt(
  db: Db,
  orgId: string,
  conversationId: string,
  queueId: string,
): Promise<QueuedPromptRow | null> {
  const row = await db.get<QueuedPromptRow>(
    `SELECT ${QUEUED_PROMPT_SELECT} FROM queued_prompts
      WHERE id = $1 AND org_id = $2 AND conversation_id = $3`,
    [queueId, orgId, conversationId],
  )
  return row ?? null
}

/** Stop pauses the queue: nothing goes out until the person asks for it. */
export async function pauseQueuedPrompts(db: Db, conversationId: string): Promise<void> {
  await db.run(
    `UPDATE queued_prompts SET status = 'paused' WHERE conversation_id = $1 AND status = 'queued'`,
    [conversationId],
  )
}

/** "Send now" / steer: resume the conversation's queue with this item at its head. */
export async function promoteQueuedPrompt(
  db: Db,
  orgId: string,
  conversationId: string,
  queueId: string,
): Promise<void> {
  await withTransaction(db, async (tx) => {
    await tx.run(
      `UPDATE queued_prompts SET status = 'queued'
        WHERE org_id = $1 AND conversation_id = $2 AND status = 'paused'`,
      [orgId, conversationId],
    )
    const active = await tx.all<{ id: string }>(
      `SELECT id FROM queued_prompts
        WHERE org_id = $1 AND conversation_id = $2 AND status = 'queued'
        ${QUEUED_PROMPT_ORDER_SQL}`,
      [orgId, conversationId],
    )
    if (!active.some((r) => r.id === queueId)) return
    const orderedIds = [queueId, ...active.map((r) => r.id).filter((id) => id !== queueId)]
    for (let i = 0; i < orderedIds.length; i += 1) {
      await tx.run(
        `UPDATE queued_prompts SET sort_order = $1
          WHERE id = $2 AND org_id = $3 AND conversation_id = $4`,
        [i, orderedIds[i]!, orgId, conversationId],
      )
    }
  })
}

/** Edit the prompt text of a queued or paused entry belonging to its creator. */
export async function editQueuedPromptText(
  db: Db,
  orgId: string,
  conversationId: string,
  userId: string,
  queueId: string,
  rawText: unknown,
): Promise<QueuedPrompt> {
  if (typeof rawText !== 'string') {
    throw new BadRequestError('text must be a non-empty string')
  }
  const text = rawText.trim()
  if (text.length === 0) {
    throw new BadRequestError('text must not be empty')
  }
  if (text.length > MAX_QUEUED_PROMPT_LENGTH) {
    throw new BadRequestError(`text must be ${MAX_QUEUED_PROMPT_LENGTH} characters or fewer`)
  }
  const row = await findQueuedPrompt(db, orgId, conversationId, queueId)
  if (!row || row.user_id !== userId) {
    throw new NotFoundError('queued prompt not found')
  }
  if (row.status !== 'queued' && row.status !== 'paused') {
    throw new ConflictError(`queued prompt is already ${row.status}`)
  }
  const updated = await db.run(
    `UPDATE queued_prompts SET text = $1
      WHERE id = $2 AND org_id = $3 AND conversation_id = $4 AND user_id = $5 AND status IN ('queued', 'paused')`,
    [text, row.id, orgId, conversationId, userId],
  )
  if (updated === 0) {
    throw new ConflictError('queued prompt is no longer editable')
  }
  const fresh = await findQueuedPrompt(db, orgId, conversationId, queueId)
  return rowToQueuedPrompt(fresh!)
}

/** Reorder all active (`queued` / `paused`) prompts for a creator's conversation atomically. */
export async function reorderQueuedPromptsForConversation(
  db: Db,
  orgId: string,
  conversationId: string,
  userId: string,
  itemIds: unknown,
): Promise<QueuedPrompt[]> {
  if (!Array.isArray(itemIds) || itemIds.length === 0) {
    throw new BadRequestError('itemIds must be a non-empty array of queued prompt ids')
  }
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const id of itemIds) {
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw new BadRequestError('itemIds must contain non-empty string ids')
    }
    if (seen.has(id)) {
      throw new BadRequestError('itemIds must not contain duplicate ids')
    }
    seen.add(id)
    normalized.push(id)
  }

  await withTransaction(db, async (tx) => {
    const active = await tx.all<{ id: string }>(
      `SELECT id FROM queued_prompts
        WHERE org_id = $1 AND conversation_id = $2 AND user_id = $3 AND status IN ('queued', 'paused')
        ${QUEUED_PROMPT_ORDER_SQL}`,
      [orgId, conversationId, userId],
    )
    const activeSet = new Set(active.map((r) => r.id))
    if (normalized.length !== activeSet.size || normalized.some((id) => !activeSet.has(id))) {
      throw new BadRequestError(
        'itemIds must exactly match the active queued prompts for this conversation',
      )
    }
    for (let i = 0; i < normalized.length; i += 1) {
      await tx.run(
        `UPDATE queued_prompts SET sort_order = $1
          WHERE id = $2 AND org_id = $3 AND conversation_id = $4 AND user_id = $5`,
        [i, normalized[i]!, orgId, conversationId, userId],
      )
    }
  })

  return listQueuedPrompts(db, orgId, conversationId)
}

/** Hold or release a conversation's queue (e.g. while worktree setup is pending or failing). */
export async function setConversationQueueHold(
  db: Db,
  orgId: string,
  userId: string,
  conversationId: string,
  held: boolean,
  reason?: string | null,
): Promise<void> {
  const cleanReason =
    held && typeof reason === 'string' && reason.trim().length > 0
      ? reason.trim().slice(0, MAX_QUEUE_HOLD_REASON_LENGTH)
      : null
  await db.run(
    `UPDATE conversations
        SET queue_held = $1, queue_held_reason = $2, updated_at = $3
      WHERE id = $4 AND org_id = $5 AND user_id = $6`,
    [held ? 1 : 0, cleanReason, nowIso(), conversationId, orgId, userId],
  )
}

/* ------------------------------------------------------------------------ */
/* Expiry                                                                    */
/* ------------------------------------------------------------------------ */

/**
 * Move every due `queued` item to `expired`, leaving a visible record:
 * a system message in its conversation and a `run_failed` notification
 * for its owner. Returns how many items expired. Safe to call on any
 * sweep or read path (it only moves `queued` rows past their expiry).
 */
export async function expireQueuedPrompts(
  db: Db,
  now: Date = new Date(),
  conversationId?: string,
): Promise<number> {
  const nowIsoValue = now.toISOString()
  const rows = conversationId
    ? await db.all<QueuedPromptRow>(
        `SELECT ${QUEUED_PROMPT_SELECT} FROM queued_prompts
          WHERE status IN ('queued', 'paused') AND expires_at <= $1 AND conversation_id = $2
          ORDER BY created_at ASC`,
        [nowIsoValue, conversationId],
      )
    : await db.all<QueuedPromptRow>(
        `SELECT ${QUEUED_PROMPT_SELECT} FROM queued_prompts
          WHERE status IN ('queued', 'paused') AND expires_at <= $1
          ORDER BY created_at ASC`,
        [nowIsoValue],
      )
  let expired = 0
  for (const row of rows) {
    const updated = await db.run(
      `UPDATE queued_prompts SET status = 'expired', resolved_at = $1
        WHERE id = $2 AND status IN ('queued', 'paused')`,
      [nowIsoValue, row.id],
    )
    if (updated === 0) continue
    expired += 1
    await recordExpiryVisibility(db, row).catch(() => undefined)
  }
  return expired
}

/** The visible half of an expiry: transcript system note + owner notification. Best-effort. */
async function recordExpiryVisibility(db: Db, row: QueuedPromptRow): Promise<void> {
  const conversation = await findConversationRow(db, row.org_id, row.conversation_id)
  const excerpt = row.text.length > 120 ? `${row.text.slice(0, 117)}…` : row.text
  try {
    await insertMessage(db, {
      conversationId: row.conversation_id,
      role: 'system',
      content: `Queued prompt expired after 24 hours and was not sent: "${excerpt}"`,
      ...(conversation?.active_leaf_message_id
        ? { parentMessageId: conversation.active_leaf_message_id }
        : {}),
    })
  } catch {
    /* the queue row itself still records the expiry */
  }
  try {
    await createNotification(db, {
      userId: row.user_id,
      orgId: row.org_id,
      type: 'run_failed',
      title: `Queued prompt expired — ${conversation?.title ?? 'conversation'}`,
      body: 'The prompt waited 24 hours without being sent, so it has expired.',
      conversationId: row.conversation_id,
      ...(conversation ? { conversationTitle: conversation.title } : {}),
    })
  } catch {
    /* notifications are best-effort everywhere in this codebase */
  }
}

/* ------------------------------------------------------------------------ */
/* Drain                                                                     */
/* ------------------------------------------------------------------------ */

/** The run machinery a drain needs (the chat routes' handle + registry). */
export interface OfflineQueueDeps {
  startRun(input: StartConversationRunInput): Promise<unknown>
  runs: RunRegistry
  /** Health check override (tests); defaults to the agent-health probe. */
  checkHealth?: ConversationHealthCheck
}

/** What one drain sweep did, for the scheduler's log line and tests. */
export interface DrainResult {
  /** Items whose run started. */
  started: string[]
  /** Items left queued because quota/concurrency refused the start. */
  deferred: string[]
  /** Items dropped as permanently unstartable (visible `failed` records). */
  failed: string[]
  /** Items expired by this sweep. */
  expired: number
}

/** True for errors that mean "try again on a later tick", never "drop it". */
function isRetryableStartError(err: unknown): boolean {
  // 429 = monthly quota exhausted; 409 = a run is already active for the
  // conversation, the finite-quota org already has an active run, the
  // prompt owner's account is on recovery hold (#35) — whether the hold
  // was already pending or landed while this prompt was setting up — or
  // the owner hasn't accepted the current terms (#66). All
  // of them end on their own, so the prompt waits. A removal answers 403
  // instead and does fail the prompt, which is the distinction the
  // registry's cancel reasons exist to keep.
  return err instanceof HttpError && (err.statusCode === 429 || err.statusCode === 409 || err.statusCode === 503)
}

/**
 * One drain sweep: expire due items, then walk conversations with queued
 * items in FIFO order. Per conversation: skip when a run is already live
 * (registry) or the device is still unhealthy; otherwise start the oldest
 * item through `startRun` and mark it `started`. At most one start per
 * conversation per sweep — the next item waits for a later tick, which
 * also enforces one-run-at-a-time when a run outlives the sweep.
 */
export async function drainQueuedPrompts(
  db: Db,
  deps: OfflineQueueDeps,
  now: Date = new Date(),
  onlyConversationId?: string,
): Promise<DrainResult> {
  const result: DrainResult = { started: [], deferred: [], failed: [], expired: 0 }
  result.expired = await expireQueuedPrompts(db, now)
  const checkHealth = deps.checkHealth ?? checkConversationDeviceHealth

  const queued = await db.all<QueuedPromptRow>(
    `SELECT ${QUEUED_PROMPT_SELECT} FROM queued_prompts
      WHERE status = 'queued' ${QUEUED_PROMPT_ORDER_SQL}`,
  )
  const byConversation = new Map<string, QueuedPromptRow[]>()
  for (const row of queued) {
    const list = byConversation.get(row.conversation_id) ?? []
    list.push(row)
    byConversation.set(row.conversation_id, list)
  }

  for (const [conversationId, items] of byConversation) {
    const first = items[0]
    if (!first) continue
    if (onlyConversationId && conversationId !== onlyConversationId) continue
    if (deps.runs.get(conversationId)) continue // a run is live; next tick
    // Another hub's run, or one cut off and not yet recovered (interrupted-runs.ts).
    // A live writer beats every second; a minute covers the wait for recovery.
    const open = await db.get(
      'SELECT 1 AS x FROM open_runs WHERE conversation_id = $1 AND org_id = $2 AND user_id = $3 AND heartbeat_at > $4',
      [conversationId, first.org_id, first.user_id, new Date(Date.now() - 60_000).toISOString()],
    )
    if (open) continue
    const conversation = await findConversationRow(db, first.org_id, conversationId)
    if (!conversation) {
      // The conversation is gone (not reachable through the API today,
      // but a queue row must never spin forever): close the items out.
      for (const item of items) {
        await db.run(
          `UPDATE queued_prompts SET status = 'failed', error = $1, resolved_at = $2 WHERE id = $3 AND status = 'queued'`,
          ['the conversation no longer exists', nowIso(), item.id],
        )
        result.failed.push(item.id)
      }
      continue
    }
    if (Number(conversation.queue_held) === 1) {
      // Worktree setup is pending or failed: keep prompts queued until the hold is cleared.
      result.deferred.push(first.id)
      continue
    }
    const health = await checkHealth(db, first.org_id, conversation)
    if (health.applicable && !health.available) continue // still down; next tick

    const membership = await db.get<{ role: string }>(
      'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
      [first.org_id, first.user_id],
    )
    if (!membership) {
      const message = 'the prompt owner is no longer a member of this organization'
      await db.run(
        `UPDATE queued_prompts SET status = 'failed', error = $1, resolved_at = $2 WHERE id = $3 AND status = 'queued'`,
        [message, nowIso(), first.id],
      )
      result.failed.push(first.id)
      continue
    }

    const owner = await db.get<{ name: string }>('SELECT name FROM users WHERE id = $1', [
      first.user_id,
    ])

    // The sweep snapshot above can be stale by the time we get here:
    // re-read this item's status immediately before starting. A cancel
    // (which deletes the row) or an expiry that landed in between must
    // not produce a run — the prompt's owner was already told the
    // cancel succeeded.
    const fresh = await db.get<{ status: string }>(
      'SELECT status FROM queued_prompts WHERE id = $1',
      [first.id],
    )
    if (!fresh || fresh.status !== 'queued') continue

    try {
      await deps.startRun({
        actor: {
          orgId: first.org_id,
          userId: first.user_id,
          userName: owner?.name ?? 'Unknown user',
        },
        conversation,
        text: first.text,
        attachmentIds: parseAttachmentIds(first.attachment_ids_json),
      })
    } catch (err) {
      if (isRetryableStartError(err)) {
        // Quota exhausted / conversation busy / finite-quota org busy:
        // leave the item queued for a later tick at the normal cadence.
        result.deferred.push(first.id)
        continue
      }
      const message = err instanceof Error ? err.message : String(err)
      await db.run(
        `UPDATE queued_prompts SET status = 'failed', error = $1, resolved_at = $2 WHERE id = $3 AND status = 'queued'`,
        [message, nowIso(), first.id],
      )
      result.failed.push(first.id)
      try {
        await insertMessage(db, {
          conversationId,
          role: 'system',
          content: `A queued prompt could not be sent: ${message}`,
          ...(conversation?.active_leaf_message_id
            ? { parentMessageId: conversation.active_leaf_message_id }
            : {}),
        })
      } catch {
        /* the queue row records the failure */
      }
      continue
    }
    const claimed = await db.run(
      `UPDATE queued_prompts SET status = 'started', resolved_at = $1 WHERE id = $2 AND status = 'queued'`,
      [nowIso(), first.id],
    )
    if (claimed === 0) {
      // The item was cancelled (its row deleted) or expired while
      // startRun was in flight. The cancel already reported success to
      // its owner, so the run that just started must not execute the
      // prompt: cancel it through the registry, and do not report the
      // item as started — it wasn't, in any sense that matters.
      deps.runs.get(conversationId)?.cancel()
      continue
    }
    result.started.push(first.id)
  }
  return result
}

/* ------------------------------------------------------------------------ */
/* Scheduler                                                                 */
/* ------------------------------------------------------------------------ */

/** Environment variable controlling the drain tick interval, in ms. */
export const OFFLINE_QUEUE_INTERVAL_MS_ENV = 'OFFLINE_QUEUE_INTERVAL_MS'

/** Default tick: every 30 s (device health itself is cached for 60 s). */
export const DEFAULT_OFFLINE_QUEUE_INTERVAL_MS = 30_000

export interface OfflineQueueSchedulerOptions {
  intervalMs?: number
  onSweep?: (result: DrainResult) => void
  env?: NodeJS.ProcessEnv
}

/**
 * Start the offline-queue drain loop, in the scheduled-task scheduler's
 * shape: ticks never overlap, the timer is unref'd, the stop function is
 * idempotent, and a sweep runs shortly after start (boot sweep) as well
 * as on every tick. Start only from the real entrypoint path (buildApp
 * when enabled): test apps drive {@link drainQueuedPrompts} directly.
 */
export function startOfflineQueueScheduler(
  db: Db,
  deps: OfflineQueueDeps,
  options: OfflineQueueSchedulerOptions = {},
): () => void {
  const intervalMs = resolveOfflineQueueIntervalMs(options)
  if (intervalMs <= 0) return () => undefined

  let running = false
  let stopped = false
  const sweep = async () => {
    if (stopped || running) return
    running = true
    try {
      const result = await drainQueuedPrompts(db, deps)
      if (result.started.length > 0 || result.failed.length > 0 || result.expired > 0) {
        options.onSweep?.(result)
      }
    } catch (err) {
      console.error('[offline-queue] sweep failed:', err)
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => void sweep(), intervalMs)
  if (typeof (timer as unknown as { unref?: unknown }).unref === 'function') {
    ;(timer as unknown as { unref: () => void }).unref()
  }
  const bootTimer = setTimeout(() => void sweep(), 1000)
  if (typeof (bootTimer as unknown as { unref?: unknown }).unref === 'function') {
    ;(bootTimer as unknown as { unref: () => void }).unref()
  }
  return () => {
    stopped = true
    clearInterval(timer)
    clearTimeout(bootTimer)
  }
}

/** Resolve the tick interval: explicit option, then env, then the default. */
export function resolveOfflineQueueIntervalMs(
  options: Pick<OfflineQueueSchedulerOptions, 'intervalMs' | 'env'> = {},
): number {
  if (typeof options.intervalMs === 'number' && Number.isFinite(options.intervalMs)) {
    return Math.floor(options.intervalMs)
  }
  const raw = (options.env ?? process.env)[OFFLINE_QUEUE_INTERVAL_MS_ENV]?.trim()
  if (raw) {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed)) return parsed
  }
  return DEFAULT_OFFLINE_QUEUE_INTERVAL_MS
}
