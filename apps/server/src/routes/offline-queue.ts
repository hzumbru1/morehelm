/**
 * Offline-queue routes (see docs/offline-queue.md): list a conversation's
 * queued prompts and cancel one.
 *
 * Tenancy: both routes resolve the conversation through the session's
 * org first, so another org's conversation (and therefore its queue) is
 * a 404, never leaked. Listing is open to any org member who can see the
 * conversation, mirroring the message list. Cancelling is restricted to
 * the user who queued the item, or an org owner/admin — the same
 * "owner or admin" pattern the member/quota routes use (`session.role`).
 *
 * Cancelling deletes the row: until the delete, the item is visible in
 * the list with status `queued`; the delete response returns the item
 * with status `cancelled` so the caller can show what was removed.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  requireSession,
  sendError,
} from '../tenancy.js'
import {
  expireQueuedPrompts,
  findQueuedPrompt,
  listQueuedPrompts,
  rowToQueuedPrompt,
} from '../offline-queue.js'
import {
  conversationIdParam,
  requireConversationRow,
  requireVisibleConversationRow,
} from './conversations.js'

export function registerOfflineQueueRoutes(app: FastifyInstance, db: Db): void {
  app.get(
    '/api/conversations/:id/queued-prompts',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const conversation = await requireVisibleConversationRow(
          db,
          session.org.id,
          session.user.id,
          conversationIdParam(request),
        )
        // Opportunistic expiry so the list is truthful even between
        // drain sweeps (and when the scheduler is disabled).
        await expireQueuedPrompts(db, new Date(), conversation.id)
        return reply.send(await listQueuedPrompts(db, session.org.id, conversation.id))
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete(
    '/api/conversations/:id/queued-prompts/:queueId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        // The cancel permission lives on the queue entry itself (its
        // owner, or an org admin — checked below), not on conversation
        // visibility: an admin must be able to cancel a stuck entry on a
        // conversation they cannot read. The conversation load here is
        // therefore org-scoped; the LIST above stays visibility-scoped,
        // so entries cannot be enumerated through this route either.
        const conversation = await requireConversationRow(
          db,
          session.org.id,
          conversationIdParam(request),
        )
        const queueId = queueIdParam(request)
        const row = await findQueuedPrompt(db, session.org.id, conversation.id, queueId)
        if (!row) throw new NotFoundError('queued prompt not found')
        const isOwner = row.user_id === session.user.id
        const isAdmin = session.role === 'owner' || session.role === 'admin'
        if (!isOwner && !isAdmin) {
          throw new NotFoundError('queued prompt not found')
        }
        if (row.status !== 'queued' && row.status !== 'paused') {
          throw new ConflictError(`queued prompt is already ${row.status}`)
        }
        const deleted = await db.run(
          'DELETE FROM queued_prompts WHERE id = $1 AND org_id = $2 AND status = $3',
          [row.id, session.org.id, row.status],
        )
        if (deleted === 0) {
          throw new ConflictError('queued prompt is no longer queued')
        }
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.chatPromptQueueCancel,
          targetType: 'conversation',
          targetId: conversation.id,
          metadata: { conversationId: conversation.id, queuedPromptId: row.id },
          ip: clientIp(request),
        })
        const queuedPrompt = {
          ...rowToQueuedPrompt(row),
          status: 'cancelled' as const,
          ...(isOwner ? {} : { text: '', attachmentIds: [] }),
        }
        return reply.send({ ok: true, queuedPrompt })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}

function queueIdParam(request: FastifyRequest): string {
  const params = request.params as { queueId?: string } | undefined
  const id = params?.queueId
  if (typeof id !== 'string' || id.length === 0) {
    throw new BadRequestError('queued prompt id is required')
  }
  return id
}
