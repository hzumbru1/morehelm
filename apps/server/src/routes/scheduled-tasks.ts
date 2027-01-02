/**
 * Scheduled task routes: CRUD, run history, and Run now.
 *
 * Every route is scoped to the session's org **and** the session's own
 * user — a scheduled task fires with its owner's identity and quota, so
 * tasks are personal even inside a shared org: another member's task is
 * indistinguishable from a missing one (404), exactly like the
 * notification center's tenancy. Validation reuses the conversation
 * field parsers so a task's stored target is always something
 * `createConversation` would accept; the device-side checks (agent
 * health, cwd existence) run again at fire time, when they matter.
 *
 * The scheduler itself lives in src/scheduled-tasks.ts; these routes
 * only manage rows and hand Run now to the same fire function.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { HarnessId, ProjectAccess, ScheduledTask } from '@morehelm/shared'
import type { Db } from '../db.js'
import { newId, nowIso } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  requireSession,
  sendError,
} from '../tenancy.js'
import { assertAgentAllowed, loadDeviceForUse } from '../device-access.js'
import { isOwnerAgent } from '@morehelm/shared'
import { loadProjectAccess } from '../project-access.js'
import { cronValidationError, nextRunAfter } from '../schedule.js'
import { isMockHarnessEnabled, MOCK_HARNESS_DISABLED } from '../harness.js'
import type { RunRegistry } from '../runs.js'
import type { StartConversationRunInput } from './chat.js'
import {
  CONVERSATION_HARNESSES,
  findConversationRow,
  parseConversationCwd,
  parseConversationModel,
  parseConversationPlanMode,
  parseConversationProjectId,
} from './conversations.js'
import { defaultModelFor } from './default-models.js'
import {
  MAX_TASK_NAME_LENGTH,
  MAX_TASK_PROMPT_LENGTH,
  SCHEDULED_TASK_SELECT,
  fireScheduledTask,
  findScheduledTask,
  reconcileScheduledTaskRuns,
  rowToScheduledTask,
  rowToScheduledTaskRun,
  type ScheduledTaskRetryManager,
  type ScheduledTaskRow,
  type ScheduledTaskRunRow,
} from '../scheduled-tasks.js'

/** Dependencies the scheduled-task routes share with the chat routes. */
export interface ScheduledTaskRouteDeps {
  /** The chat routes' run starter (fires go through the prompt path). */
  startRun(input: StartConversationRunInput): Promise<unknown>
  /** The hub's live run registry (overlap guard + history reconciliation). */
  runs: RunRegistry
  /** Optional bounded retry manager so deletes/disables cancel pending retries. */
  retries?: ScheduledTaskRetryManager
}

interface JoinedTaskRow extends ScheduledTaskRow {
  device_name: string | null
  project_name: string | null
  conversation_title: string | null
  has_webhook: boolean
}

const JOINED_TASK_SELECT = `t.id, t.org_id, t.user_id, t.name, t.prompt, t.harness, t.device_id, t.model, t.cwd, t.plan_mode, t.project_id, t.conversation_id, t.cron, t.timezone, t.enabled, t.next_run_at, t.last_run_at, t.last_outcome, t.last_error, t.created_at, t.updated_at, t.run_once, EXISTS (SELECT 1 FROM task_webhooks w WHERE w.task_id = t.id) AS has_webhook, d.name AS device_name, p.name AS project_name, c.title AS conversation_title`

const TASK_JOINS = `FROM scheduled_tasks t
  LEFT JOIN devices d ON d.id = t.device_id
  LEFT JOIN projects p ON p.id = t.project_id
  LEFT JOIN conversations c ON c.id = t.conversation_id`

function mapJoinedTask(row: JoinedTaskRow, access: ReadonlyMap<string, ProjectAccess>): ScheduledTask {
  const task = rowToScheduledTask(row, {
    deviceName: row.device_name,
    projectName: row.project_id && access.has(row.project_id) ? row.project_name : null,
    conversationTitle: row.conversation_title,
  })
  if (row.has_webhook) task.hasWebhook = true
  return task
}

export function registerScheduledTaskRoutes(
  app: FastifyInstance,
  db: Db,
  deps: ScheduledTaskRouteDeps,
): void {
  app.get('/api/scheduled-tasks', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      await reconcileScheduledTaskRuns(db, { runs: deps.runs })
      const rows = await db.all<JoinedTaskRow>(
        `SELECT ${JOINED_TASK_SELECT} ${TASK_JOINS}
          WHERE t.org_id = $1 AND t.user_id = $2
          ORDER BY t.enabled DESC, t.next_run_at ASC NULLS LAST, t.name ASC`,
        [session.org.id, session.user.id],
      )
      const access = await loadProjectAccess(db, session.user.id)
      return reply.send(rows.map((row) => mapJoinedTask(row, access)))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/scheduled-tasks', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const body = asRecord(request.body)
      const input = await parseTaskInput(db, session.org.id, session.user.id, body, null)
      // Saved with the task, so a later change of default leaves it alone.
      if (!input.model && !input.conversationId && input.harness === 'opencode') {
        input.model = await defaultModelFor(
          db,
          { orgId: session.org.id, userId: session.user.id },
          input.deviceId,
        )
      }
      const now = nowIso()
      const row: ScheduledTaskRow = {
        id: newId(),
        org_id: session.org.id,
        user_id: session.user.id,
        name: input.name,
        prompt: input.prompt,
        harness: input.harness,
        device_id: input.deviceId,
        model: input.model,
        cwd: input.cwd,
        plan_mode: input.planMode ? 1 : 0,
        project_id: input.projectId,
        conversation_id: input.conversationId,
        cron: input.cron,
        timezone: input.timezone,
        enabled: input.enabled ? 1 : 0,
        next_run_at: input.enabled
          ? nextRunAfter(input.cron, input.timezone, new Date())?.toISOString() ?? null
          : null,
        last_run_at: null,
        last_outcome: null,
        last_error: null,
        created_at: now,
        updated_at: now,
        run_once: input.runOnce ? 1 : 0,
      }
      await insertTask(db, row)
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.scheduledTaskCreate,
        targetType: 'scheduled_task',
        targetId: row.id,
        metadata: {
          name: row.name,
          cron: row.cron,
          timezone: row.timezone,
          deviceId: row.device_id,
          harness: row.harness,
          enabled: input.enabled,
        },
        ip: clientIp(request),
      })
      const joined = await getJoinedTask(db, session.org.id, session.user.id, row.id)
      return reply.send(joined)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/scheduled-tasks/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const task = await requireTask(db, session.org.id, session.user.id, taskIdParam(request))
      await reconcileScheduledTaskRuns(db, { taskId: task.id, runs: deps.runs })
      return reply.send(await getJoinedTask(db, session.org.id, session.user.id, task.id))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.patch('/api/scheduled-tasks/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const existing = await requireTask(db, session.org.id, session.user.id, taskIdParam(request))
      const body = asRecord(request.body)
      const input = await parseTaskInput(db, session.org.id, session.user.id, body, existing)
      const now = nowIso()
      const scheduleChanged =
        input.cron !== existing.cron || input.timezone !== existing.timezone
      const nextRunAt = !input.enabled
        ? null
        : scheduleChanged || existing.enabled !== 1 || existing.next_run_at === null
          ? nextRunAfter(input.cron, input.timezone, new Date())?.toISOString() ?? null
          : existing.next_run_at
      await db.run(
        `UPDATE scheduled_tasks SET
           name = $1, prompt = $2, harness = $3, device_id = $4, model = $5, cwd = $6,
           plan_mode = $7, project_id = $8, conversation_id = $9, cron = $10, timezone = $11,
           enabled = $12, next_run_at = $13, updated_at = $14, run_once = $15
         WHERE id = $16 AND org_id = $17 AND user_id = $18`,
        [
          input.name,
          input.prompt,
          input.harness,
          input.deviceId,
          input.model,
          input.cwd,
          input.planMode ? 1 : 0,
          input.projectId,
          input.conversationId,
          input.cron,
          input.timezone,
          input.enabled ? 1 : 0,
          nextRunAt,
          now,
          input.runOnce ? 1 : 0,
          existing.id,
          session.org.id,
          session.user.id,
        ],
      )
      if (!input.enabled) {
        deps.retries?.cancelForTask(existing.id)
      }
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.scheduledTaskUpdate,
        targetType: 'scheduled_task',
        targetId: existing.id,
        metadata: { fields: changedFields(existing, input) },
        ip: clientIp(request),
      })
      return reply.send(await getJoinedTask(db, session.org.id, session.user.id, existing.id))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete('/api/scheduled-tasks/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const existing = await requireTask(db, session.org.id, session.user.id, taskIdParam(request))
      deps.retries?.cancelForTask(existing.id)
      await db.run('DELETE FROM scheduled_task_runs WHERE task_id = $1', [existing.id])
      await db.run('DELETE FROM task_webhooks WHERE task_id = $1', [existing.id])
      await db.run('DELETE FROM webhook_deliveries WHERE task_id = $1', [existing.id])
      await db.run('DELETE FROM scheduled_tasks WHERE id = $1 AND org_id = $2 AND user_id = $3', [
        existing.id,
        session.org.id,
        session.user.id,
      ])
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.scheduledTaskDelete,
        targetType: 'scheduled_task',
        targetId: existing.id,
        metadata: { name: existing.name },
        ip: clientIp(request),
      })
      return reply.send({ ok: true, id: existing.id })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/scheduled-tasks/:id/run-now', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const task = await requireTask(db, session.org.id, session.user.id, taskIdParam(request))
      // Run now fires through the scheduler's own path, enabled or not —
      // it is the owner asking, in person. The overlap guard still applies.
      const result = await fireScheduledTask(db, deps, task, 'manual')
      if (result.run.status !== 'skipped' && !result.transientError) {
        deps.retries?.cancelForTask(task.id)
      }
      return reply.send(result.run)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/scheduled-tasks/:id/runs', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const task = await requireTask(db, session.org.id, session.user.id, taskIdParam(request))
      await reconcileScheduledTaskRuns(db, { taskId: task.id, runs: deps.runs })
      const limit = parseLimit(request.query)
      const rows = await db.all<ScheduledTaskRunRow>(
        `SELECT id, task_id, org_id, fired_at, kind, status, conversation_id, error, finished_at
           FROM scheduled_task_runs WHERE task_id = $1
          ORDER BY fired_at DESC, id DESC LIMIT $2`,
        [task.id, limit],
      )
      return reply.send(rows.map(rowToScheduledTaskRun))
    } catch (err) {
      return sendError(reply, err)
    }
  })
}

/** The validated task fields a create/update writes. */
interface TaskInput {
  name: string
  prompt: string
  harness: HarnessId
  deviceId: string
  model: string | null
  cwd: string | null
  planMode: boolean
  projectId: string | null
  conversationId: string | null
  cron: string
  timezone: string
  enabled: boolean
  runOnce: boolean
}

/**
 * Validate a create body (`existing` null) or a patch body (absent fields
 * keep the stored value; explicit null clears the nullable targets).
 * Device/project/conversation references are org-scoped (404); a bound
 * conversation must be the owner's own, and the device must agree with it.
 */
async function parseTaskInput(
  db: Db,
  orgId: string,
  userId: string,
  body: Record<string, unknown>,
  existing: ScheduledTaskRow | null,
): Promise<TaskInput> {
  const has = (key: string) => Object.prototype.hasOwnProperty.call(body, key)

  const name = has('name') ? parseName(body.name) : (existing?.name ?? parseName(body.name))
  const prompt = has('prompt')
    ? parsePrompt(body.prompt)
    : (existing?.prompt ?? parsePrompt(body.prompt))

  let harness: HarnessId = existing?.harness ?? 'opencode'
  if (has('harness')) {
    const value = typeof body.harness === 'string' ? body.harness.trim() : ''
    if (!CONVERSATION_HARNESSES.includes(value as HarnessId)) {
      throw new BadRequestError(`harness must be one of: ${CONVERSATION_HARNESSES.join(', ')}`)
    }
    if (value === 'mock' && !isMockHarnessEnabled()) {
      throw new BadRequestError(MOCK_HARNESS_DISABLED)
    }
    harness = value as HarnessId
  }

  const cron = has('cron')
    ? parseCron(body.cron)
    : (existing?.cron ?? parseCron(body.cron))
  const timezone = has('timezone')
    ? parseTimezone(body.timezone)
    : (existing?.timezone ?? parseTimezone(body.timezone))
  const cronProblem = cronValidationError(cron, timezone)
  if (cronProblem) throw new BadRequestError(cronProblem)

  const enabled = has('enabled') ? parseEnabled(body.enabled) : existing?.enabled === 1
  const planMode = has('planMode')
    ? parseConversationPlanMode(body.planMode)
    : existing?.plan_mode === 1
  const model = has('model')
    ? body.model === null
      ? null
      : parseConversationModel(body.model, harness)
    : (existing?.model ?? null)
  const cwd = has('cwd')
    ? body.cwd === null
      ? null
      : parseConversationCwd(body.cwd)
    : (existing?.cwd ?? null)
  const projectId = has('projectId')
    ? body.projectId === null
      ? null
      : await parseConversationProjectId(db, orgId, userId, body.projectId, existing?.project_id)
    : (existing?.project_id ?? null)

  // Bound conversation: org-scoped and the owner's own (a task fires with
  // the owner's identity, so binding a colleague's conversation would run
  // the owner's prompt in their history — a 404, like any foreign row).
  let conversationId: string | null = existing?.conversation_id ?? null
  let conversationDeviceId: string | null = null
  if (has('conversationId')) {
    if (body.conversationId === null || body.conversationId === '') {
      conversationId = null
    } else if (typeof body.conversationId === 'string' && body.conversationId.trim()) {
      const conversation = await findConversationRow(db, orgId, body.conversationId.trim())
      if (!conversation || conversation.user_id !== userId) {
        throw new NotFoundError('conversation not found')
      }
      conversationId = conversation.id
      conversationDeviceId = conversation.device_id
    } else {
      throw new BadRequestError('conversationId must be a conversation id or null')
    }
  } else if (conversationId) {
    const conversation = await findConversationRow(db, orgId, conversationId)
    if (!conversation || conversation.user_id !== userId) {
      // The bound conversation was deleted or transferred since binding:
      // keep the stored id (the fire will fail visibly with the reason)
      // rather than failing an unrelated edit.
      conversationDeviceId = null
    } else {
      conversationDeviceId = conversation.device_id
    }
  }

  let deviceId: string
  const deviceIdProvided = has('deviceId')
  if (deviceIdProvided) {
    if (typeof body.deviceId !== 'string' || !body.deviceId.trim()) {
      throw new BadRequestError('deviceId is required')
    }
    deviceId = body.deviceId.trim()
    // A scheduled task fires with its creator's identity, so its device
    // must be the creator's own or actively shared with full access.
    try {
      await loadDeviceForUse(db, orgId, userId, deviceId, 'full')
    } catch (err) {
      if (!(err instanceof ConflictError)) throw err
    }
  } else if (conversationDeviceId) {
    // Binding (or keeping) a conversation fixes the device to its own.
    deviceId = conversationDeviceId
  } else if (existing) {
    deviceId = existing.device_id
  } else {
    throw new BadRequestError('deviceId is required')
  }
  if (conversationId && conversationDeviceId && deviceId !== conversationDeviceId) {
    throw new BadRequestError(
      'deviceId does not match the bound conversation; unbind the conversation to change devices',
    )
  }

  if (isOwnerAgent(harness)) {
    // Each fire checks again; this only says so while there is someone to tell.
    const device = await loadDeviceForUse(db, orgId, userId, deviceId, 'full').catch((err: unknown) => {
      if (err instanceof ConflictError) return null
      throw err
    })
    if (device) assertAgentAllowed(device, userId, harness)
  }

  const runOnce = has('runOnce') ? body.runOnce === true : existing?.run_once === 1

  return {
    name,
    prompt,
    harness,
    deviceId,
    model,
    cwd,
    planMode,
    projectId,
    conversationId,
    cron,
    timezone,
    enabled,
    runOnce,
  }
}

function parseName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new BadRequestError('name is required')
  }
  const name = value.trim()
  if (name.length > MAX_TASK_NAME_LENGTH) {
    throw new BadRequestError(`name must be ${MAX_TASK_NAME_LENGTH} characters or fewer`)
  }
  return name
}

function parsePrompt(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new BadRequestError('prompt is required')
  }
  const prompt = value.trim()
  if (prompt.length > MAX_TASK_PROMPT_LENGTH) {
    throw new BadRequestError(`prompt must be ${MAX_TASK_PROMPT_LENGTH} characters or fewer`)
  }
  return prompt
}

function parseCron(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new BadRequestError('cron is required')
  }
  return value.trim()
}

function parseTimezone(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new BadRequestError('timezone is required')
  }
  return value.trim()
}

function parseEnabled(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new BadRequestError('enabled must be a boolean')
  return value
}

/** Field names whose stored value differs from the patch result (audit metadata). */
function changedFields(existing: ScheduledTaskRow, input: TaskInput): string[] {
  const fields: string[] = []
  if (input.name !== existing.name) fields.push('name')
  if (input.prompt !== existing.prompt) fields.push('prompt')
  if (input.harness !== existing.harness) fields.push('harness')
  if (input.deviceId !== existing.device_id) fields.push('deviceId')
  if (input.model !== existing.model) fields.push('model')
  if (input.cwd !== existing.cwd) fields.push('cwd')
  if (input.planMode !== (existing.plan_mode === 1)) fields.push('planMode')
  if (input.projectId !== existing.project_id) fields.push('projectId')
  if (input.conversationId !== existing.conversation_id) fields.push('conversationId')
  if (input.cron !== existing.cron) fields.push('cron')
  if (input.timezone !== existing.timezone) fields.push('timezone')
  if (input.enabled !== (existing.enabled === 1)) fields.push('enabled')
  if (input.runOnce !== (existing.run_once === 1)) fields.push('runOnce')
  return fields
}

async function insertTask(db: Db, row: ScheduledTaskRow): Promise<void> {
  await db.run(
    `INSERT INTO scheduled_tasks (${SCHEDULED_TASK_SELECT})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
    [
      row.id,
      row.org_id,
      row.user_id,
      row.name,
      row.prompt,
      row.harness,
      row.device_id,
      row.model,
      row.cwd,
      row.plan_mode,
      row.project_id,
      row.conversation_id,
      row.cron,
      row.timezone,
      row.enabled,
      row.next_run_at,
      row.last_run_at,
      row.last_outcome,
      row.last_error,
      row.created_at,
      row.updated_at,
      row.run_once,
    ],
  )
}

/** One task with display names joined, in the API shape. */
async function getJoinedTask(
  db: Db,
  orgId: string,
  userId: string,
  taskId: string,
): Promise<ScheduledTask> {
  const row = await db.get<JoinedTaskRow>(
    `SELECT ${JOINED_TASK_SELECT} ${TASK_JOINS} WHERE t.id = $1 AND t.org_id = $2 AND t.user_id = $3`,
    [taskId, orgId, userId],
  )
  if (!row) throw new NotFoundError('scheduled task not found')
  return mapJoinedTask(row, await loadProjectAccess(db, userId, row.project_id))
}

/** The caller's own task or a 404. */
async function requireTask(
  db: Db,
  orgId: string,
  userId: string,
  taskId: string,
): Promise<ScheduledTaskRow> {
  const task = await findScheduledTask(db, orgId, userId, taskId)
  if (!task) throw new NotFoundError('scheduled task not found')
  return task
}

function taskIdParam(request: FastifyRequest): string {
  const params = request.params as { id?: string } | undefined
  const id = params?.id
  if (typeof id !== 'string' || id.length === 0) {
    throw new BadRequestError('scheduled task id is required')
  }
  return id
}

/** History page size: `?limit=`, default 50, capped at 100. */
function parseLimit(query: unknown): number {
  const record = asRecord(query)
  const raw = typeof record.limit === 'string' ? Number.parseInt(record.limit, 10) : NaN
  if (!Number.isFinite(raw) || raw <= 0) return 50
  return Math.min(100, Math.trunc(raw))
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
