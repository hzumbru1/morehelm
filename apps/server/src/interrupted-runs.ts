/**
 * Replies cut off by the hub stopping.
 *
 * A live run exists only in the hub's memory: the ACP client state dies with
 * the process, so the turn cannot be re-attached, and re-sending the prompt
 * could repeat what the agent already did. What can be kept is what had
 * arrived. While a run is live its text and steps are mirrored into
 * `open_runs`; a row whose writer is gone becomes a saved partial reply
 * followed by a note the person can continue from.
 */
import type { Db } from './db.js'
import { decodeMessageParts } from './message-parts.js'
import { createNotification, resolveApprovalNotifications } from './notifications.js'
import { pauseQueuedPrompts } from './offline-queue.js'
import { recordFinishedRun, type RunRegistry } from './runs.js'
import { insertMessage } from './routes/conversations.js'

/** `messages.tool_name` of the note; the web UI offers Continue on it. */
export const INTERRUPTED_TOOL_NAME = 'interrupted'
export const INTERRUPTED_ERROR = 'interrupted by hub restart'
export const INTERRUPTED_NOTE =
  'The hub restarted before this reply finished. Anything above is what had arrived. ' +
  'Actions the agent had started may or may not have completed.'

export const OPEN_RUN_SAVE_MS = 1_000
/** How long a row may go unwritten before another hub process takes it over. */
export const OPEN_RUN_STALE_MS = 30_000

export interface OpenRun {
  runId: string
  orgId: string
  conversationId: string
  deviceId: string
  userId: string
  model: string | null
  harness: string
  startedAt: string
  scheduledTaskName: string | null
  /** Message the unsaved text will hang off. */
  leafMessageId: string
  content: string
  partsJson: string | null
}

export async function saveOpenRun(db: Db, run: OpenRun): Promise<void> {
  await db.run(
    `INSERT INTO open_runs (run_id, org_id, conversation_id, device_id, user_id, model, harness,
       started_at, scheduled_task_name, leaf_message_id, content, parts_json, heartbeat_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
     ON CONFLICT (run_id) DO UPDATE SET leaf_message_id = $10, content = $11, parts_json = $12, heartbeat_at = $13
       WHERE open_runs.org_id = $2 AND open_runs.user_id = $5`,
    [
      run.runId, run.orgId, run.conversationId, run.deviceId, run.userId, run.model, run.harness,
      run.startedAt, run.scheduledTaskName, run.leafMessageId, run.content, run.partsJson,
      new Date().toISOString(),
    ],
  )
}

export async function deleteOpenRun(db: Db, runId: string, orgId: string, userId: string): Promise<void> {
  await db.run('DELETE FROM open_runs WHERE run_id = $1 AND org_id = $2 AND user_id = $3', [runId, orgId, userId])
}

interface OpenRunRow {
  run_id: string
  org_id: string
  conversation_id: string
  device_id: string
  user_id: string
  model: string | null
  harness: string
  started_at: string
  scheduled_task_name: string | null
  leaf_message_id: string
  content: string
  parts_json: string | null
  heartbeat_at: string
}

/**
 * Settle every row whose writer is gone. `staleMs: 0` is for a hub that is
 * the only one using its database (embedded PGlite): every row it did not
 * write itself is orphaned.
 */
export async function recoverInterruptedRuns(
  db: Db,
  runs: RunRegistry,
  staleMs: number = OPEN_RUN_STALE_MS,
): Promise<number> {
  const rows = await db.all<OpenRunRow>('SELECT * FROM open_runs WHERE heartbeat_at <= $1', [
    new Date(Date.now() - staleMs).toISOString(),
  ])
  let recovered = 0
  for (const row of rows) {
    if (runs.get(row.conversation_id)?.runId === row.run_id) continue
    // Claim it, so two hub processes can't both write the reply.
    const claimed = await db.run(
      'UPDATE open_runs SET heartbeat_at = $1 WHERE run_id = $2 AND heartbeat_at = $3 AND org_id = $4 AND user_id = $5',
      [new Date().toISOString(), row.run_id, row.heartbeat_at, row.org_id, row.user_id],
    )
    if (claimed === 0) continue
    const conversation = await db.get<{ title: string }>(
      'SELECT title FROM conversations WHERE id = $1 AND org_id = $2 AND user_id = $3',
      [row.conversation_id, row.org_id, row.user_id],
    )
    if (conversation) {
      await settle(db, row, conversation.title)
      recovered += 1
    }
    await deleteOpenRun(db, row.run_id, row.org_id, row.user_id)
  }
  return recovered
}

async function settle(db: Db, row: OpenRunRow, title: string): Promise<void> {
  let leaf = row.leaf_message_id
  let replyId: string | null = null
  const parts = decodeMessageParts(row.parts_json, row.content)
  if (row.content || parts?.length) {
    const reply = await insertMessage(db, {
      conversationId: row.conversation_id,
      role: 'assistant',
      content: row.content,
      parts,
      suggestMemories: row.scheduled_task_name === null,
      parentMessageId: leaf,
    })
    leaf = reply.id
    if (row.content) replyId = reply.id
  }
  const note = await insertMessage(db, {
    conversationId: row.conversation_id,
    role: 'system',
    toolName: INTERRUPTED_TOOL_NAME,
    content: INTERRUPTED_NOTE,
    parentMessageId: leaf,
  })
  // Only move the chat forward if nothing else has since.
  await db.run(
    `UPDATE conversations SET active_leaf_message_id = $1, updated_at = $2
      WHERE id = $3 AND active_leaf_message_id = $4`,
    [note.id, new Date().toISOString(), row.conversation_id, row.leaf_message_id],
  )
  await recordFinishedRun(db, {
    runId: row.run_id,
    orgId: row.org_id,
    conversationId: row.conversation_id,
    deviceId: row.device_id,
    userId: row.user_id,
    model: row.model,
    harness: row.harness,
    startedAt: row.started_at,
    finishedAt: new Date().toISOString(),
    outcome: 'failed',
    scheduledTaskName: row.scheduled_task_name,
    error: INTERRUPTED_ERROR,
    assistantMessageId: replyId,
  })
  await resolveApprovalNotifications(db, row.conversation_id)
  // Follow-ups assumed this reply finished; they wait for the person, as after Stop.
  await pauseQueuedPrompts(db, row.conversation_id)
  await createNotification(db, {
    userId: row.user_id,
    orgId: row.org_id,
    type: 'run_failed',
    title: `Run interrupted — ${title}`,
    body: 'The hub restarted before the reply finished. Open the chat to continue.',
    conversationId: row.conversation_id,
    conversationTitle: title,
    deviceName: '',
  })
}
