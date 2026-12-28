/**
 * Webhook triggers for scheduled tasks (docs/automation.md).
 *
 * A task has no webhook until its owner creates one. A delivery proves the
 * per-task secret (Bearer, or a GitHub-style HMAC of the raw body), and the
 * body is only ever data appended to the task's own prompt: the computer,
 * folder, model and modes all come from the stored task or its chat.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { nowIso, type Db } from '../db.js'
import { FixedWindowRateLimiter, RATE_LIMITED_ERROR } from '../rate-limit.js'
import {
  findScheduledTask,
  fireScheduledTask,
  type ScheduledTaskDeps,
  type ScheduledTaskRow,
} from '../scheduled-tasks.js'
import { decryptInstanceSecret, encryptInstanceSecret, resolveInstanceSecretKey } from '../settings.js'
import { BadRequestError, HttpError, NotFoundError, requireSession, sendError } from '../tenancy.js'

const MAX_WEBHOOK_BODY_BYTES = 32 * 1024
/** How long an accepted body is remembered, so the same delivery is not run again. */
const REPLAY_MEMORY_MS = 30 * 86_400_000

const aad = (orgId: string, taskId: string) => `task-webhook:${orgId}:${taskId}`

function instanceKey(): Buffer {
  const key = resolveInstanceSecretKey(process.env)
  if (!key) throw new BadRequestError('webhooks need INSTANCE_SECRET_KEY to be set on the hub')
  return key
}

function equal(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest()
  return timingSafeEqual(left, createHash('sha256').update(b).digest())
}

function proves(request: FastifyRequest, secret: string, body: Buffer): boolean {
  const signature = request.headers['x-hub-signature-256']
  if (typeof signature === 'string') {
    return equal(signature, `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`)
  }
  const header = request.headers.authorization
  return typeof header === 'string' && equal(header, `Bearer ${secret}`)
}

/** The task this delivery proves the secret of. One answer for no task, no webhook and a wrong secret. */
async function authenticateDelivery(
  db: Db,
  request: FastifyRequest,
  id: string,
  body: Buffer,
): Promise<ScheduledTaskRow | null> {
  const row = await db.get<ScheduledTaskRow & { secret_ciphertext: string }>(
    `SELECT t.id, t.org_id, t.user_id, t.name, t.prompt, t.harness, t.device_id, t.model, t.cwd, t.plan_mode,
            t.project_id, t.conversation_id, t.cron, t.timezone, t.enabled, t.next_run_at, t.last_run_at,
            t.last_outcome, t.last_error, t.created_at, t.updated_at, t.run_once, w.secret_ciphertext
       FROM task_webhooks w JOIN scheduled_tasks t ON t.id = w.task_id AND t.org_id = w.org_id
      WHERE w.task_id = $1`,
    [id],
  )
  if (!row) return null
  const secret = decryptInstanceSecret(row.secret_ciphertext, instanceKey(), aad(row.org_id, row.id))
  return proves(request, secret, body) ? row : null
}

export function registerTaskWebhookRoutes(
  app: FastifyInstance,
  db: Db,
  deps: ScheduledTaskDeps,
): void {
  const perIp = new FixedWindowRateLimiter({ max: 60, windowMs: 60_000 })
  const perTask = new FixedWindowRateLimiter({ max: 10, windowMs: 60_000 })
  /** Tasks with a delivery being started, so two cannot slip past the overlap guard together. */
  const starting = new Set<string>()

  async function ownTask(request: FastifyRequest): Promise<ScheduledTaskRow> {
    const session = await requireSession(db, request)
    const { id } = request.params as { id: string }
    const task = await findScheduledTask(db, session.org.id, session.user.id, id)
    if (!task) throw new NotFoundError('scheduled task not found')
    return task
  }

  const audit = (request: FastifyRequest, task: ScheduledTaskRow, action: string, reason?: string) =>
    writeAudit(db, {
      orgId: task.org_id,
      actorUserId: task.user_id,
      action,
      targetType: 'scheduled_task',
      targetId: task.id,
      ...(reason ? { metadata: { reason } } : {}),
      ip: clientIp(request),
    })

  // Create, or replace: the old secret stops working at once.
  app.post('/api/scheduled-tasks/:id/webhook', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await requireSession(db, request)
      const task = await ownTask(request)
      const secret = `mhw_${randomBytes(32).toString('base64url')}`
      const sealed = encryptInstanceSecret(secret, instanceKey(), aad(task.org_id, task.id))
      await db.run(
        `INSERT INTO task_webhooks (task_id, org_id, secret_ciphertext, created_at) VALUES ($1, $2, $3, $4)
         ON CONFLICT (task_id) DO UPDATE SET secret_ciphertext = EXCLUDED.secret_ciphertext, created_at = EXCLUDED.created_at`,
        [task.id, task.org_id, sealed, nowIso()],
      )
      await audit(request, task, AUDIT_ACTIONS.webhookCreate)
      return reply.header('cache-control', 'no-store').send({ path: `/api/hooks/tasks/${task.id}`, secret })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete('/api/scheduled-tasks/:id/webhook', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await requireSession(db, request)
      const task = await ownTask(request)
      await db.run('DELETE FROM task_webhooks WHERE task_id = $1 AND org_id = $2', [task.id, task.org_id])
      await audit(request, task, AUDIT_ACTIONS.webhookDelete)
      return reply.send({ ok: true })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  // Its own scope: the signature covers the raw bytes, and the size cap is small.
  // The parameter is named `app` so the route-manifest reader sees the route.
  void app.register(async (app: FastifyInstance) => {
    app.removeAllContentTypeParsers()
    app.addContentTypeParser('*', { parseAs: 'buffer' }, (_request, body, done) => done(null, body))

    app.post(
      '/api/hooks/tasks/:id',
      { bodyLimit: MAX_WEBHOOK_BODY_BYTES },
      async (request: FastifyRequest, reply: FastifyReply) => {
        try {
          if (!perIp.check(request.ip).allowed) return reply.code(429).send({ error: RATE_LIMITED_ERROR })
          const { id } = request.params as { id: string }
          const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0)
          const task = await authenticateDelivery(db, request, id, body)
          if (!task) return reply.code(401).send({ error: 'unauthorized' })
          if (!perTask.check(task.id).allowed) return reply.code(429).send({ error: RATE_LIMITED_ERROR })

          const refuse = async (code: number, reason: string) => {
            await audit(request, task, AUDIT_ACTIONS.webhookRefused, reason)
            return reply.code(code).send({ error: reason })
          }
          if (task.enabled !== 1) return refuse(409, 'the task is paused')
          if (starting.has(task.id)) return refuse(409, 'the previous run is still starting')
          starting.add(task.id)
          try {
            const digest = createHash('sha256').update(body).digest('hex')
            await db.run('DELETE FROM webhook_deliveries WHERE task_id = $1 AND received_at < $2', [
              task.id,
              new Date(Date.now() - REPLAY_MEMORY_MS).toISOString(),
            ])
            const fresh = await db.run(
              `INSERT INTO webhook_deliveries (task_id, org_id, digest, received_at) VALUES ($1, $2, $3, $4)
               ON CONFLICT DO NOTHING`,
              [task.id, task.org_id, digest, nowIso()],
            )
            if (!fresh) return refuse(409, 'this delivery was already received')
            const { run } = await fireScheduledTask(db, deps, task, 'webhook', new Date(), body.toString('utf8'))
            if (run.status === 'failed' || run.status === 'skipped') {
              // Nothing ran, so the sender may try the same delivery again.
              await db.run('DELETE FROM webhook_deliveries WHERE task_id = $1 AND digest = $2', [task.id, digest])
              // The reason stays in the task's history; the caller learns only that it did not start.
              return reply.code(run.status === 'skipped' ? 409 : 502).send({ error: 'the run did not start' })
            }
            return reply.code(202).send({ ok: true })
          } finally {
            starting.delete(task.id)
          }
        } catch (err) {
          if (err instanceof HttpError) return sendError(reply, err)
          request.log.error(err)
          return reply.code(500).send({ error: 'internal server error' })
        }
      },
    )
  })
}
