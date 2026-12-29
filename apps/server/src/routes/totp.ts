/**
 * Per-user TOTP Two-Factor Authentication routes (schema v38):
 *
 *   GET  /api/account/totp
 *   POST /api/account/totp/setup
 *   POST /api/account/totp/enable
 *   POST /api/account/totp/disable
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { TotpSetupResponse, TotpStatus } from '@morehelm/shared'
import type { Db } from '../db.js'
import { nowIso, withTransaction } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import {
  SSO_ONLY_PASSWORD_HASH,
  hashSessionToken,
  verifyPassword,
  type UserRow, revokeUserApiTokens
} from '../auth.js'
import { AUTH_RATE_LIMIT_ROUTES, enforceUserRateLimit } from '../rate-limit.js'
import { InstanceSecretKeyMissingError } from '../settings.js'
import {
  BadRequestError,
  ConflictError,
  UnauthorizedError,
  readSessionToken,
  requireSession,
  sendError,
} from '../tenancy.js'
import {
  buildOtpAuthUri,
  clearTotpAttempts,
  deleteOidcTotpChallenges,
  generateRecoveryCodes,
  generateTotpSecret,
  getUserTotpRow,
  matchTotpStep,
  openTotpSecret,
  parseRecoveryHashes,
  sealTotpSecret,
  verifyAndConsumeUserTotp,
  type UserTotpRow,
} from '../totp.js'

type TotpStatusResponse = TotpStatus & { ssoOnly: boolean }

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function isSsoOnlyPasswordHash(hash: string): boolean {
  return hash === SSO_ONLY_PASSWORD_HASH || hash.startsWith('oidc$')
}

function currentSessionHash(request: FastifyRequest): string | null {
  const token = readSessionToken(request)
  return token ? hashSessionToken(token) : null
}

export function registerTotpRoutes(app: FastifyInstance, db: Db): void {
  app.get('/api/account/totp', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const [row, account] = await Promise.all([
        getUserTotpRow(db, session.user.id),
        db.get<Pick<UserRow, 'password_hash'>>(
          'SELECT password_hash FROM users WHERE id = $1',
          [session.user.id],
        ),
      ])
      const ssoOnly = !account || isSsoOnlyPasswordHash(account.password_hash)
      const status: TotpStatusResponse = {
        enabled: row !== undefined && row.enabled !== 0,
        enabledAt: row && row.enabled !== 0 ? row.enabled_at : null,
        recoveryCodesRemaining:
          row && row.enabled !== 0 ? parseRecoveryHashes(row.recovery_hashes_json).length : 0,
        ssoOnly,
      }
      return reply.send(status)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/account/totp/setup', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (enforceUserRateLimit(request, reply, AUTH_RATE_LIMIT_ROUTES.totpSetup, session.user.id)) {
        return reply
      }

      const body = asRecord(request.body)
      const password = typeof body.password === 'string' ? body.password : ''
      if (!password) {
        throw new BadRequestError('current password is required')
      }

      const account = await db.get<Pick<UserRow, 'password_hash'>>(
        'SELECT password_hash FROM users WHERE id = $1',
        [session.user.id],
      )
      if (!account) throw new UnauthorizedError('account not found')
      if (isSsoOnlyPasswordHash(account.password_hash)) {
        throw new ConflictError(
          'this single sign-on account has no password; manage two-factor authentication in your identity provider',
        )
      }
      if (!verifyPassword(password, account.password_hash)) {
        throw new UnauthorizedError('invalid password')
      }

      const existing = await getUserTotpRow(db, session.user.id)
      if (existing && existing.enabled !== 0) {
        throw new ConflictError('two-factor authentication is already enabled; disable it first')
      }

      const secretBase32 = generateTotpSecret()
      const ciphertext = sealTotpSecret(secretBase32)
      const now = nowIso()

      // Atomic guard (NEW-20): never overwrite an already-enabled secret in a race.
      const affected = await db.run(
        `INSERT INTO user_totp
           (user_id, secret_ciphertext, enabled, recovery_hashes_json, last_used_step, enabled_at, updated_at)
         VALUES ($1, $2, 0, '[]', NULL, NULL, $3)
         ON CONFLICT (user_id) DO UPDATE
           SET secret_ciphertext = EXCLUDED.secret_ciphertext,
               enabled = 0,
               recovery_hashes_json = '[]',
               last_used_step = NULL,
               enabled_at = NULL,
               updated_at = EXCLUDED.updated_at
         WHERE user_totp.enabled = 0`,
        [session.user.id, ciphertext, now],
      )
      if (affected === 0) {
        throw new ConflictError('two-factor authentication is already enabled; disable it first')
      }

      const response: TotpSetupResponse = {
        secretBase32,
        otpauthUri: buildOtpAuthUri({
          accountEmail: session.user.email,
          secretBase32,
        }),
      }
      return reply.send(response)
    } catch (err) {
      if (err instanceof InstanceSecretKeyMissingError) {
        return reply.code(503).send({ error: err.message })
      }
      return sendError(reply, err)
    }
  })

  app.post('/api/account/totp/enable', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (
        enforceUserRateLimit(request, reply, AUTH_RATE_LIMIT_ROUTES.totpEnable, session.user.id)
      ) {
        return reply
      }

      const body = asRecord(request.body)
      const code = typeof body.code === 'string' ? body.code.trim() : ''
      if (!code) throw new BadRequestError('verification code is required')

      const currentHash = currentSessionHash(request)
      const { plaintext, now } = await withTransaction(db, async (tx) => {
        const row = await tx.get<UserTotpRow>(
          `SELECT user_id, secret_ciphertext, enabled, recovery_hashes_json, last_used_step, enabled_at, updated_at
             FROM user_totp
            WHERE user_id = $1 FOR UPDATE`,
          [session.user.id],
        )
        if (!row) {
          throw new BadRequestError('run TOTP setup before enabling two-factor authentication')
        }
        if (row.enabled !== 0) {
          throw new ConflictError('two-factor authentication is already enabled')
        }

        const secret = openTotpSecret(row.secret_ciphertext)
        const matchedStep = matchTotpStep(secret, code)
        if (matchedStep === null) {
          throw new BadRequestError('invalid 6-digit authenticator code')
        }

        const { plaintext, hashes } = generateRecoveryCodes()
        const now = nowIso()
        // Atomic CAS (NEW-20): ensure the secret verified above was not rotated or enabled concurrently.
        const updated = await tx.run(
          `UPDATE user_totp
              SET enabled = 1,
                  recovery_hashes_json = $1,
                  last_used_step = $2,
                  enabled_at = $3,
                  updated_at = $3
            WHERE user_id = $4
              AND enabled = 0
              AND secret_ciphertext = $5`,
          [JSON.stringify(hashes), matchedStep, now, session.user.id, row.secret_ciphertext],
        )
        if (updated !== 1) {
          throw new ConflictError('two-factor authentication state changed; please try again')
        }

        await deleteOidcTotpChallenges(tx, session.user.id)
        // Revoke every other live session (#6) so pre-2FA sessions cannot survive enrollment.
        if (currentHash) {
          await tx.run('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [
            session.user.id,
            currentHash,
          ])
          await revokeUserApiTokens(tx, session.user.id)
        }

        return { plaintext, now }
      })

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.totpEnable,
        targetType: 'user',
        targetId: session.user.id,
        metadata: { recoveryCodesIssued: plaintext.length },
        ip: clientIp(request),
      })

      return reply.send({
        enabled: true,
        enabledAt: now,
        recoveryCodes: plaintext,
      })
    } catch (err) {
      if (err instanceof InstanceSecretKeyMissingError) {
        return reply.code(503).send({ error: err.message })
      }
      return sendError(reply, err)
    }
  })

  app.post('/api/account/totp/disable', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (
        enforceUserRateLimit(request, reply, AUTH_RATE_LIMIT_ROUTES.totpDisable, session.user.id)
      ) {
        return reply
      }

      const body = asRecord(request.body)
      const password = typeof body.password === 'string' ? body.password : ''
      const code = typeof body.code === 'string' ? body.code.trim() : ''
      if (!password || !code) {
        throw new BadRequestError('current password and authenticator or recovery code are required')
      }

      const account = await db.get<Pick<UserRow, 'password_hash'>>(
        'SELECT password_hash FROM users WHERE id = $1',
        [session.user.id],
      )
      if (!account) throw new UnauthorizedError('account not found')
      if (isSsoOnlyPasswordHash(account.password_hash)) {
        throw new ConflictError(
          'this single sign-on account has no password; manage two-factor authentication in your identity provider',
        )
      }

      if (!verifyPassword(password, account.password_hash)) {
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.totpDisableFailed,
          targetType: 'user',
          targetId: session.user.id,
          metadata: { reason: 'invalid_password' },
          ip: clientIp(request),
        })
        throw new UnauthorizedError('invalid password')
      }

      const check = await verifyAndConsumeUserTotp(db, session.user.id, code)
      if (!check.required) {
        throw new BadRequestError('two-factor authentication is not enabled')
      }
      if (!check.valid) {
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.totpDisableFailed,
          targetType: 'user',
          targetId: session.user.id,
          metadata: { reason: 'invalid_code' },
          ip: clientIp(request),
        })
        throw new BadRequestError('invalid authenticator or recovery code')
      }

      const currentHash = currentSessionHash(request)
      await withTransaction(db, async (tx) => {
        await tx.run('DELETE FROM user_totp WHERE user_id = $1', [session.user.id])
        // Pending OIDC challenges die with the factor (#37) — an attacker
        // holding one must not be able to complete it with no code.
        await deleteOidcTotpChallenges(tx, session.user.id)
        await clearTotpAttempts(tx, session.user.id)
        // Revoke all other live sessions (#6) when 2FA protection is removed.
        if (currentHash) {
          await tx.run('DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2', [
            session.user.id,
            currentHash,
          ])
          await revokeUserApiTokens(tx, session.user.id)
        }
      })

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.totpDisable,
        targetType: 'user',
        targetId: session.user.id,
        metadata: { usedRecoveryCode: Boolean(check.usedRecoveryCode) },
        ip: clientIp(request),
      })

      const status: TotpStatusResponse = {
        enabled: false,
        enabledAt: null,
        recoveryCodesRemaining: 0,
        ssoOnly: false,
      }
      return reply.send(status)
    } catch (err) {
      if (err instanceof InstanceSecretKeyMissingError) {
        return reply.code(503).send({ error: err.message })
      }
      return sendError(reply, err)
    }
  })
}
