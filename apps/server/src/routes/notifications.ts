/**
 * Notification routes: the in-app notification center, per-user preferences,
 * notification approval actions, and Web Push subscription management.
 *
 * Everything here is scoped to the session's user — notifications are
 * per-user rows, so another user's notification id is a 404, exactly like a
 * foreign org's conversation. Preferences live on the user, not the org (the
 * same person keeps one set of choices across their workspaces).
 *
 * The approval action (`POST /api/notifications/:id/act`) answers through
 * the run registry, which is the chat routes' own permission closure — see
 * src/notifications.ts for the design. When the run is gone or the request
 * was already answered elsewhere, the action answers 409 and the
 * notification is resolved, so the stale buttons disappear on refetch.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { NotificationPreferences, PushPublicKey } from '@overseeker/shared'
import type { Db } from '../db.js'
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  requireSession,
  sendError,
} from '../tenancy.js'
import type { RunRegistry } from '../runs.js'
import {
  deletePushSubscription,
  getNotification,
  getNotificationPreferences,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  parsePushSubscription,
  resolveApprovalNotifications,
  resolveVapidConfig,
  savePushSubscription,
  updateNotificationPreferences,
} from '../notifications.js'

export function registerNotificationRoutes(app: FastifyInstance, db: Db, runs: RunRegistry): void {
  app.get('/api/notifications', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const query = asRecord(request.query)
      const limit = typeof query.limit === 'string' ? Number(query.limit) : undefined
      const unreadOnly = query.unread === '1' || query.unread === 'true'
      const result = await listNotifications(db, session.user.id, {
        ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
        unreadOnly,
      })
      return reply.send(result)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/notifications/read-all', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const updated = await markAllNotificationsRead(db, session.user.id)
      return reply.send({ ok: true, updated })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/notifications/:id/read', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const id = paramValue(request.params, 'id')
      if (!id) throw new BadRequestError('notification id is required')
      if (!(await markNotificationRead(db, session.user.id, id))) {
        throw new NotFoundError('notification not found')
      }
      return reply.send({ ok: true, id })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/notifications/:id/act', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const id = paramValue(request.params, 'id')
      if (!id) throw new BadRequestError('notification id is required')
      const body = asRecord(request.body)
      const decision = body.decision
      if (decision !== 'approve' && decision !== 'deny') {
        throw new BadRequestError("decision must be 'approve' or 'deny'")
      }

      const notification = await getNotification(db, session.user.id, id)
      if (!notification) throw new NotFoundError('notification not found')
      if (notification.type !== 'approval_needed' || !notification.approval) {
        throw new BadRequestError('notification has no approval action')
      }
      if (notification.approval.resolved) {
        throw new ConflictError('this approval has already been resolved')
      }
      const conversationId = notification.conversationId
      if (!conversationId) throw new BadRequestError('notification has no conversation')
      const optionId =
        decision === 'approve'
          ? notification.approval.approveOptionId
          : notification.approval.denyOptionId
      if (!optionId) {
        throw new BadRequestError(`the agent offered no ${decision} option for this request`)
      }

      // The registry's closure is the chat route's own answer path; false
      // means the run ended or the request was answered somewhere else —
      // either way the notification is resolved and the action is stale.
      const answered = runs.answerPermission(
        conversationId,
        notification.approval.requestId,
        optionId,
      )
      if (!answered) {
        await resolveApprovalNotifications(db, conversationId, notification.approval.requestId)
        throw new ConflictError('this approval is no longer pending')
      }
      await markNotificationRead(db, session.user.id, id)
      return reply.send({ ok: true, id, decision })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/notifications/preferences', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      return reply.send(await getNotificationPreferences(db, session.user.id))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put('/api/notifications/preferences', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const body = asRecord(request.body)
      const patch: Partial<NotificationPreferences> = {}
      for (const field of ['runFinished', 'runFailed', 'approvalNeeded', 'pushEnabled'] as const) {
        const value = body[field]
        if (value === undefined) continue
        if (typeof value !== 'boolean') {
          throw new BadRequestError(`${field} must be a boolean`)
        }
        patch[field] = value
      }
      return reply.send(await updateNotificationPreferences(db, session.user.id, patch))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get(
    '/api/notifications/push/public-key',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        await requireSession(db, request)
        const config = await resolveVapidConfig(db)
        return reply.send({
          enabled: config !== null,
          publicKey: config?.publicKey ?? null,
        } satisfies PushPublicKey)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.post(
    '/api/notifications/push/subscriptions',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const body = asRecord(request.body)
        const subscription = parsePushSubscription(body.subscription ?? body)
        if (!subscription) throw new BadRequestError('a valid push subscription is required')
        await savePushSubscription(db, session.user.id, subscription)
        return reply.send({ ok: true, endpoint: subscription.endpoint })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete(
    '/api/notifications/push/subscriptions',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const body = asRecord(request.body)
        const query = asRecord(request.query)
        const endpoint =
          typeof body.endpoint === 'string'
            ? body.endpoint
            : typeof query.endpoint === 'string'
              ? query.endpoint
              : ''
        if (!endpoint) throw new BadRequestError('endpoint is required')
        if (!(await deletePushSubscription(db, session.user.id, endpoint))) {
          throw new NotFoundError('push subscription not found')
        }
        return reply.send({ ok: true, endpoint })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}

function paramValue(params: unknown, key: string): string | null {
  const record = asRecord(params)
  const value = record[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
