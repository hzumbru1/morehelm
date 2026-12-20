/**
 * Public account-recovery endpoints (#35); the logic and the security
 * reasoning live in src/account-recovery.ts.
 *
 *   POST /api/auth/recovery/inspect    { token } → what the recovery page
 *                                      must ask for (never anything secret)
 *   POST /api/auth/recovery/totp-setup { token, currentPassword? } → a fresh
 *                                      authenticator secret, after the
 *                                      surviving-factor proof
 *   POST /api/auth/recovery/complete   { token, newPassword?, currentPassword?,
 *                                      proofTotpCode?, enrollmentCode? } →
 *                                      { ok, session, recoveryCodes } plus a
 *                                      session cookie, except for SSO-only
 *                                      accounts, which sign in through their
 *                                      identity provider instead
 *
 * The token always arrives in the request body. The link itself carries it
 * in the URL fragment, so it never appears in a request line or a log.
 */
import type { FastifyInstance } from 'fastify'
import type { Db } from '../db.js'
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from '../auth.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import {
  completeRecovery,
  inspectRecovery,
  startRecoveryTotpSetup,
} from '../account-recovery.js'
import { AUTH_RATE_LIMIT_ROUTES, enforceRateLimit } from '../rate-limit.js'
import { InstanceSecretKeyMissingError } from '../settings.js'
import { HttpError, attachSessionCookie, sendError } from '../tenancy.js'

export function registerRecoveryRoutes(app: FastifyInstance, db: Db): void {
  app.post('/api/auth/recovery/inspect', async (request, reply) => {
    if (enforceRateLimit(request, reply, AUTH_RATE_LIMIT_ROUTES.recovery)) return reply
    try {
      const body = asRecord(request.body)
      return reply.send(await inspectRecovery(db, text(body.token)))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/auth/recovery/totp-setup', async (request, reply) => {
    if (enforceRateLimit(request, reply, AUTH_RATE_LIMIT_ROUTES.recovery)) return reply
    try {
      const body = asRecord(request.body)
      return reply.send(
        await startRecoveryTotpSetup(db, {
          token: text(body.token),
          currentPassword: text(body.currentPassword),
        }),
      )
    } catch (err) {
      if (err instanceof InstanceSecretKeyMissingError) {
        return reply.code(503).send({ error: err.message })
      }
      return sendError(reply, err)
    }
  })

  app.post('/api/auth/recovery/complete', async (request, reply) => {
    if (enforceRateLimit(request, reply, AUTH_RATE_LIMIT_ROUTES.recovery)) return reply
    try {
      const body = asRecord(request.body)
      const token = text(body.token)
      const newPassword = text(body.newPassword)
      // Ask the token what it demands before judging the password, so a
      // TOTP-only recovery isn't failed for omitting one.
      const inspection = await inspectRecovery(db, token)
      if (inspection.requiresNewPassword) {
        if (!newPassword) throw new HttpError(400, 'a new password is required')
        if (newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > MAX_PASSWORD_LENGTH) {
          throw new HttpError(
            400,
            `password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters`,
          )
        }
      }
      const completed = await completeRecovery(db, {
        token,
        newPassword,
        currentPassword: text(body.currentPassword),
        proofTotpCode: text(body.proofTotpCode),
        enrollmentCode: text(body.enrollmentCode),
      })
      if (completed.sessionToken) attachSessionCookie(reply, completed.sessionToken)
      await writeAudit(db, {
        orgId: completed.orgId,
        actorUserId: completed.userId,
        action: AUDIT_ACTIONS.memberRecoveryComplete,
        targetType: 'user',
        targetId: completed.userId,
        metadata: {
          email: completed.email,
          resetPassword: completed.plan.resetPassword,
          reenrolledTotp: completed.plan.clearTotp,
        },
        ip: clientIp(request),
      })
      return reply.send({
        ok: true,
        session: completed.session,
        recoveryCodes: completed.recoveryCodes,
      })
    } catch (err) {
      if (err instanceof InstanceSecretKeyMissingError) {
        return reply.code(503).send({ error: err.message })
      }
      return sendError(reply, err)
    }
  })
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
