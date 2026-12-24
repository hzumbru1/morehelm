/**
 * Checkpoint routes: list a conversation's checkpoints and rewind to
 * one (see docs/checkpoints.md).
 *
 * Tenancy: the conversation is loaded visibility-scoped first (a
 * foreign or unshared conversation is a 404), and the checkpoint lookup
 * is scoped to that conversation + org, so another org's checkpoint is
 * indistinguishable from a missing one. Listing follows visibility (a
 * sharee may inspect); rewinding is creator-only — it rewrites files on
 * the creator's device. The rewind refuses while a run is live on the
 * conversation (409) — rewinding files under a running agent would
 * race its writes — and performs the file operations through the
 * conversation device's org-scoped files API only.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import { acquireConversationWorkHold } from '../conversation-cold-archive.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { listConversationCheckpoints, performRewind } from '../checkpoints.js'
import type { RunRegistry } from '../runs.js'
import type { AcpSessionPool } from '../acp/session-pool.js'
import {
  BadRequestError,
  ConflictError,
  requireSession,
  sendError,
} from '../tenancy.js'
import {
  conversationIdParam,
  requireCreatorConversationRow,
  requireVisibleConversationRow,
} from './conversations.js'

export interface CheckpointRouteDeps {
  /** The hub's live run registry (shared with the chat routes in `buildApp`). */
  runs?: RunRegistry
  /** Warm ACP session pool to dispose when a conversation rewinds. */
  acpSessionPool?: Pick<AcpSessionPool, 'disposeForConversation'>
}

/** Longest a checkpoint listing waits for a just-finished run to be saved. */
const FINISHING_WAIT_MS = 5_000
const FINISHING_POLL_MS = 25

/**
 * A run's `done` event reaches the chat before its checkpoint is saved, and
 * the chat lists checkpoints as soon as it sees `done`. Wait out that span
 * (bounded, best effort) so the listing is not stale the moment it arrives.
 */
async function waitForFinishingRun(
  runs: RunRegistry | undefined,
  conversationId: string,
): Promise<void> {
  const run = runs?.get(conversationId)
  if (!run?.isFinished()) return
  const deadline = Date.now() + FINISHING_WAIT_MS
  while (!run.hasRecorded() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, FINISHING_POLL_MS))
  }
}

export function registerCheckpointRoutes(
  app: FastifyInstance,
  db: Db,
  deps: CheckpointRouteDeps = {},
): void {
  app.get(
    '/api/conversations/:id/checkpoints',
    async (request: FastifyRequest, reply: FastifyReply) => {
      let releaseHold: (() => void) | undefined
      try {
        const session = await requireSession(db, request)
        const conversation = await requireVisibleConversationRow(
          db,
          session.org.id,
          session.user.id,
          conversationIdParam(request),
        )
        await waitForFinishingRun(deps.runs, conversation.id)
        releaseHold = await acquireConversationWorkHold(db, session.org.id, conversation.id)
        return reply.send(await listConversationCheckpoints(db, session.org.id, conversation.id))
      } catch (err) {
        return sendError(reply, err)
      } finally { releaseHold?.() }
    },
  )

  app.post(
    '/api/conversations/:id/checkpoints/:checkpointId/rewind',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const conversation = await requireCreatorConversationRow(
          db,
          session.org.id,
          session.user.id,
          conversationIdParam(request),
        )
        const checkpointId = paramValue(request.params, 'checkpointId')
        if (!checkpointId) throw new BadRequestError('checkpoint id is required')
        const activeRun = deps.runs?.get(conversation.id)
        if (activeRun) {
          // A finished run still registered is inside its finishing
          // span — its checkpoint entries are still being written — so
          // the refusal stands, but "stop it" would be a lie: the run
          // already finished, and cancelling a finished run is a
          // no-op. Say what is actually true: it is still saving, and
          // the state clears on its own in a moment.
          throw new ConflictError(
            activeRun.isFinished()
              ? 'a run for this conversation just finished and is still saving; wait a moment and try again'
              : 'a run is active for this conversation; stop it before rewinding',
          )
        }
        // No access is built here: performRewind roots each affected
        // checkpoint's restores at that checkpoint's own stored
        // capture-time cwd, because a rewound range can span a
        // working-directory change. A single access rooted anywhere —
        // the conversation's current cwd, or even the target
        // checkpoint's alone — would leave the other runs' files
        // outside the jail: reported not-restored while their
        // messages still flag rewound.
        const result = await performRewind(db, {
          orgId: session.org.id,
          conversation,
          checkpointId,
        })
        await deps.acpSessionPool?.disposeForConversation(session.org.id, conversation.id)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.checkpointRewind,
          targetType: 'checkpoint',
          targetId: checkpointId,
          metadata: {
            conversationId: conversation.id,
            restored: result.restored.length,
            deleted: result.deleted.length,
            notRestored: result.notRestored.length,
            messagesRewound: result.messagesRewound,
          },
          ip: clientIp(request),
        })
        return reply.send(result)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}

function paramValue(params: unknown, key: string): string | null {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return null
  const value = (params as Record<string, unknown>)[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}
