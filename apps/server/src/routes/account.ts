/**
 * Self-service account security routes.
 *
 * `POST /api/account/password` verifies the current password, replaces it with
 * a fresh scrypt hash, revokes every existing session, and issues one fresh
 * `wb_session` cookie for the browser performing the change. Passwords, hashes
 * and session tokens are never included in the response or audit metadata.
 *
 * Sessions (schema v25 round): `GET /api/account/sessions` lists the
 * signed-in user's live sessions, `DELETE /api/account/sessions/:id`
 * revokes one, and `POST /api/account/sessions/revoke-others` revokes
 * every other one. Sessions are server-side rows, so a revocation takes
 * effect on the revoked token's very next request. The schema stores no
 * user-agent or IP per session, so the list carries created/expiry times
 * only — nothing is invented. A session's listed `id` is its stored
 * token hash: enough to name the row, useless as a credential.
 * Revoking the current session is a sign-out (the cookie is cleared);
 * revoke-others never touches the current session.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import { withTransaction } from '../db.js'
import type { UserSession } from '@morehelm/shared'
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  SSO_ONLY_PASSWORD_HASH,
  createSession,
  destroyUserSessions,
  hashPassword,
  hashSessionToken,
  primarySessionUser,
  verifyPassword,
  type SessionAuthMethod,
  type UserRow,
} from '../auth.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { AUTH_RATE_LIMIT_ROUTES, enforceUserRateLimit } from '../rate-limit.js'
import { deleteOidcTotpChallenges, verifyAndConsumeUserTotp } from '../totp.js'
import { hasPendingRecovery } from '../account-recovery.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  attachSessionCookie,
  clearSessionCookie,
  readSessionToken,
  requireSession,
  sendError,
} from '../tenancy.js'

export const ACCOUNT_PASSWORD_CHANGE_ACTION = 'account.password_change'

export function registerAccountRoutes(app: FastifyInstance, db: Db): void {
  app.post('/api/account/password', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      if (
        enforceUserRateLimit(
          request,
          reply,
          AUTH_RATE_LIMIT_ROUTES.accountPassword,
          session.user.id,
        )
      ) {
        return reply
      }
      const { currentPassword, newPassword, totpCode } = parsePasswordChange(request.body)

      // Verify currentPassword and TOTP BEFORE acquiring the row lock so CPU-bound
      // scryptSync never holds a `FOR UPDATE` lock (NEW-19).
      const precheck = await db.get<Pick<UserRow, 'password_hash'>>(
        'SELECT password_hash FROM users WHERE id = $1',
        [session.user.id],
      )
      if (!precheck) throw new UnauthorizedError('account not found')
      if (
        precheck.password_hash === SSO_ONLY_PASSWORD_HASH ||
        precheck.password_hash.startsWith('oidc$')
      ) {
        throw new ConflictError(
          'this single sign-on account has no password; use your identity provider to sign in',
        )
      }
      if (!verifyPassword(currentPassword, precheck.password_hash)) {
        throw new BadRequestError('current password is incorrect')
      }

      const totpCheck = await verifyAndConsumeUserTotp(db, session.user.id, totpCode)
      if (totpCheck.required && !totpCheck.valid) {
        return reply.code(401).send({
          error: totpCode.trim()
            ? 'invalid two-factor authentication code'
            : 'two-factor authentication code required',
          totpRequired: true,
        })
      }

      const nextPasswordHash = hashPassword(newPassword)

      // Lock the user row so a concurrent self-change/admin reset cannot race.
      // Re-check the verified credential epoch, replace the hash, revoke all old
      // sessions, and mint the replacement session atomically in one transaction.
      const { current, token } = await withTransaction(db, async (tx) => {
        const account = await tx.get<Pick<UserRow, 'password_hash'>>(
          'SELECT password_hash FROM users WHERE id = $1 FOR UPDATE',
          [session.user.id],
        )
        if (!account) throw new UnauthorizedError('account not found')
        if (account.password_hash !== precheck.password_hash) {
          throw new BadRequestError('current password is incorrect')
        }
        if (await hasPendingRecovery(tx, session.user.id)) {
          throw new ForbiddenError('account recovery is pending; finish it from the recovery link')
        }

        // How this browser signed in, read before its row is destroyed
        // (#36). Changing a password doesn't un-vouch a session the
        // identity provider vouched for, and reissuing it as a password
        // session would have an SSO-only workspace throw the fresh
        // cookie away on the next request. A row that predates the
        // column proves nothing, so it comes back as the restrictive
        // answer.
        const currentToken = readSessionToken(request)
        const currentRow = currentToken
          ? await tx.get<{ auth_method: SessionAuthMethod | null }>(
              'SELECT auth_method FROM sessions WHERE token_hash = $1 AND user_id = $2',
              [hashSessionToken(currentToken), session.user.id],
            )
          : undefined
        const authMethod: SessionAuthMethod =
          currentRow?.auth_method === 'oidc' ? 'oidc' : 'password'
        await tx.run('UPDATE users SET password_hash = $1 WHERE id = $2', [
          nextPasswordHash,
          session.user.id,
        ])
        await destroyUserSessions(tx, session.user.id)
        // A pending OIDC TOTP challenge was minted under the old password (#37).
        await deleteOidcTotpChallenges(tx, session.user.id)

        const current = await primarySessionUser(tx, session.user.id)
        if (!current) throw new UnauthorizedError('account session is no longer available')
        const token = await createSession(tx, current.user.id, authMethod)
        return { current, token }
      })

      attachSessionCookie(reply, token)

      await writeAudit(db, {
        orgId: current.org.id,
        actorUserId: current.user.id,
        action: ACCOUNT_PASSWORD_CHANGE_ACTION,
        targetType: 'user',
        targetId: current.user.id,
        metadata: {
          email: current.user.email,
          ...(totpCheck.required
            ? { totp: true, usedRecoveryCode: Boolean(totpCheck.usedRecoveryCode) }
            : {}),
        },
        ip: clientIp(request),
      })
      return reply.send(current)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/account/sessions', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      const currentHash = currentSessionHash(request)
      const rows = await db.all<{ token_hash: string; created_at: string; expires_at: string }>(
        `SELECT token_hash, created_at, expires_at FROM sessions
          WHERE user_id = $1 AND expires_at > $2
          ORDER BY created_at DESC`,
        [session.user.id, new Date().toISOString()],
      )
      const sessions: UserSession[] = rows.map((row) => ({
        id: row.token_hash,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        current: currentHash !== null && row.token_hash === currentHash,
      }))
      return reply.send({ sessions })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete<{ Params: { id: string } }>('/api/account/sessions/:id', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      const targetHash = request.params.id
      const currentHash = currentSessionHash(request)
      const isCurrent = currentHash !== null && targetHash === currentHash
      // Scoped to the caller's own sessions: another user's session id is
      // a 404, never a revocation of someone else's sign-in.
      const removed = await db.run('DELETE FROM sessions WHERE token_hash = $1 AND user_id = $2', [
        targetHash,
        session.user.id,
      ])
      if (removed === 0) throw new NotFoundError('session not found')
      if (isCurrent) clearSessionCookie(reply)
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.sessionRevoke,
        targetType: 'user',
        targetId: session.user.id,
        metadata: { current: isCurrent },
        ip: clientIp(request),
      })
      return reply.send({ ok: true, current: isCurrent })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/account/sessions/revoke-others', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      const currentHash = currentSessionHash(request)
      if (!currentHash) throw new UnauthorizedError()
      const revoked = await db.run(
        'DELETE FROM sessions WHERE user_id = $1 AND token_hash <> $2',
        [session.user.id, currentHash],
      )
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.sessionsRevokeOthers,
        targetType: 'user',
        targetId: session.user.id,
        metadata: { revoked },
        ip: clientIp(request),
      })
      return reply.send({ ok: true, revoked })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put('/api/account/appearance', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      const parsed = parseAppearanceUpdate(request.body)
      await db.run('UPDATE users SET theme_mode = $1, accent_color = $2 WHERE id = $3', [
        parsed.themeMode,
        parsed.accentColor,
        session.user.id,
      ])
      return reply.send({ appearance: parsed })
    } catch (err) {
      return sendError(reply, err)
    }
  })
}

const VALID_SURFACE_MODES = new Set(['dark', 'oled', 'light'])
const VALID_ACCENT_PRESETS = new Set(['violet', 'blue', 'teal', 'sage', 'amber', 'rose'])
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i

function parseAppearanceUpdate(body: unknown): {
  themeMode: 'dark' | 'oled' | 'light' | null
  accentColor: string | null
} {
  const record =
    body !== null && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {}
  let themeMode: 'dark' | 'oled' | 'light' | null = null
  if (record.themeMode !== undefined && record.themeMode !== null && record.themeMode !== '') {
    if (typeof record.themeMode !== 'string' || !VALID_SURFACE_MODES.has(record.themeMode)) {
      throw new BadRequestError('themeMode must be dark, oled, light, or null')
    }
    themeMode = record.themeMode as 'dark' | 'oled' | 'light'
  }
  let accentColor: string | null = null
  if (
    record.accentColor !== undefined &&
    record.accentColor !== null &&
    record.accentColor !== ''
  ) {
    if (typeof record.accentColor !== 'string') {
      throw new BadRequestError('accentColor must be a preset name, #rrggbb hex, or null')
    }
    const norm = record.accentColor.trim().toLowerCase()
    if (!VALID_ACCENT_PRESETS.has(norm) && !HEX_COLOR_RE.test(norm)) {
      throw new BadRequestError('accentColor must be a preset name, #rrggbb hex, or null')
    }
    accentColor = norm
  }
  return { themeMode, accentColor }
}

/** The stored hash of the session token on this request, or null. */
function currentSessionHash(request: FastifyRequest): string | null {
  const token = readSessionToken(request)
  return token ? hashSessionToken(token) : null
}

/** Validate secrets without trimming or otherwise changing passwords. */
function parsePasswordChange(body: unknown): {
  currentPassword: string
  newPassword: string
  totpCode: string
} {
  const record = body !== null && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {}
  const currentPassword = record.currentPassword
  const newPassword = record.newPassword
  const totpCode = typeof record.totpCode === 'string' ? record.totpCode : ''
  if (typeof currentPassword !== 'string' || currentPassword.length === 0) {
    throw new BadRequestError('currentPassword is required')
  }
  if (typeof newPassword !== 'string' || newPassword.length === 0) {
    throw new BadRequestError('newPassword is required')
  }
  if (newPassword.length < MIN_PASSWORD_LENGTH || newPassword.length > MAX_PASSWORD_LENGTH) {
    throw new BadRequestError(
      `password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters`,
    )
  }
  return { currentPassword, newPassword, totpCode }
}
