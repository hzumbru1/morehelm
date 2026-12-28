/**
 * Research mode HTTP routes.
 *
 *   GET    /api/research           list caller's research runs (reconciled)
 *   POST   /api/research           start a multi-source research run (202)
 *   GET    /api/research/:id       get one research run (reconciled)
 *   POST   /api/research/:id/cancel cancel a running research run
 *   DELETE /api/research/:id       remove a finished research run record
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { truncateToUtf16Length } from '@morehelm/shared'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { newId, nowIso, type Db } from '../db.js'
import {
  buildResearchPrompt,
  DB_NOW_SQL,
  dbNowMs,
  parseResearchDepth,
  parseResearchSources,
  parseResearchTopic,
  reconcileResearchRuns,
  researchHeartbeatFresh,
  rowToResearchRun,
  startResearchHeartbeat,
  type ResearchRunRow,
} from '../research.js'
import type { RunRegistry } from '../runs.js'
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  requireSession,
  sendError,
} from '../tenancy.js'
import type { StartConversationRunInput } from './chat.js'
import { createConversation, findConversationRow } from './conversations.js'
import { withDefaultModel } from './default-models.js'

export interface ResearchRouteDeps {
  startRun: (input: StartConversationRunInput) => Promise<unknown>
  runs: RunRegistry
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function runIdParam(request: FastifyRequest): string {
  const params = request.params as { id?: unknown } | undefined
  if (typeof params?.id !== 'string' || !params.id.trim()) {
    throw new BadRequestError('research run id is required')
  }
  return params.id.trim()
}

const RESEARCH_SELECT = `
  r.id, r.org_id, r.user_id, r.device_id, d.name AS device_name,
  r.conversation_id, r.project_id, r.topic, r.depth, r.sources_json,
  r.status, r.report_artifact_id, r.run_id, r.owner_process_id, r.heartbeat_at,
  r.cancel_requested_at, r.error, r.created_at, r.finished_at
  FROM research_runs r
  LEFT JOIN devices d ON d.id = r.device_id AND d.org_id = r.org_id`

async function requireOwnedResearchRun(
  db: Db,
  orgId: string,
  userId: string,
  id: string,
): Promise<ResearchRunRow> {
  const row = await db.get<ResearchRunRow>(
    `SELECT ${RESEARCH_SELECT} WHERE r.id = $1 AND r.org_id = $2 AND r.user_id = $3`,
    [id, orgId, userId],
  )
  if (!row) throw new NotFoundError('research run not found')
  return row
}

export function registerResearchRoutes(
  app: FastifyInstance,
  db: Db,
  deps: ResearchRouteDeps,
): void {
  app.get('/api/research', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      await reconcileResearchRuns(db, {
        orgId: session.org.id,
        userId: session.user.id,
        runs: deps.runs,
      })
      const rows = await db.all<ResearchRunRow>(
        `SELECT ${RESEARCH_SELECT}
          WHERE r.org_id = $1 AND r.user_id = $2
          ORDER BY r.created_at DESC, r.id DESC`,
        [session.org.id, session.user.id],
      )
      return reply.send(rows.map(rowToResearchRun))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/research', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const body = asRecord(request.body)
      const topic = parseResearchTopic(body.topic)
      const depth = parseResearchDepth(body.depth)
      const sources = parseResearchSources(body.sources)
      const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : ''
      if (!deviceId) throw new BadRequestError('deviceId is required')

      const actor = { orgId: session.org.id, userId: session.user.id }
      const conversation = await createConversation(
        db,
        actor,
        await withDefaultModel(db, actor, {
          deviceId,
          harness: typeof body.harness === 'string' ? body.harness : 'opencode',
          title: `Research: ${truncateToUtf16Length(topic, 120)}`,
          ...(typeof body.model === 'string' && body.model.trim() ? { model: body.model.trim() } : {}),
          ...(typeof body.cwd === 'string' && body.cwd.trim() ? { cwd: body.cwd.trim() } : {}),
          ...(typeof body.projectId === 'string' && body.projectId.trim()
            ? { projectId: body.projectId.trim() }
            : {}),
          planMode: false,
        }),
        clientIp(request),
      )

      const convRow = await findConversationRow(db, session.org.id, conversation.id)
      if (!convRow) throw new Error('created research conversation could not be loaded')

      const id = newId()
      // The chat run's identity, stored before the run starts (#73):
      // reconciliation and cancel name this exact turn, so a follow-up
      // in the same conversation can neither supply the report nor be
      // killed by a stale cancel.
      const runId = newId()
      const createdAt = nowIso()
      const prompt = buildResearchPrompt({ topic, depth, sources })

      await db.run(
        `INSERT INTO research_runs
           (id, org_id, user_id, device_id, conversation_id, project_id, topic, depth, sources_json, status, created_at, run_id, owner_process_id, heartbeat_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'running', $10, $11, $12, ${DB_NOW_SQL})`,
        [
          id,
          session.org.id,
          session.user.id,
          conversation.deviceId,
          conversation.id,
          conversation.projectId ?? null,
          topic,
          depth,
          sources.length > 0 ? JSON.stringify(sources) : null,
          createdAt,
          runId,
          deps.runs.processId,
        ],
      )
      // Claim the row before the run starts and keep proving it (#63).
      // Setup can take a while — attachments, quota, a device probe —
      // and a sibling process polling during that span has only the
      // heartbeat to go on.
      const stopHeartbeat = startResearchHeartbeat(db, {
        researchId: id,
        conversationId: conversation.id,
        runId,
        runs: deps.runs,
      })

      try {
        await deps.startRun({
          actor: {
            orgId: session.org.id,
            userId: session.user.id,
            userName: session.user.name,
          },
          conversation: convRow,
          text: prompt,
          scheduledTaskName: `Research (${depth}): ${truncateToUtf16Length(topic, 60)}`,
          ip: clientIp(request),
          runId,
          titlePrefix: 'Research: ',
          timeZone: body.timeZone,
        })
      } catch (err) {
        stopHeartbeat()
        const message = err instanceof Error ? err.message : String(err)
        // Cross-process cancel during setup: heartbeat cancelled start,
        // starter threw; that's cancelled, not failed.
        const cur = await db.get<{cancel_requested_at:string|null}>('SELECT cancel_requested_at FROM research_runs WHERE id=$1',[id])
        if (cur?.cancel_requested_at) {
          await db.run(`UPDATE research_runs SET status='cancelled', error=NULL, finished_at=$1 WHERE id=$2 AND status='running'`,[nowIso(),id])
        } else await db.run(
          `UPDATE research_runs SET status = 'failed', error = $1, finished_at = $2 WHERE id = $3 AND status = 'running'`,
          [message, nowIso(), id],
        )
        throw err
      }

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.researchStart,
        targetType: 'research',
        targetId: id,
        metadata: {
          depth,
          sourceCount: sources.length,
          deviceId: conversation.deviceId,
          conversationId: conversation.id,
        },
        ip: clientIp(request),
      })

      const row = await requireOwnedResearchRun(db, session.org.id, session.user.id, id)
      return reply.code(202).send(rowToResearchRun(row))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/research/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const id = runIdParam(request)
      await requireOwnedResearchRun(db, session.org.id, session.user.id, id)
      await reconcileResearchRuns(db, {
        orgId: session.org.id,
        userId: session.user.id,
        runId: id,
        runs: deps.runs,
      })
      const row = await requireOwnedResearchRun(db, session.org.id, session.user.id, id)
      return reply.send(rowToResearchRun(row))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/research/:id/cancel', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const id = runIdParam(request)
      await requireOwnedResearchRun(db, session.org.id, session.user.id, id)
      // Reconcile before touching anything (#73). A research row still
      // marked running may simply not have been polled since its turn
      // finished, and whoever holds the conversation now could be an
      // unrelated follow-up — cancelling first killed that follow-up
      // and left the research row wrong.
      await reconcileResearchRuns(db, {
        orgId: session.org.id,
        userId: session.user.id,
        runId: id,
        runs: deps.runs,
      })
      const row = await requireOwnedResearchRun(db, session.org.id, session.user.id, id)
      if (row.status === 'running') {
        const active = deps.runs.get(row.conversation_id)
        // Only our own turn may be cancelled, and only identity can
        // name it. A pre-v41 row has no run_id and cannot own a live
        // run in this process (runs don't survive the upgrade
        // restart), so whoever holds its conversation is a follow-up
        // a stale cancel must never kill; reconciliation above has
        // already settled the legacy row itself when it could.
        const ours = active && row.run_id && active.runId === row.run_id
        if (ours) {
          active.cancel()
        } else if (row.run_id && deps.runs.cancelStart(row.conversation_id, row.run_id)) {
          // Our run is still in pre-registration setup: there is no
          // registered run to cancel yet, but the reservation carries
          // its identity, and marking it means the starter stops at
          // its next gate instead of launching a harness the user
          // just cancelled. The row is stamped now; the starter's
          // failure path only touches rows still running, so it can't
          // overwrite this with 'failed'.
          await db.run(
            `UPDATE research_runs SET status = 'cancelled', finished_at = $1 WHERE id = $2 AND status = 'running'`,
            [nowIso(), row.id],
          )
        } else if (
          row.owner_process_id &&
          row.owner_process_id !== deps.runs.processId &&
          researchHeartbeatFresh(row, await dbNowMs(db))
        ) {
          // Another process is running this turn and beating (#63).
          // Stamping the row cancelled here would report a cancel
          // that never reached the agent, which would keep spending
          // tokens behind a row nobody reconciles again. Record the
          // request instead; the owner reads it on its next heartbeat
          // and cancels the run it holds, after which the finished
          // row settles this one the ordinary way.
          await db.run(
            `UPDATE research_runs SET cancel_requested_at = $1
              WHERE id = $2 AND status = 'running' AND cancel_requested_at IS NULL`,
            [nowIso(), row.id],
          )
        } else if (!active && !deps.runs.isStartReserved(row.conversation_id)) {
          await db.run(
            `UPDATE research_runs SET status = 'cancelled', finished_at = $1 WHERE id = $2 AND status = 'running'`,
            [nowIso(), row.id],
          )
        }
        // Otherwise a different run holds the conversation (or one is
        // starting): our turn has ended and its finished row is still
        // landing, so leave the row for the next reconciliation
        // rather than stamping a completed run cancelled.
      }
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.researchCancel,
        targetType: 'research',
        targetId: row.id,
        metadata: { conversationId: row.conversation_id },
        ip: clientIp(request),
      })
      return reply.send({ ok: true, id: row.id })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete('/api/research/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const id = runIdParam(request)
      await reconcileResearchRuns(db, {
        orgId: session.org.id,
        userId: session.user.id,
        runId: id,
        runs: deps.runs,
      })
      const row = await requireOwnedResearchRun(db, session.org.id, session.user.id, id)
      const activeForDelete = deps.runs.get(row.conversation_id)
      if (
        row.status === 'running' &&
        ((row.run_id &&
          ((activeForDelete && activeForDelete.runId === row.run_id) ||
            deps.runs.startReservationRunId(row.conversation_id) === row.run_id)) ||
          // A fresh heartbeat from a sibling is a running turn too
          // (#63); deleting its row would orphan the report it is
          // about to produce.
          (row.owner_process_id &&
            row.owner_process_id !== deps.runs.processId &&
            researchHeartbeatFresh(row, await dbNowMs(db))))
      ) {
        throw new ConflictError('cannot delete a research run while it is still running; cancel it first')
      }
      await db.run('DELETE FROM research_runs WHERE id = $1 AND org_id = $2 AND user_id = $3', [
        row.id,
        session.org.id,
        session.user.id,
      ])
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.researchDelete,
        targetType: 'research',
        targetId: row.id,
        metadata: { status: row.status },
        ip: clientIp(request),
      })
      return reply.send({ ok: true, id: row.id })
    } catch (err) {
      return sendError(reply, err)
    }
  })
}
