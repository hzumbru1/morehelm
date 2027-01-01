/**
 * Auth routes: status / register / login / logout / me, plus OIDC single sign-on
 * and email-invite acceptance (`POST /api/auth/invites/accept`, which redeems
 * a single-use invite token into an account + membership — see src/invites.ts).
 * Contract: docs/mvp-spec.md "Auth". Session is the HttpOnly `wb_session` cookie.
 *
 *   GET /api/auth/status       → public registration/first-run setup state
 *   GET /api/auth/csrf         → `{ csrfToken }` + sets the `morehelm_csrf`
 *                                 double-submit cookie (see src/security.ts)
 *
 * OIDC endpoints (logic in src/oidc.ts):
 *   GET /api/auth/oidc/status   → `{ enabled, loginUrl }` for the login page
 *   GET /api/auth/oidc/start    → 302 to the IdP (state + nonce + PKCE)
 *   GET /api/auth/oidc/callback → 302 to `/` with a session cookie, or to
 *                                 `/?sso_error=<code>` on failure
 *
 * Successful registration/login/logout (and failed password logins for known
 * users) are appended to the audit log best-effort; an audit failure never
 * fails the request. Logout also expires any oc_ui_session[_*] browser cookies
 * issued by workspace hand-offs. That removes normal browser access but cannot
 * cryptographically revoke a downstream token already copied by an attacker.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { SessionUser } from '@morehelm/shared'
import type { Db } from '../db.js'
import { nowIso } from '../db.js'
import {
  DuplicateEmailError,
  createSession,
  createSessionIfPasswordCurrent,
  destroySession,
  findUserByEmail,
  getSessionUser,
  hashSessionToken,
  primaryOrgIdForUser,
  primarySessionUser,
  registerUser,
  verifyLoginCredentials,
} from '../auth.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import {
  OIDC_TOTP_CHALLENGE_MAX_ATTEMPTS,
  getUserTotpRow,
  verifyAndConsumeUserTotp,
} from '../totp.js'
import { registerDesktopSigninRoutes } from './desktop-signin.js'
import { createSessionIfNoPendingRecovery, hasPendingRecovery } from '../account-recovery.js'
import { registerRecoveryRoutes } from './recovery.js'
import { enforceAdminReauthRateLimit, requireFreshReauthentication } from '../fresh-reauth.js'
import { InvalidInviteError, acceptOrgInvite } from '../invites.js'
import {
  OIDC_BROWSER_COOKIE,
  OIDC_CALLBACK_PATH,
  OIDC_STATE_TTL_MS,
  OidcError,
  completeOidcLogin,
  type OidcConfig,
  loadOidcConfig,
  oidcStatus,
  startOidcLogin,
} from '../oidc.js'
import { ensureFirstInstanceAdmin } from '../settings.js'
import { connectHubOpenTerminalDevice } from './devices.js'
import { getRuntimePublicUrlOverride } from '../public-url.js'
import { ensureCsrfToken } from '../security.js'
import {
  AUTH_RATE_LIMIT_ROUTES,
  enforceRateLimit,
} from '../rate-limit.js'
import {
  attachSessionCookie,
  clearSessionCookie,
  ConflictError,
  ForbiddenError,
  HttpError,
  UnauthorizedError,
  isRequestToHttpsOrigin,
  isSessionCookieSecure,
  readSessionToken,
  requireSession,
  sendError,
} from '../tenancy.js'

/** Explicitly allow open registration after the first account exists. */
export const ALLOW_REGISTRATION_ENV = 'ALLOW_REGISTRATION'
/** Optional shared secret that authorizes the zero-user bootstrap registration. */
export const SETUP_TOKEN_ENV = 'MOREHELM_SETUP_TOKEN'
export const MIN_PASSWORD_LENGTH = 12
export const MAX_PASSWORD_LENGTH = 256

export function registerAuthRoutes(app: FastifyInstance, db: Db): void {
  registerDesktopSigninRoutes(app, db)
  app.get('/api/auth/status', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply.send(await registrationStatus(db))
  })

  /**
   * `GET /api/auth/csrf` — issue the double-submit CSRF token (see
   * src/security.ts). Public and unauthenticated by design: the SPA fetches
   * it before its first state-changing request, including login, and the
   * token is useless without the matching cookie the response sets. Not
   * rate-limited: the token is 256-bit random and validated against the
   * caller's own cookie, so there is nothing to brute-force.
   */
  app.get('/api/auth/csrf', async (request: FastifyRequest, reply: FastifyReply) => {
    return reply.send({ csrfToken: ensureCsrfToken(request, reply) })
  })

  app.post('/api/auth/register', async (request, reply) => {
    if (enforceRateLimit(request, reply, AUTH_RATE_LIMIT_ROUTES.register)) return reply
    try {
      const status = await registrationStatus(db)
      if (!status.registrationEnabled) {
        throw new ForbiddenError('registration is disabled after initial setup')
      }
      const body = asRecord(request.body)
      // Check the bootstrap secret before validating the account fields so an
      // untrusted caller cannot probe registration validation without it.
      if (status.setupRequired && !validSetupToken(body.setupToken)) {
        throw new ForbiddenError('a valid setup token is required')
      }
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
      const password = typeof body.password === 'string' ? body.password : ''
      const name = typeof body.name === 'string' ? body.name.trim() : ''

      if (!email || !email.includes('@')) throw new HttpError(400, 'a valid email is required')
      if (!password) throw new HttpError(400, 'password is required')
      if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
        throw new HttpError(
          400,
          `password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters`,
        )
      }
      if (!name) throw new HttpError(400, 'name is required')

      let session: SessionUser
      try {
        session = await registerUser(db, { email, password, name })
      } catch (err) {
        if (err instanceof DuplicateEmailError) throw new ConflictError('email already registered')
        throw err
      }
      // The first registered account claims the deployment-wide instance-admin
      // seat (Settings → Instance); it is a no-op once one exists.
      await ensureFirstInstanceAdmin(db, session.user.id)
      // Recompute after claiming the seat so the register response already
      // carries instanceAdmin: true (the UI should not need a reload).
      session = (await primarySessionUser(db, session.user.id)) ?? session
      // If the hub installer configured this machine's own Open Terminal
      // connection, automatically register it for the first instance admin.
      if (session.instanceAdmin) {
        await connectHubOpenTerminalDevice(
          db,
          session.org.id,
          session.user.id,
          clientIp(request),
        ).catch(() => null)
      }
      const token = await createSession(db, session.user.id)
      attachSessionCookie(reply, token, request)
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.register,
        targetType: 'user',
        targetId: session.user.id,
        metadata: { email: session.user.email, name: session.user.name },
        ip: clientIp(request),
      })
      return reply.send(session)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/auth/login', async (request, reply) => {
    if (enforceRateLimit(request, reply, AUTH_RATE_LIMIT_ROUTES.login)) return reply
    try {
      const body = asRecord(request.body)
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
      const password = typeof body.password === 'string' ? body.password : ''
      if (!email || !password) throw new HttpError(400, 'email and password are required')

      const verified = await verifyLoginCredentials(db, { email, password })
      if (!verified) {
        await auditFailedLogin(db, request, email)
        throw new UnauthorizedError('invalid email or password')
      }
      const session = verified.user
      // Check requireSsoLogin across ALL orgs the user belongs to (NEW-15),
      // preventing cross-org password login bypass via /api/search or /api/activity.
      const ssoRequiredOrg = await db.get<{ org_id: string }>(
        `SELECT g.org_id
           FROM memberships m
           JOIN org_governance_policies g ON g.org_id = m.org_id
          WHERE m.user_id = $1 AND g.require_sso_login = 1
          LIMIT 1`,
        [session.user.id],
      )
      if (ssoRequiredOrg) {
        throw new ForbiddenError('this workspace requires single sign-on (SSO); password login is disabled')
      }

      // A pending admin recovery holds the account (#35) until the member
      // completes it — checked only after the password verified, so this
      // never confirms an account's state to a guesser.
      if (await hasPendingRecovery(db, session.user.id)) {
        return reply.code(403).send({
          error:
            'account recovery is pending; finish it from the recovery link, or ask an administrator for a new one',
          recoveryPending: true,
        })
      }

      const totpCode = typeof body.totpCode === 'string' ? body.totpCode : ''
      // Captured before the code is checked, so minting can refuse if the
      // authenticator changed underneath this sign-in (see TotpEpoch).
      const totpRow = await getUserTotpRow(db, session.user.id)
      const totpEpoch = totpRow && totpRow.enabled !== 0 ? totpRow.secret_ciphertext : null
      const totpCheck = await verifyAndConsumeUserTotp(db, session.user.id, totpCode)
      if (totpCheck.required && totpCheck.locked) {
        await auditFailedLogin(db, request, email)
        return reply
          .code(429)
          .header('retry-after', String(totpCheck.retryAfterSeconds ?? 60))
          .send({ error: 'too many two-factor attempts; try again later', totpRequired: true })
      }
      if (totpCheck.required && !totpCheck.valid) {
        if (totpCode.trim()) {
          await auditFailedLogin(db, request, email)
        }
        return reply.code(401).send({
          error: totpCode.trim()
            ? 'invalid two-factor authentication code'
            : 'two-factor authentication code required',
          totpRequired: true,
        })
      }

      // Issue the session only if the verified password is still the
      // account's password: a reset or self-service change that
      // committed while this login was verifying must not be undone
      // by a session minted from the pre-change verification (the
      // guarded issuance re-checks the hash under the user row lock).
      // A refusal here is indistinguishable from a bad password.
      const token = await createSessionIfPasswordCurrent(db, session.user.id, verified.passwordHash, totpEpoch)
      if (!token) {
        await auditFailedLogin(db, request, email)
        throw new UnauthorizedError('invalid email or password')
      }
      attachSessionCookie(reply, token, request)
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.login,
        targetType: 'user',
        targetId: session.user.id,
        metadata: {
          email: session.user.email,
          method: 'password',
          ...(totpCheck.required ? { totp: true, usedRecoveryCode: Boolean(totpCheck.usedRecoveryCode) } : {}),
        },
        ip: clientIp(request),
      })
      return reply.send(session)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/auth/invites/accept', async (request, reply) => {
    // An invite accept is a registration: same rate limit, same password
    // policy. Invites bypass the closed-registration gate — the admin already
    // vetted the address — but a taken email is still a `409`, and an unknown,
    // expired or already-used token is a `400` that does not say which.
    if (enforceRateLimit(request, reply, AUTH_RATE_LIMIT_ROUTES.register)) return reply
    try {
      const body = asRecord(request.body)
      const token = typeof body.token === 'string' ? body.token : ''
      const password = typeof body.password === 'string' ? body.password : ''
      if (!token) throw new HttpError(400, 'invite token is required')
      if (!password) throw new HttpError(400, 'password is required')
      if (password.length < MIN_PASSWORD_LENGTH || password.length > MAX_PASSWORD_LENGTH) {
        throw new HttpError(
          400,
          `password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters`,
        )
      }

      let accepted: Awaited<ReturnType<typeof acceptOrgInvite>>
      try {
        accepted = await acceptOrgInvite(db, token, password)
      } catch (err) {
        if (err instanceof InvalidInviteError) throw new HttpError(400, err.message)
        if (err instanceof DuplicateEmailError) throw new ConflictError('email already registered')
        throw err
      }

      attachSessionCookie(reply, accepted.sessionToken, request)
      await writeAudit(db, {
        orgId: accepted.session.org.id,
        actorUserId: accepted.session.user.id,
        action: AUDIT_ACTIONS.memberInviteAccept,
        targetType: 'user',
        targetId: accepted.session.user.id,
        metadata: { email: accepted.session.user.email, role: accepted.session.role },
        ip: clientIp(request),
      })
      return reply.send(accepted.session)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/auth/logout', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const token = readSessionToken(request)
      // Resolve the session before deleting it so the audit row can name the
      // actor and org; a missing/expired session is a no-op logout.
      const session = token ? await getSessionUser(db, token) : null
      if (token) await destroySession(db, token)
      if (session) {
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.logout,
          targetType: 'user',
          targetId: session.user.id,
          metadata: { email: session.user.email },
          ip: clientIp(request),
        })
      }
      clearSessionCookie(reply, request)
      clearOpenChamberCookies(request, reply)
      return reply.send({ ok: true })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/auth/me', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      return reply.send(session)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  registerRecoveryRoutes(app, db)
  registerOidcRoutes(app, db)
}

/* ------------------------------------------------------------------------- */
/* OIDC SSO                                                                  */
/* ------------------------------------------------------------------------- */

/** Register the three OIDC endpoints on the auth surface. */
export function registerOidcRoutes(app: FastifyInstance, db: Db): void {
  app.get('/api/auth/oidc/status', async (_request: FastifyRequest, reply: FastifyReply) => {
    return reply.send(oidcStatus(await loadOidcConfig(db)))
  })

  app.get('/api/auth/oidc/start', async (request: FastifyRequest, reply: FastifyReply) => {
    if (enforceRateLimit(request, reply, AUTH_RATE_LIMIT_ROUTES.oidcStart)) return reply
    const config = await loadOidcConfig(db)
    if (!config) return ssoFailure(reply, 'sso_not_configured')
    try {
      const { url, browserBinding } = await startOidcLogin(db, config)
      attachOidcBrowserCookie(reply, request, config, browserBinding)
      return reply.redirect(url.toString())
    } catch (err) {
      request.log.warn({ err }, 'OIDC start failed')
      return ssoFailure(reply, 'sso_failed')
    }
  })

  /**
   * Whether this account can already sign in through the configured
   * provider (#36). The subject never leaves the server; Account
   * settings only needs to know whether to offer the link flow.
   */
  app.get('/api/account/sso-link', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const config = await loadOidcConfig(db)
      if (!config) return reply.send({ configured: false, linked: false, issuer: null })
      const identity = await db.get(
        'SELECT 1 AS x FROM oidc_identities WHERE issuer = $1 AND user_id = $2 LIMIT 1',
        [config.issuer, session.user.id],
      )
      return reply.send({
        configured: true,
        linked: identity !== undefined,
        issuer: config.issuer,
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /**
   * Start linking the provider account to this signed-in account
   * (#36). A POST, so the CSRF guard applies, and fresh
   * re-authentication on top of the session: linking adds a sign-in
   * credential, which is exactly what a hijacked 30-day cookie would
   * love to do quietly. The reply carries the provider URL for the
   * browser to visit; the state row remembers who is linking and
   * which session proved it, and the callback insists on that same
   * session still being alive.
   */
  app.post('/api/auth/oidc/link/start', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const config = await loadOidcConfig(db)
      if (!config) {
        throw new HttpError(400, 'single sign-on is not configured on this hub')
      }
      const existing = await db.get(
        'SELECT 1 AS x FROM oidc_identities WHERE issuer = $1 AND user_id = $2 LIMIT 1',
        [config.issuer, session.user.id],
      )
      if (existing) {
        throw new ConflictError('this account is already linked to that identity provider')
      }
      if (await hasPendingRecovery(db, session.user.id)) {
        throw new ForbiddenError(
          'account recovery is pending; finish it from the recovery link before linking single sign-on',
        )
      }
      if (enforceAdminReauthRateLimit(request, reply, session.user.id)) return reply
      const body = asRecord(request.body)
      await requireFreshReauthentication(db, request, session.user.id, {
        password: body.password,
        totpCode: body.totpCode,
      })
      const sessionToken = readSessionToken(request)
      if (!sessionToken) throw new UnauthorizedError()
      const { url, browserBinding } = await startOidcLogin(db, config, Date.now(), {
        userId: session.user.id,
        sessionTokenHash: hashSessionToken(sessionToken),
      })
      attachOidcBrowserCookie(reply, request, config, browserBinding)
      return reply.send({ url: url.toString() })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get(OIDC_CALLBACK_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    const config = await loadOidcConfig(db)
    if (!config) {
      clearOidcBrowserCookie(reply, request, null)
      return ssoFailure(reply, 'sso_not_configured')
    }
    // Whether this state is a link flow, learned before the callback
    // consumes the row. A link failure has to land somewhere the
    // signed-in app will show it; `?sso_error=` is the login page's,
    // and somebody who is already signed in never sees that page.
    const stateParam = new URL(request.raw.url ?? '', 'http://localhost').searchParams.get('state')
    const linkState = stateParam
      ? await db.get<{ link_user_id: string | null }>(
          'SELECT link_user_id FROM oidc_states WHERE state = $1',
          [stateParam],
        )
      : undefined
    const isLinkFlow = Boolean(linkState?.link_user_id)
    try {
      const browserBinding = readOidcBrowserCookie(request)
      const sessionToken = readSessionToken(request)
      const { session, claims, provisioned, linked } = await completeOidcLogin(
        db,
        config,
        request.raw.url ?? '',
        browserBinding,
        { sessionTokenHash: sessionToken ? hashSessionToken(sessionToken) : null },
      )
      // A link callback (#36) added a way in; it didn't sign anyone in.
      // The browser keeps the session that freshly re-authenticated to
      // start the flow, and no new one is minted — that would quietly
      // turn a password session into an SSO session without the
      // authenticator challenge a real SSO sign-in runs.
      if (linked) {
        clearOidcBrowserCookie(reply, request, config)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.oidcLink,
          targetType: 'user',
          targetId: session.user.id,
          metadata: {
            email: session.user.email,
            issuer: typeof claims.iss === 'string' ? claims.iss : config.issuer,
            subject: typeof claims.sub === 'string' ? claims.sub : null,
          },
          ip: clientIp(request),
        })
        return reply.redirect('/?sso_linked=1')
      }
      // A fresh deployment whose very first account arrives through SSO still
      // gets an instance admin (no-op once the seat is taken).
      if (provisioned) await ensureFirstInstanceAdmin(db, session.user.id)
      const oidcMetadata = {
        email: session.user.email,
        issuer: typeof claims.iss === 'string' ? claims.iss : config.issuer,
        subject: typeof claims.sub === 'string' ? claims.sub : null,
        provisioned,
      }
      clearOidcBrowserCookie(reply, request, config)

      // A pending admin recovery holds SSO too (#35): the identity provider
      // proved who they are, but the account stays closed until recovery —
      // including forced TOTP re-enrollment — is finished.
      if (await hasPendingRecovery(db, session.user.id)) {
        return ssoFailure(reply, 'sso_recovery_pending')
      }

      // Enforce TOTP 2FA on OIDC login when the user has 2FA enabled (#2).
      const totpRow = await getUserTotpRow(db, session.user.id)
      if (totpRow && totpRow.enabled !== 0) {
        const challengeToken = await createOidcTotpChallenge(db, {
          userId: session.user.id,
          orgId: session.org.id,
          metadata: oidcMetadata,
        })
        attachOidcTotpCookie(reply, request, config, challengeToken)
        return reply.redirect('/?totp_challenge=1')
      }

      // Null epoch: this path only runs with no authenticator enabled, so an
      // enrollment landing during the callback must send them through the
      // challenge instead of straight in.
      const token = await createSessionIfNoPendingRecovery(db, session.user.id, { totpEpoch: null, authMethod: 'oidc' })
      if (!token) return ssoFailure(reply, 'sso_recovery_pending')
      attachSessionCookie(reply, token, request)
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.oidcLogin,
        targetType: 'user',
        targetId: session.user.id,
        metadata: oidcMetadata,
        ip: clientIp(request),
      })
      return reply.redirect('/')
    } catch (err) {
      // A user-facing browser flow: send the outcome back to the SPA login page
      // instead of a bare JSON error page.
      const code = err instanceof OidcError ? err.code : 'sso_failed'
      clearOidcBrowserCookie(reply, request, config)
      request.log.warn({ err }, 'OIDC callback failed')
      if (isLinkFlow) return reply.redirect(`/?sso_link_error=${encodeURIComponent(code)}`)
      return ssoFailure(reply, code)
    }
  })

  app.post(OIDC_TOTP_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    if (enforceRateLimit(request, reply, AUTH_RATE_LIMIT_ROUTES.oidcTotp)) return reply
    try {
      const rawToken = readNamedCookie(request, OIDC_TOTP_COOKIE)
      if (!rawToken) {
        throw new UnauthorizedError('two-factor challenge is missing or expired')
      }
      const tokenHash = hashChallengeToken(rawToken)
      const challenge = await db.get<OidcTotpChallengeRow>(
        `SELECT token_hash, user_id, org_id, metadata_json, expires_at
           FROM oidc_totp_challenges
          WHERE token_hash = $1`,
        [tokenHash],
      )
      if (!challenge || Date.parse(challenge.expires_at) <= Date.now()) {
        if (challenge) {
          await db.run('DELETE FROM oidc_totp_challenges WHERE token_hash = $1', [tokenHash])
        }
        clearOidcTotpCookie(reply, request)
        throw new UnauthorizedError('two-factor challenge is missing or expired')
      }

      const body = asRecord(request.body)
      const totpCode =
        typeof body.totpCode === 'string'
          ? body.totpCode
          : typeof body.code === 'string'
            ? body.code
            : ''

      const killChallenge = async () => {
        await db.run('DELETE FROM oidc_totp_challenges WHERE token_hash = $1', [tokenHash])
        clearOidcTotpCookie(reply, request)
      }

      // Fail closed (#37): this challenge exists only because TOTP was
      // enabled at the callback. If the factor has since been reset or
      // disabled — the routes delete challenges in the same transaction,
      // but a challenge can also predate that code or a restore — an empty
      // or any code must never read as "not required, come in".
      const totpRow = await getUserTotpRow(db, challenge.user_id)
      if (!totpRow || totpRow.enabled === 0) {
        await killChallenge()
        throw new UnauthorizedError('two-factor challenge is no longer valid')
      }
      if (await hasPendingRecovery(db, challenge.user_id)) {
        await killChallenge()
        throw new ForbiddenError(
          'account recovery is pending; finish it from the recovery link, or ask an administrator for a new one',
        )
      }
      if (!totpCode.trim()) {
        return reply.code(401).send({
          error: 'two-factor authentication code required',
          totpRequired: true,
        })
      }

      // Per-challenge budget (#39), reserved atomically before the code is
      // checked so parallel guesses can't slip past it. The durable
      // per-account budget inside verifyAndConsumeUserTotp applies on top.
      const reserved = await db.get<{ attempts: number }>(
        'UPDATE oidc_totp_challenges SET attempts = attempts + 1 WHERE token_hash = $1 RETURNING attempts',
        [tokenHash],
      )
      if (!reserved) {
        clearOidcTotpCookie(reply, request)
        throw new UnauthorizedError('two-factor challenge is missing or expired')
      }
      if (Number(reserved.attempts) > OIDC_TOTP_CHALLENGE_MAX_ATTEMPTS) {
        await killChallenge()
        throw new UnauthorizedError('two-factor challenge is no longer valid; sign in again')
      }

      const totpCheck = await verifyAndConsumeUserTotp(db, challenge.user_id, totpCode)
      if (!totpCheck.required) {
        await killChallenge()
        throw new UnauthorizedError('two-factor challenge is no longer valid')
      }
      if (totpCheck.locked) {
        // The account budget outlives this five-minute challenge anyway.
        await killChallenge()
        return reply
          .code(429)
          .header('retry-after', String(totpCheck.retryAfterSeconds ?? 60))
          .send({ error: 'too many two-factor attempts; try again later', totpRequired: true })
      }
      if (!totpCheck.valid) {
        const user = await db.get<{ email: string }>('SELECT email FROM users WHERE id = $1', [
          challenge.user_id,
        ])
        if (user) await auditFailedLogin(db, request, user.email)
        if (Number(reserved.attempts) >= OIDC_TOTP_CHALLENGE_MAX_ATTEMPTS) {
          await killChallenge()
          return reply.code(401).send({
            error: 'too many invalid codes; sign in again',
            totpRequired: true,
          })
        }
        return reply.code(401).send({
          error: 'invalid two-factor authentication code',
          totpRequired: true,
        })
      }

      // Atomically consume the single-use challenge before minting a session.
      const consumed = await db.get<{ user_id: string }>(
        'DELETE FROM oidc_totp_challenges WHERE token_hash = $1 RETURNING user_id',
        [tokenHash],
      )
      if (!consumed) {
        clearOidcTotpCookie(reply, request)
        throw new UnauthorizedError('two-factor challenge is missing or expired')
      }

      const session = await primarySessionUser(db, challenge.user_id)
      if (!session) {
        clearOidcTotpCookie(reply, request)
        throw new UnauthorizedError('account has no organization membership')
      }
      // Under the user lock, so a reset that committed while the code was
      // being checked still wins over this sign-in.
      const sessionToken = await createSessionIfNoPendingRecovery(db, session.user.id, {
        totpEpoch: totpRow.secret_ciphertext,
        authMethod: 'oidc',
      })
      if (!sessionToken) {
        clearOidcTotpCookie(reply, request)
        throw new UnauthorizedError('two-factor challenge is no longer valid')
      }
      attachSessionCookie(reply, sessionToken, request)
      clearOidcTotpCookie(reply, request)

      const parsedMeta = parseChallengeMetadata(challenge.metadata_json)
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.oidcLogin,
        targetType: 'user',
        targetId: session.user.id,
        metadata: {
          ...parsedMeta,
          email: session.user.email,
          totp: true,
          usedRecoveryCode: Boolean(totpCheck.usedRecoveryCode),
        },
        ip: clientIp(request),
      })
      return reply.send(session)
    } catch (err) {
      return sendError(reply, err)
    }
  })
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

/** Expire downstream workspace cookies without pretending to revoke the tokens. */
function clearOpenChamberCookies(request: FastifyRequest, reply: FastifyReply): void {
  const names = new Set<string>()
  for (const part of (request.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    const name = part.slice(0, eq).trim()
    if (name === 'oc_ui_session' || name.startsWith('oc_ui_session_')) names.add(name)
  }

  const secure = isSessionCookieSecure(process.env, request)
  const cookieReply = reply as CookieCapableReply
  for (const name of names) {
    const options = {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure,
      maxAge: 0,
      expires: new Date(0),
    }
    if (typeof cookieReply.setCookie === 'function') {
      cookieReply.setCookie(name, '', options)
      continue
    }
    const parts = [
      `${name}=`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      'Max-Age=0',
      `Expires=${new Date(0).toUTCString()}`,
    ]
    if (secure) parts.push('Secure')
    appendSetCookie(reply, parts.join('; '))
  }
}

/**
 * Public registration state. The existence check exposes no new user details:
 * first-run openness was already implicit in the registration endpoint.
 */
async function registrationStatus(
  db: Db,
): Promise<{ registrationEnabled: boolean; setupRequired: boolean }> {
  const existing = await db.get('SELECT 1 AS x FROM users LIMIT 1')
  const firstRun = !existing
  return {
    registrationEnabled: firstRun || registrationFlagEnabled(),
    // A setup token protects bootstrap only. Once a user exists it is neither
    // required for login nor for explicitly enabled open registration.
    setupRequired: firstRun && setupToken() !== null,
  }
}

function registrationFlagEnabled(): boolean {
  const flag = (process.env[ALLOW_REGISTRATION_ENV] ?? '').trim().toLowerCase()
  return flag === 'true' || flag === '1'
}

function setupToken(): string | null {
  const token = process.env[SETUP_TOKEN_ENV]
  return typeof token === 'string' && token.length > 0 ? token : null
}

/** Compare fixed-size digests so token length and content are not compared early. */
function validSetupToken(supplied: unknown): boolean {
  const expected = setupToken()
  if (expected === null || typeof supplied !== 'string') return false
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest()
  const suppliedDigest = createHash('sha256').update(supplied, 'utf8').digest()
  return timingSafeEqual(suppliedDigest, expectedDigest)
}

const OIDC_COOKIE_PATH = '/api/auth/oidc'
const OIDC_COOKIE_MAX_AGE_SECONDS = Math.floor(OIDC_STATE_TTL_MS / 1000)

export const OIDC_TOTP_COOKIE = 'wb_totp_pending'
export const OIDC_TOTP_PATH = '/api/auth/oidc/totp'
const OIDC_TOTP_TTL_MS = 5 * 60 * 1000
const OIDC_TOTP_COOKIE_MAX_AGE_SECONDS = Math.floor(OIDC_TOTP_TTL_MS / 1000)

interface OidcTotpChallengeRow {
  token_hash: string
  user_id: string
  org_id: string
  metadata_json: string | null
  expires_at: string
}

function hashChallengeToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

async function createOidcTotpChallenge(
  db: Db,
  input: { userId: string; orgId: string; metadata: Record<string, unknown> },
): Promise<string> {
  const rawToken = randomBytes(32).toString('base64url')
  const createdAt = nowIso()
  const expiresAt = new Date(Date.now() + OIDC_TOTP_TTL_MS).toISOString()
  await db.run('DELETE FROM oidc_totp_challenges WHERE expires_at < $1', [createdAt])
  await db.run(
    `INSERT INTO oidc_totp_challenges (token_hash, user_id, org_id, metadata_json, expires_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      hashChallengeToken(rawToken),
      input.userId,
      input.orgId,
      JSON.stringify(input.metadata),
      expiresAt,
      createdAt,
    ],
  )
  return rawToken
}

function parseChallengeMetadata(raw: string | null): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    return asRecord(parsed)
  } catch {
    return {}
  }
}

function attachOidcTotpCookie(
  reply: FastifyReply,
  request: FastifyRequest,
  config: OidcConfig | null,
  token: string,
): void {
  const options = {
    path: OIDC_TOTP_PATH,
    httpOnly: true,
    sameSite: 'lax',
    secure: isOidcCookieSecure(request, config),
    maxAge: OIDC_TOTP_COOKIE_MAX_AGE_SECONDS,
  }
  const cookieReply = reply as CookieCapableReply
  if (typeof cookieReply.setCookie === 'function') {
    cookieReply.setCookie(OIDC_TOTP_COOKIE, token, options)
    return
  }
  appendSetCookie(reply, serializeCookie(OIDC_TOTP_COOKIE, token, OIDC_TOTP_PATH, options))
}

function clearOidcTotpCookie(
  reply: FastifyReply,
  request: FastifyRequest,
  config: OidcConfig | null = null,
): void {
  const options = {
    path: OIDC_TOTP_PATH,
    httpOnly: true,
    sameSite: 'lax',
    secure: isOidcCookieSecure(request, config),
    maxAge: 0,
    expires: new Date(0),
  }
  const cookieReply = reply as CookieCapableReply
  if (typeof cookieReply.setCookie === 'function') {
    cookieReply.setCookie(OIDC_TOTP_COOKIE, '', options)
    return
  }
  appendSetCookie(reply, serializeCookie(OIDC_TOTP_COOKIE, '', OIDC_TOTP_PATH, options))
}

function readNamedCookie(request: FastifyRequest, name: string): string | null {
  const cookies = (request as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies
  const fromPlugin = cookies?.[name]
  if (typeof fromPlugin === 'string') return fromPlugin || null

  const header = request.headers.cookie
  if (!header) return null
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1 || part.slice(0, eq).trim() !== name) continue
    const value = part.slice(eq + 1).trim()
    if (!value) return null
    try {
      return decodeURIComponent(value)
    } catch {
      return null
    }
  }
  return null
}

function serializeCookie(
  name: string,
  value: string,
  path: string,
  options: { maxAge: number; secure: boolean; expires?: Date },
): string {
  const parts = [
    `${name}=${value}`,
    `Path=${path}`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${options.maxAge}`,
  ]
  if (options.expires) parts.push(`Expires=${options.expires.toUTCString()}`)
  if (options.secure) parts.push('Secure')
  return parts.join('; ')
}

type CookieCapableReply = FastifyReply & {
  setCookie?: (name: string, value: string, options: Record<string, unknown>) => unknown
}

/** Set the short-lived browser binding; only a hash of state is exposed. */
function attachOidcBrowserCookie(
  reply: FastifyReply,
  request: FastifyRequest,
  config: OidcConfig,
  binding: string,
): void {
  const options = {
    path: OIDC_COOKIE_PATH,
    httpOnly: true,
    sameSite: 'lax',
    secure: isOidcCookieSecure(request, config),
    maxAge: OIDC_COOKIE_MAX_AGE_SECONDS,
  }
  const cookieReply = reply as CookieCapableReply
  if (typeof cookieReply.setCookie === 'function') {
    cookieReply.setCookie(OIDC_BROWSER_COOKIE, binding, options)
    return
  }
  appendSetCookie(reply, serializeOidcCookie(binding, options))
}

/** Consume the browser binding on every callback, including rejected logins. */
function clearOidcBrowserCookie(
  reply: FastifyReply,
  request: FastifyRequest,
  config: OidcConfig | null,
): void {
  const options = {
    path: OIDC_COOKIE_PATH,
    httpOnly: true,
    sameSite: 'lax',
    secure: isOidcCookieSecure(request, config),
    maxAge: 0,
    expires: new Date(0),
  }
  const cookieReply = reply as CookieCapableReply
  if (typeof cookieReply.setCookie === 'function') {
    cookieReply.setCookie(OIDC_BROWSER_COOKIE, '', options)
    return
  }
  appendSetCookie(reply, serializeOidcCookie('', options))
}

/** HTTPS request, public URL, or registered callback => Secure cookie. */
function isOidcCookieSecure(request: FastifyRequest, config: OidcConfig | null): boolean {
  if (request.protocol === 'https' || isSessionCookieSecure(process.env, request)) return true
  if (!config) return false
  try {
    const redirect = new URL(config.redirectUri)
    if (redirect.protocol !== 'https:') return false
    if (getRuntimePublicUrlOverride() !== null) {
      return isRequestToHttpsOrigin(request, redirect.origin)
    }
    return true
  } catch {
    return false
  }
}

function readOidcBrowserCookie(request: FastifyRequest): string | null {
  const cookies = (request as FastifyRequest & { cookies?: Record<string, string | undefined> }).cookies
  const fromPlugin = cookies?.[OIDC_BROWSER_COOKIE]
  if (typeof fromPlugin === 'string') return fromPlugin || null

  const header = request.headers.cookie
  if (!header) return null
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq === -1 || part.slice(0, eq).trim() !== OIDC_BROWSER_COOKIE) continue
    const value = part.slice(eq + 1).trim()
    if (!value) return null
    try {
      return decodeURIComponent(value)
    } catch {
      return null
    }
  }
  return null
}

function serializeOidcCookie(
  value: string,
  options: { maxAge: number; secure: boolean; expires?: Date },
): string {
  const parts = [
    `${OIDC_BROWSER_COOKIE}=${value}`,
    `Path=${OIDC_COOKIE_PATH}`,
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${options.maxAge}`,
  ]
  if (options.expires) parts.push(`Expires=${options.expires.toUTCString()}`)
  if (options.secure) parts.push('Secure')
  return parts.join('; ')
}

function appendSetCookie(reply: FastifyReply, value: string): void {
  const current = reply.getHeader('set-cookie')
  const values =
    current === undefined ? [] : Array.isArray(current) ? current.map(String) : [String(current)]
  reply.header('set-cookie', [...values, value])
}

/** Redirect a browser back to the SPA login page with a machine-readable code. */
function ssoFailure(reply: FastifyReply, code: string): FastifyReply {
  const target = `/?sso_error=${encodeURIComponent(code)}`
  return reply.redirect(target)
}

/**
 * Best-effort audit of a failed password login. Failed logins for unknown
 * emails cannot be org-scoped and are skipped; known users get a row scoped to
 * their primary org with no secrets in metadata.
 */
async function auditFailedLogin(db: Db, request: FastifyRequest, email: string): Promise<void> {
  // Unknown emails cannot be org-scoped, so they are not logged here.
  const user = await findUserByEmail(db, email)
  if (!user) return
  const orgId = await primaryOrgIdForUser(db, user.id)
  if (!orgId) return
  await writeAudit(db, {
    orgId,
    actorUserId: user.id,
    action: AUDIT_ACTIONS.loginFailed,
    targetType: 'user',
    targetId: user.id,
    metadata: { email },
    ip: clientIp(request),
  })
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
