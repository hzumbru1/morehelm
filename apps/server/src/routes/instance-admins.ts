/**
 * Instance-admin seat management (Settings → Instance), restricted to the
 * instance admin — the deployment operator seat, not an org role.
 *
 * The seat is no longer necessarily a single account: `instance_admins` holds
 * one row per admin, the first account ever registered claims the initial seat
 * (see settings.ts `ensureFirstInstanceAdmin`), and the current admin(s) can
 * grant the seat to another user or transfer it:
 *
 *   GET    /api/admin/admins            list every instance admin (user id,
 *                                       email, name, account creation time).
 *   POST   /api/admin/admins            body `{ userId }` or `{ email }`:
 *                                       grant the seat to an existing user.
 *                                       An unknown user is `404`; a user who
 *                                       already holds the seat is `409`.
 *   DELETE /api/admin/admins/:userId    revoke the seat. The last instance
 *                                       admin can never be revoked (`409`).
 *                                       A user who does not hold the seat is
 *                                       `404`.
 *   POST   /api/admin/admins/transfer   body `{ userId }` or `{ email }`:
 *                                       atomically grant the seat to the target
 *                                       and revoke it from the caller, so the
 *                                       deployment never passes through zero
 *                                       admins. The target cannot be the
 *                                       caller (`400`); an unknown target is
 *                                       `404`.
 *
 * `401` for anonymous requests, `403` for any signed-in account that is not
 * an instance admin. Grant/revoke/transfer are audited as
 * `instance_admin.grant` / `instance_admin.revoke` /
 * `instance_admin.transfer` scoped to the actor's org, with the affected
 * user as the target and no secrets in metadata.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { enforceAdminReauthRateLimit, requireFreshReauthentication } from '../fresh-reauth.js'
import {
  grantInstanceAdmin,
  listInstanceAdmins,
  requireInstanceAdmin,
  revokeInstanceAdmin,
  transferInstanceAdmin,
  type InstanceAdmin,
} from '../settings.js'
import {
  BadRequestError,
  HttpError,
  NotFoundError,
  sendError,
} from '../tenancy.js'

/** Path of the instance-admin seat endpoints. */
export const ADMIN_ADMINS_PATH = '/api/admin/admins'

export function registerInstanceAdminRoutes(app: FastifyInstance, db: Db): void {
  app.get(ADMIN_ADMINS_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      await requireInstanceAdmin(db, request)
      const admins = await listInstanceAdmins(db)
      return reply.send({ admins })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post(ADMIN_ADMINS_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { session } = await requireInstanceAdmin(db, request)
      if (enforceAdminReauthRateLimit(request, reply, session.user.id)) return reply
      const body = asRecord(request.body)
      await requireFreshReauthentication(db, request, session.user.id, {
        password: body.password,
        totpCode: body.totpCode,
      })
      const target = await resolveTargetUser(db, request.body)

      const granted = await grantInstanceAdmin(db, target.id)
      if (!granted) throw new HttpError(409, 'this user is already an instance admin')

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.instanceAdminGrant,
        targetType: 'user',
        targetId: target.id,
        metadata: { email: target.email },
        ip: clientIp(request),
      })

      const admins = await listInstanceAdmins(db)
      return reply.send({ admins, granted: adminView(admins, target.id) })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete<{ Params: { userId: string } }>(
    `${ADMIN_ADMINS_PATH}/:userId`,
    async (request, reply) => {
      try {
        const { session } = await requireInstanceAdmin(db, request)
        if (enforceAdminReauthRateLimit(request, reply, session.user.id)) return reply
        const body = asRecord(request.body)
        await requireFreshReauthentication(db, request, session.user.id, {
          password: body.password,
          totpCode: body.totpCode,
        })
        const userId = readAdminId(request)

        const target = await db.get<{ id: string; email: string }>(
          'SELECT id, email FROM users WHERE id = $1',
          [userId],
        )
        if (!target) throw new NotFoundError('user not found')
        const revoked = await revokeInstanceAdmin(db, userId)
        if (!revoked) throw new NotFoundError('this user is not an instance admin')

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.instanceAdminRevoke,
          targetType: 'user',
          targetId: target.id,
          metadata: { email: target.email },
          ip: clientIp(request),
        })

        return reply.send({ admins: await listInstanceAdmins(db) })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.post(`${ADMIN_ADMINS_PATH}/transfer`, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const { session } = await requireInstanceAdmin(db, request)
      if (enforceAdminReauthRateLimit(request, reply, session.user.id)) return reply
      const body = asRecord(request.body)
      await requireFreshReauthentication(db, request, session.user.id, {
        password: body.password,
        totpCode: body.totpCode,
      })
      const target = await resolveTargetUser(db, request.body)
      if (target.id === session.user.id) {
        throw new BadRequestError('the instance-admin seat cannot be transferred to yourself')
      }

      await transferInstanceAdmin(db, session.user.id, target.id)

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.instanceAdminTransfer,
        targetType: 'user',
        targetId: target.id,
        metadata: { email: target.email, fromUserId: session.user.id },
        ip: clientIp(request),
      })

      return reply.send({ admins: await listInstanceAdmins(db) })
    } catch (err) {
      return sendError(reply, err)
    }
  })
}

/** The admin row for `userId` out of a list reply, or null when absent. */
function adminView(admins: InstanceAdmin[], userId: string): InstanceAdmin | null {
  return admins.find((admin) => admin.userId === userId) ?? null
}

/**
 * Resolve a grant/transfer target from `{ userId }` or `{ email }`.
 *
 * `email` is looked up globally (accounts are global; the seat is
 * deployment-wide), so an admin can grant the seat to someone outside their
 * own org. An unknown id/email is a `404` that does not say which field was
 * wrong beyond "user not found".
 */
async function resolveTargetUser(
  db: Db,
  body: unknown,
): Promise<{ id: string; email: string }> {
  const record =
    body !== null && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {}
  const userId = typeof record.userId === 'string' ? record.userId.trim() : ''
  const email = typeof record.email === 'string' ? record.email.trim().toLowerCase() : ''
  if (!userId && !email) {
    throw new BadRequestError('userId or email is required')
  }
  const row = userId
    ? await db.get<{ id: string; email: string }>('SELECT id, email FROM users WHERE id = $1', [
        userId,
      ])
    : await db.get<{ id: string; email: string }>('SELECT id, email FROM users WHERE email = $1', [
        email,
      ])
  if (!row) throw new NotFoundError('user not found')
  return row
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function readAdminId(request: FastifyRequest): string {
  const raw = (request.params as { userId?: unknown } | undefined)?.userId
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new BadRequestError('instance admin id is required')
  }
  return raw
}
