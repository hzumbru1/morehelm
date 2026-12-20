/**
 * Fresh re-authentication for actions a hijacked long-lived session
 * must not be able to perform on its own (#68: downloading or restoring
 * a whole-hub backup).
 *
 * Sessions live 30 days with no idle timeout, so "holds an admin
 * cookie" and "is the admin, here, now" are very different claims.
 * This closes that gap with whatever the account actually has:
 *
 *   - An account with a local password must present it again, plus a
 *     TOTP or recovery code when two-factor is enabled. The code is
 *     consumed with the same replay protection sign-in uses, so one
 *     code authorizes one action.
 *   - A single-sign-on-only account has no hub password — its identity
 *     provider owns authentication, and the hub cannot ask the IdP to
 *     re-challenge from here. For those accounts the session itself
 *     must be young ({@link FRESH_SESSION_MAX_AGE_MS}): an admin who
 *     needs a backup signs in again first, and a cookie stolen days
 *     ago is worthless for this. A cookie stolen *minutes* ago still
 *     works, which is the honest limit of what the hub can check
 *     without an IdP re-authentication flow. An SSO account that also
 *     enrolled a local authenticator must still present a code: the
 *     fresh session replaces the missing password, never the second
 *     factor (the admin-recovery re-authentication in routes/members.ts
 *     holds the same line, though it refuses an SSO admin with no
 *     authenticator outright because a recovery has no session-age
 *     fallback worth trusting).
 *
 * Callers rate-limit before calling this — {@link enforceAdminReauthRateLimit}
 * for everything but the backup routes' own bucket — because password
 * guessing against a known admin session is exactly the attack, and they
 * never log the submitted values.
 */
import type { FastifyReply, FastifyRequest } from 'fastify'
import { SSO_ONLY_PASSWORD_HASH, hashSessionToken, verifyPassword, type UserRow } from './auth.js'
import type { Db } from './db.js'
import { HttpError, UnauthorizedError, readSessionToken } from './tenancy.js'
import { enforceUserRateLimit } from './rate-limit.js'
import { verifyAndConsumeUserTotp } from './totp.js'

/**
 * Rate-limit bucket shared by every admin re-authentication that is not a
 * backup (member recovery, SCIM token minting, email-provider changes).
 * One bucket on purpose: the attack is password guessing against a known
 * admin session, and separate buckets would let a guesser hop endpoints
 * for a fresh budget each time. Counted per user and per IP, exactly like
 * the backup routes.
 */
export const ADMIN_REAUTH_RATE_LIMIT_ROUTE = 'admin.reauth'

/**
 * Count one admin re-authentication attempt. True when the limiter already
 * answered 429 and the caller must stop. Call before checking any
 * credential, so a wrong password costs budget too.
 */
export function enforceAdminReauthRateLimit(
  request: FastifyRequest,
  reply: FastifyReply,
  userId: string,
): boolean {
  return enforceUserRateLimit(request, reply, ADMIN_REAUTH_RATE_LIMIT_ROUTE, userId)
}

/** How young an SSO-only session must be to count as freshly authenticated. */
export const FRESH_SESSION_MAX_AGE_MS = 10 * 60_000

export interface FreshReauthInput {
  password?: unknown
  totpCode?: unknown
}

export function isSsoOnlyPasswordHash(hash: string): boolean {
  return hash === SSO_ONLY_PASSWORD_HASH || hash.startsWith('oidc$')
}

/**
 * Throw unless the caller has freshly proven who they are. 401 for a
 * missing or wrong credential (the session is real; the fresh proof
 * is not), with a message the UI can show verbatim.
 */
export async function requireFreshReauthentication(
  db: Db,
  request: FastifyRequest,
  userId: string,
  input: FreshReauthInput,
  now: number = Date.now(),
): Promise<void> {
  const account = await db.get<Pick<UserRow, 'password_hash'>>(
    'SELECT password_hash FROM users WHERE id = $1',
    [userId],
  )
  if (!account) throw new UnauthorizedError('account not found')

  if (isSsoOnlyPasswordHash(account.password_hash)) {
    const token = readSessionToken(request)
    const session = token
      ? await db.get<{ created_at: string; user_id: string }>(
          'SELECT created_at, user_id FROM sessions WHERE token_hash = $1',
          [hashSessionToken(token)],
        )
      : undefined
    const createdMs = session?.user_id === userId ? Date.parse(session.created_at) : Number.NaN
    if (!Number.isFinite(createdMs) || now - createdMs > FRESH_SESSION_MAX_AGE_MS || createdMs > now) {
      throw new HttpError(
        401,
        'this action needs a fresh sign-in: sign out, sign in again through your identity provider, and retry within 10 minutes',
      )
    }
  } else {
    // Bounded before scrypt sees it: the restore route accepts a 64 MiB
    // body, and no real password needs that.
    const password =
      typeof input.password === 'string' && input.password.length <= 1024 ? input.password : ''
    if (!password) {
      throw new HttpError(401, 'enter your current password to confirm this action')
    }
    if (!verifyPassword(password, account.password_hash)) {
      throw new HttpError(401, 'current password is incorrect')
    }
  }
  // Whatever proved the first factor, an enrolled authenticator is
  // always checked, through the durable per-account budget (#39).
  const totpCode = typeof input.totpCode === 'string' ? input.totpCode : ''
  const totp = await verifyAndConsumeUserTotp(db, userId, totpCode)
  if (totp.required && totp.locked) {
    throw new HttpError(429, 'too many two-factor attempts; try again later')
  }
  if (totp.required && !totp.valid) {
    throw new HttpError(
      401,
      totpCode.trim()
        ? 'that two-factor code is not valid (each code works once — wait for the next one if you just used it)'
        : 'enter a two-factor authentication code to confirm this action',
    )
  }
}
