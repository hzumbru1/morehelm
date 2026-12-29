/**
 * Offline-queue routes (see docs/offline-queue.md): list, edit, reorder,
 * cancel, and manage worktree/queue holds for a conversation's queued prompts.
 *
 * Tenancy: every route resolves the conversation through the session's org
 * first, so another org's conversation (and its queue) is a 404, never leaked.
 * Listing is open to any org member who can see the conversation, mirroring
 * the message list. Editing, reordering, and hold controls are strictly
 * creator-only; cancelling is restricted to the user who queued the item or
 * an org owner/admin (redacting prompt text when an admin cancels another
 * user's entry).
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
  drainQueuedPrompts,
  editQueuedPromptText,
  expireQueuedPrompts,
  findQueuedPrompt,
  listQueuedPrompts,
  reorderQueuedPromptsForConversation,
  rowToQueuedPrompt,
  setConversationQueueHold,
} from '../offline-queue.js'
import type { RunRegistry } from '../runs.js'
import type { StartConversationRunInput } from './chat.js'
import {
  conversationIdParam,
  requireConversationRow,
  requireCreatorConversationRow,
  requireVisibleConversationRow,
} from './conversations.js'

export interface OfflineQueueRouteDeps {
  startRun?: (input: StartConversationRunInput) => Promise<unknown>
  runs?: RunRegistry
}

export function registerOfflineQueueRoutes(
  app: FastifyInstance,
  db: Db,
  deps: OfflineQueueRouteDeps = {},
): void {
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

  /** Structured queue view including worktree/setup hold state alongside visible items. */
  app.get(
    '/api/conversations/:id/queue',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const conversation = await requireVisibleConversationRow(
          db,
          session.org.id,
          session.user.id,
          conversationIdParam(request),
        )
        await expireQueuedPrompts(db, new Date(), conversation.id)
        const items = await listQueuedPrompts(db, session.org.id, conversation.id)
        const queueHeld = Number(conversation.queue_held) === 1
        return reply.send({
          items,
          queueHeld,
          ...(queueHeld && conversation.queue_held_reason
            ? { queueHeldReason: conversation.queue_held_reason }
            : {}),
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /** Edit a queued or paused prompt's text (creator-only). */
  app.patch(
    '/api/conversations/:id/queue/:itemId',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const conversation = await requireCreatorConversationRow(
          db,
          session.org.id,
          session.user.id,
          conversationIdParam(request),
        )
        if (conversation.archived_at) {
          throw new ConflictError('this conversation is archived; restore it before editing queued prompts')
        }
        const itemId = itemIdParam(request)
        const body = asRecord(request.body)
        const queuedPrompt = await editQueuedPromptText(
          db,
          session.org.id,
          conversation.id,
          session.user.id,
          itemId,
          body.text,
        )
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.chatPromptQueueEdit,
          targetType: 'conversation',
          targetId: conversation.id,
          metadata: {
            conversationId: conversation.id,
            queuedPromptId: queuedPrompt.id,
            textLength: queuedPrompt.text.length,
          },
          ip: clientIp(request),
        })
        return reply.send({
          ok: true,
          queuedPrompt,
          queuedPrompts: await listQueuedPrompts(db, session.org.id, conversation.id),
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /** Reorder all active (`queued` / `paused`) prompts for this conversation (creator-only). */
  app.post(
    '/api/conversations/:id/queue/reorder',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const conversation = await requireCreatorConversationRow(
          db,
          session.org.id,
          session.user.id,
          conversationIdParam(request),
        )
        if (conversation.archived_at) {
          throw new ConflictError('this conversation is archived; restore it before reordering queued prompts')
        }
        const body = asRecord(request.body)
        const queuedPrompts = await reorderQueuedPromptsForConversation(
          db,
          session.org.id,
          conversation.id,
          session.user.id,
          body.itemIds,
        )
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.chatPromptQueueReorder,
          targetType: 'conversation',
          targetId: conversation.id,
          metadata: {
            conversationId: conversation.id,
            count: Array.isArray(body.itemIds) ? body.itemIds.length : 0,
          },
          ip: clientIp(request),
        })
        return reply.send({ ok: true, queuedPrompts })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /** Explicitly set or clear the conversation's queue hold (e.g. after a failed worktree setup). */
  app.post(
    '/api/conversations/:id/queue/hold',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const conversation = await requireCreatorConversationRow(
          db,
          session.org.id,
          session.user.id,
          conversationIdParam(request),
        )
        const body = asRecord(request.body)
        if (typeof body.held !== 'boolean') {
          throw new BadRequestError('held must be a boolean')
        }
        const reason =
          body.held && typeof body.reason === 'string' && body.reason.trim().length > 0
            ? body.reason.trim()
            : null
        await setConversationQueueHold(
          db,
          session.org.id,
          session.user.id,
          conversation.id,
          body.held,
          reason,
        )
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.chatPromptQueueHold,
          targetType: 'conversation',
          targetId: conversation.id,
          metadata: { conversationId: conversation.id, held: body.held },
          ip: clientIp(request),
        })
        if (!body.held && deps.startRun && deps.runs) {
          await drainQueuedPrompts(
            db,
            { startRun: deps.startRun, runs: deps.runs },
            new Date(),
            conversation.id,
          )
        }
        const updated = await requireCreatorConversationRow(
          db,
          session.org.id,
          session.user.id,
          conversation.id,
        )
        const queueHeld = Number(updated.queue_held) === 1
        return reply.send({
          ok: true,
          queueHeld,
          ...(queueHeld && updated.queue_held_reason
            ? { queueHeldReason: updated.queue_held_reason }
            : {}),
          queuedPrompts: await listQueuedPrompts(db, session.org.id, conversation.id),
        })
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

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function queueIdParam(request: FastifyRequest): string {
  const params = request.params as { queueId?: string } | undefined
  const id = params?.queueId
  if (typeof id !== 'string' || id.length === 0) {
    throw new BadRequestError('queued prompt id is required')
  }
  return id
}

function itemIdParam(request: FastifyRequest): string {
  const params = request.params as { itemId?: string } | undefined
  const id = params?.itemId
  if (typeof id !== 'string' || id.length === 0) {
    throw new BadRequestError('queued prompt item id is required')
  }
  return id
}
