/**
 * OpenID Connect (OIDC) single sign-on.
 *
 * Flow (all endpoints live in routes/auth.ts so they share the auth surface):
 *   GET /api/auth/oidc/status   → is SSO configured, and where to start
 *   GET /api/auth/oidc/start    → 302 to the IdP with state/nonce/PKCE
 *   GET /api/auth/oidc/callback → validate, exchange the code, verify the ID
 *                                 token (discovery + JWKS via openid-client),
 *                                 find/provision the user, create the session
 *
 * Transient request secrets (nonce, PKCE verifier, redirect_uri) live in the
 * `oidc_states` database table. A short-lived HttpOnly SameSite=Lax cookie holds
 * only SHA-256(state), binding the callback to the browser that started login;
 * the raw state still travels through the normal OIDC authorization redirect.
 * Several users can be mid-login at once. A state row is single-use: after the
 * cookie binding passes, the callback deletes it with `DELETE … RETURNING`; it
 * expires after {@link OIDC_STATE_TTL_MS}. The browser cookie is cleared on every
 * callback outcome.
 *
 * Durable identity and existing-account policy:
 * - `oidc_identities` binds the exact verified issuer+subject to a user. That
 *   mapping, never email, selects the account on every subsequent login.
 * - a legacy account marked `oidc$sso-only` with no existing bindings can be
 *   migrated once, only when the current trusted IdP explicitly verifies email;
 * - a password account is never selected by email alone. A deployment that
 *   deliberately trusts its IdP for that link can opt in with
 *   OIDC_ALLOW_EMAIL_LINK=true, which still requires email_verified=true.
 * - the ordinary way a password account gets an identity is the
 *   authenticated link flow (#36): the member freshly re-authenticates
 *   in Account settings, the state row records who is linking and which
 *   session proved it, and the callback binds the verified subject to
 *   that account instead of signing anyone in. Email doesn't enter into
 *   it, because the session already proved whose account this is and the
 *   provider just proved who they are there.
 * Binding and account provisioning are transactional, so concurrent first
 * logins cannot create duplicate users or attach one subject to two accounts.
 *
 * Discovery metadata is cached per issuer/client for {@link OIDC_CONFIG_TTL_MS}
 * so start+callback do not refetch the well-known document (JWKS is cached by
 * openid-client itself).
 *
 * Configuration is resolved by {@link loadOidcConfig}, which merges the
 * DB-backed instance settings (Settings → Instance, see settings.ts) *over* the
 * environment: a field saved through `PUT /api/admin/settings` wins, everything
 * else falls back to the env vars below (so an env-only deployment behaves
 * exactly as before until an instance admin saves something):
 *   OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET, OIDC_REDIRECT_URI,
 *   OIDC_SCOPES, OIDC_DEFAULT_ORG_SLUG, OIDC_AUTO_PROVISION, OIDC_ROLE, and
 *   PUBLIC_URL/PORT for the default redirect URI. OIDC_ALLOW_EMAIL_LINK is an
 *   environment-only deployment decision (not a mutable UI setting).
 *
 * Per-org provisioning defaults live in `org_oidc_settings` (see org-oidc.ts):
 * when a first-time login is provisioned into the configured default org, the
 * org's recorded issuer guards the join and its default role / group→role
 * mapping (from the ID token's `groups` claim) decide the granted role.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { Configuration } from 'openid-client'
import {
  AuthorizationResponseError,
  ClientSecretPost,
  None,
  allowInsecureRequests,
  authorizationCodeGrant,
  buildAuthorizationUrl,
  calculatePKCECodeChallenge,
  discovery,
  randomNonce,
  randomPKCECodeVerifier,
  randomState,
} from 'openid-client'
import type { Role, SessionUser } from '@overseeker/shared'
import type { Db } from './db.js'
import { nowIso, withTransaction } from './db.js'
import { hasPendingRecovery } from './account-recovery.js'
import {
  SSO_ONLY_PASSWORD_HASH,
  findUserByEmail,
  primarySessionUser,
  provisionSsoUser,
  type OidcIdentityInput,
  type UserRow,
} from './auth.js'
import {
  DEFAULT_OIDC_CALLBACK_PATH,
  loadOidcSettingsOverride,
  readEnvOidcSettings,
} from './settings.js'
import {
  groupsFromClaims,
  issuerMatchesOrg,
  loadOrgOidcSettings,
  resolveSsoRoleForGroups,
} from './org-oidc.js'

/** Route paths of the OIDC endpoints (handlers live in routes/auth.ts). */
export const OIDC_STATUS_PATH = '/api/auth/oidc/status'
export const OIDC_START_PATH = '/api/auth/oidc/start'
export const OIDC_CALLBACK_PATH = DEFAULT_OIDC_CALLBACK_PATH

/** HttpOnly cookie binding an OIDC callback to the browser that started it. */
export const OIDC_BROWSER_COOKIE = 'wb_oidc_browser'

/** Explicit opt-in for linking a verified SSO email to a password account. */
export const OIDC_ALLOW_EMAIL_LINK_ENV = 'OIDC_ALLOW_EMAIL_LINK'

/** How long a started login (state/nonce/PKCE verifier) stays usable. */
export const OIDC_STATE_TTL_MS = 10 * 60 * 1000

/** How long discovered provider metadata is reused before refetching. */
const OIDC_CONFIG_TTL_MS = 5 * 60 * 1000

/** Failure codes surfaced to the browser as `/?sso_error=<code>`. */
export type OidcErrorCode =
  | 'sso_not_configured'
  | 'sso_invalid_state'
  | 'sso_denied'
  | 'sso_failed'
  | 'sso_not_provisioned'
  | 'sso_email_unverified'
  | 'sso_link_required'
  | 'sso_identity_conflict'
  | 'sso_recovery_pending'

/** Raised by the OIDC helpers; routes map `code` onto the redirect URL. */
export class OidcError extends Error {
  readonly code: OidcErrorCode

  constructor(code: OidcErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'OidcError'
    this.code = code
  }
}

/** Resolved OIDC settings. `null` from {@link resolveOidcConfig} = disabled. */
export interface OidcConfig {
  issuer: string
  clientId: string
  clientSecret: string | null
  redirectUri: string
  scopes: string
  defaultOrgSlug: string | null
  autoProvision: boolean
  role: Role
  /** Allow verified-email linking to a password account (default false). */
  allowEmailLink: boolean
}

/** `{ enabled, loginUrl }` returned by GET /api/auth/oidc/status. */
export interface OidcStatus {
  enabled: boolean
  loginUrl: string | null
}

/** Result of starting a login: IdP URL, state, and its browser-cookie hash. */
export interface OidcLoginStart {
  url: URL
  state: string
  browserBinding: string
}

/** A verified OIDC login: the session to issue plus the ID token claims. */
export interface OidcLoginResult {
  session: SessionUser
  claims: Record<string, unknown>
  /** True when this login created the user and their membership. */
  provisioned: boolean
  /**
   * True when this callback linked an identity to an already signed-in
   * account (#36) rather than signing anyone in. The route must not
   * mint a session for it: the browser already holds the session that
   * freshly re-authenticated to start the flow, and a fresh one would
   * quietly upgrade a password session into an SSO session without the
   * authenticator challenge a real SSO sign-in runs.
   */
  linked: boolean
}

/** Who an authenticated link flow is for, and which session proved it. */
export interface OidcLinkTarget {
  userId: string
  /** SHA-256 of the session token, the value `sessions` stores. */
  sessionTokenHash: string
}

/** Row shape of `oidc_states`. */
interface OidcStateRow {
  state: string
  nonce: string
  code_verifier: string
  redirect_uri: string
  created_at: string
  expires_at: string
  link_user_id: string | null
  link_session_token_hash: string | null
}

/**
 * Resolve OIDC settings from the environment only; null means SSO is disabled.
 *
 * Kept as the env-only baseline (handy for diagnostics and tests): request
 * handling uses {@link loadOidcConfig}, which layers the DB settings on top.
 */
export function resolveOidcConfig(env: NodeJS.ProcessEnv = process.env): OidcConfig | null {
  const config = readEnvOidcSettings(env)
  if (!config.issuer || !config.clientId) return null
  return { ...config, allowEmailLink: envFlagEnabled(env[OIDC_ALLOW_EMAIL_LINK_ENV]) }
}

/**
 * Resolve the effective OIDC settings: DB-backed instance settings layered
 * over the environment (see settings.ts). Returns null when SSO is disabled.
 *
 * Every field is merged independently, so an admin can, for example, keep the
 * env issuer and set only the client id/secret. With no `instance_settings`
 * rows the result is identical to {@link resolveOidcConfig}. A stored secret is
 * only usable while `INSTANCE_SECRET_KEY` is present and matches the key it was
 * sealed with; otherwise the env `OIDC_CLIENT_SECRET` fallback applies.
 */
export async function loadOidcConfig(
  db: Db,
  env: NodeJS.ProcessEnv = process.env,
): Promise<OidcConfig | null> {
  const envConfig = readEnvOidcSettings(env)
  const override = await loadOidcSettingsOverride(db, env)

  const issuer = override.issuer ?? envConfig.issuer
  const clientId = override.clientId ?? envConfig.clientId
  if (!issuer || !clientId) return null

  return {
    issuer,
    clientId,
    clientSecret: override.clientSecret ?? envConfig.clientSecret,
    redirectUri: override.redirectUri ?? envConfig.redirectUri,
    scopes: override.scopes ?? envConfig.scopes,
    defaultOrgSlug:
      override.defaultOrgSlug !== undefined ? override.defaultOrgSlug : envConfig.defaultOrgSlug,
    autoProvision: override.autoProvision ?? envConfig.autoProvision,
    role: override.role ?? envConfig.role,
    allowEmailLink: envFlagEnabled(env[OIDC_ALLOW_EMAIL_LINK_ENV]),
  }
}

/** Public status description for the login page. */
export function oidcStatus(config: OidcConfig | null): OidcStatus {
  return config ? { enabled: true, loginUrl: OIDC_START_PATH } : { enabled: false, loginUrl: null }
}

/**
 * Start a login: generate state/nonce/PKCE, persist them server-side, and build
 * the authorization URL to redirect the browser to.
 */
export async function startOidcLogin(
  db: Db,
  config: OidcConfig,
  now: number = Date.now(),
  link?: OidcLinkTarget,
): Promise<OidcLoginStart> {
  const state = randomState()
  const nonce = randomNonce()
  const codeVerifier = randomPKCECodeVerifier()
  const codeChallenge = await calculatePKCECodeChallenge(codeVerifier)

  await saveOidcState(
    db,
    { state, nonce, codeVerifier, redirectUri: config.redirectUri, link },
    now,
  )

  const configuration = await oidcConfiguration(config)
  const url = buildAuthorizationUrl(configuration, {
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: config.scopes,
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  })
  return { url, state, browserBinding: browserBindingForState(state) }
}

/**
 * Finish a login from the IdP callback.
 *
 * `callbackUrl` may be the raw request URL (path + query). The browser cookie
 * must contain SHA-256(state), and is checked before consuming the database row
 * so a forged cross-browser callback cannot exchange the code or provision an
 * account. State/nonce are then checked against the stored values, the code is
 * exchanged, the ID token is verified through the provider's JWKS, and the
 * matching user is returned (provisioned first when allowed).
 */
export async function completeOidcLogin(
  db: Db,
  config: OidcConfig,
  callbackUrl: URL | string,
  browserBinding: string | null | undefined,
  options: { sessionTokenHash?: string | null } = {},
): Promise<OidcLoginResult> {
  const incoming = typeof callbackUrl === 'string' ? new URL(callbackUrl, 'http://localhost') : callbackUrl
  const state = incoming.searchParams.get('state') ?? ''
  if (!state) {
    throw new OidcError('sso_invalid_state', 'callback is missing the state parameter')
  }
  if (!browserBinding || !validBrowserBinding(state, browserBinding)) {
    throw new OidcError('sso_invalid_state', 'login state is not bound to this browser')
  }

  const stored = await consumeOidcState(db, state)
  if (!stored) throw new OidcError('sso_invalid_state', 'login state is unknown or expired')

  // Rebuild the callback URL on the exact redirect_uri registered with the IdP:
  // the token endpoint must receive the same value that was sent on the
  // authorization request, even when the app sits behind a path-rewriting proxy.
  const redirectUri = new URL(stored.redirect_uri)
  redirectUri.search = incoming.search
  redirectUri.hash = ''

  const configuration = await oidcConfiguration(config)
  let tokens: Awaited<ReturnType<typeof authorizationCodeGrant>>
  try {
    tokens = await authorizationCodeGrant(
      configuration,
      redirectUri,
      {
        expectedState: stored.state,
        expectedNonce: stored.nonce,
        pkceCodeVerifier: stored.code_verifier,
        idTokenExpected: true,
      },
    )
  } catch (err) {
    if (err instanceof AuthorizationResponseError) {
      throw new OidcError('sso_denied', 'the identity provider rejected the login')
    }
    throw new OidcError('sso_failed', `token exchange failed: ${errorMessage(err)}`)
  }

  const claims = tokens.claims() as unknown as Record<string, unknown> | undefined
  if (!claims) throw new OidcError('sso_failed', 'the identity provider returned no ID token')
  const subject = typeof claims.sub === 'string' ? claims.sub : ''
  if (!subject.trim()) {
    throw new OidcError('sso_failed', 'the ID token does not contain a nonempty subject')
  }
  // openid-client verifies iss against discovery metadata. Prefer that exact
  // verified value; the configured issuer is only a defensive fallback for a
  // non-conformant client implementation that omits iss from returned claims.
  const issuer =
    typeof claims.iss === 'string' && claims.iss.length > 0 ? claims.iss : config.issuer
  const identity = { issuer, subject }

  // A link state never signs anyone in, whatever the identity turns out
  // to be. It either binds this subject to the account that started the
  // flow or it fails, so a state started from Account settings can't be
  // turned into a sign-in as somebody else.
  if (stored.link_user_id) {
    const session = await linkOidcIdentity(db, stored, identity, options.sessionTokenHash)
    return { session, claims, provisioned: false, linked: true }
  }

  // Identity is authoritative. In particular, a changed, reused, or unverified
  // email must not redirect an already mapped login to a different account.
  const mappedSession = await sessionForOidcIdentity(db, identity)
  if (mappedSession) return { session: mappedSession, claims, provisioned: false, linked: false }

  if (claims.email_verified === false) {
    throw new OidcError('sso_email_unverified', 'the identity provider reports an unverified email')
  }

  const email = typeof claims.email === 'string' ? claims.email.trim() : ''
  if (!email || !email.includes('@')) {
    throw new OidcError('sso_failed', 'the ID token does not contain an email address')
  }
  const name = typeof claims.name === 'string' ? claims.name.trim() : ''

  const existing = await findUserByEmail(db, email)
  if (existing) {
    const session = await existingSsoSession(db, existing, claims, config, identity)
    return { session, claims, provisioned: false, linked: false }
  }

  if (!config.autoProvision) {
    throw new OidcError('sso_not_provisioned', 'no account exists for this email and auto-provisioning is off')
  }

  const session = await provisionSsoUser(db, {
    email,
    name,
    // Per-org OIDC defaults (see org-oidc.ts): when the configured default
    // org exists, its recorded issuer guards the join and its default role /
    // group→role mapping decide the provisioned role. A mismatched issuer
    // falls back to a personal org instead of joining.
    ...(await resolveProvisioningTarget(db, config, claims, issuer)),
    identity,
  })
  if (!session) {
    // A concurrent first login may have committed either this exact identity or
    // the same email. Resolve the identity first, but do not let a provisioning
    // race turn a subject already owned by a different email into account reuse.
    const racedIdentity = await sessionForOidcIdentity(db, identity)
    if (racedIdentity) {
      if (racedIdentity.user.email.trim().toLowerCase() !== email.toLowerCase()) {
        throw new OidcError(
          'sso_identity_conflict',
          'the OIDC subject is already linked to a different user',
        )
      }
      return { session: racedIdentity, claims, provisioned: false, linked: false }
    }

    const raced = await findUserByEmail(db, email)
    // Apply the same account-linking policy if a concurrent registration won
    // the race; a matching email must never bypass it on this path either.
    if (raced) {
      const racedSession = await existingSsoSession(db, raced, claims, config, identity)
      return { session: racedSession, claims, provisioned: false, linked: false }
    }
    throw new OidcError('sso_failed', 'could not provision a user for this email')
  }
  return { session, claims, provisioned: true, linked: false }
}

/**
 * Where a first-time SSO login is provisioned, after the org's OIDC defaults.
 *
 * With no configured default org the deployment role applies and the user gets
 * a personal org (unchanged). When the default org exists, its recorded
 * issuer must match the verified login issuer — otherwise the join is refused
 * and the user falls back to a personal org — and its default role / group→role
 * mapping decide the provisioned role. When the default org does not exist
 * yet, `provisionSsoUser` creates it and makes the user its owner, exactly as
 * before; there are no per-org defaults to apply to an org that has no row.
 *
 * Existing members are untouched: this only decides the role of a newly
 * provisioned membership (see org-oidc.ts).
 */
async function resolveProvisioningTarget(
  db: Db,
  config: OidcConfig,
  claims: Record<string, unknown>,
  issuer: string,
): Promise<{ orgSlug: string | null; role: Role }> {
  const orgSlug = config.defaultOrgSlug
  if (!orgSlug) return { orgSlug: null, role: config.role }
  const org = await db.get<{ id: string }>('SELECT id FROM orgs WHERE slug = $1', [orgSlug])
  if (!org) return { orgSlug, role: config.role }
  const settings = await loadOrgOidcSettings(db, org.id)
  if (!issuerMatchesOrg(settings, issuer)) return { orgSlug: null, role: config.role }
  const role =
    resolveSsoRoleForGroups(settings, groupsFromClaims(claims)) ?? config.role
  return { orgSlug, role }
}

/**
 * Bind a verified identity to the account that started the link flow
 * (#36), or refuse.
 *
 * The callback has to present the exact session that freshly
 * re-authenticated to start it, and that session still has to exist.
 * The browser-binding cookie alone isn't enough here: it proves this
 * browser started a flow, not that the person who proved the password
 * is still signed in, and adding a sign-in credential is precisely the
 * action a hijacked cookie must not be able to finish. Revoking the
 * session — a password change, a recovery, an admin signing them out
 * everywhere — therefore cancels any link in flight, which is the
 * behaviour somebody securing an account expects.
 *
 * A subject already bound to another account is a conflict, and so is
 * a different subject from an issuer this account is already bound to:
 * one account holds one identity per provider, so "link again" can't
 * quietly accumulate extra ways in. Linking the identity you already
 * have is a no-op success, because the member asked for a state the
 * hub is already in.
 */
async function linkOidcIdentity(
  db: Db,
  stored: OidcStateRow,
  identity: OidcIdentityInput,
  sessionTokenHash: string | null | undefined,
): Promise<SessionUser> {
  const userId = stored.link_user_id as string
  if (
    !sessionTokenHash ||
    !stored.link_session_token_hash ||
    sessionTokenHash !== stored.link_session_token_hash
  ) {
    throw new OidcError(
      'sso_invalid_state',
      'this link was started by a different session; start it again from Account settings',
    )
  }
  return withTransaction(db, async (tx) => {
    // The user row before either check, because recovery issuance
    // takes the same lock before it writes the hold and destroys the
    // sessions. Checking first and locking afterwards left the exact
    // interleaving the checks exist to stop: this transaction saw a
    // live session and no hold, an admin's recovery committed in the
    // gap, and the link then landed on an account that had just been
    // closed -- handing whoever held the old cookie a brand-new way
    // in, which is the compromised-account case the hold is for.
    const locked = await tx.get('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId])
    if (!locked) throw new OidcError('sso_failed', 'the account no longer exists')
    const live = await tx.get<{ expires_at: string }>(
      'SELECT expires_at FROM sessions WHERE token_hash = $1 AND user_id = $2',
      [sessionTokenHash, userId],
    )
    if (!live || Date.parse(live.expires_at) <= Date.now()) {
      throw new OidcError(
        'sso_invalid_state',
        'the session that started this link is gone; sign in and start it again',
      )
    }
    // A recovery hold closes the account, and linking a new way in is
    // exactly what the hold is there to stop. The hold revokes sessions
    // when it's issued, so the check above usually catches it; this
    // covers a hold issued without a session to revoke.
    const recovery = await tx.get(
      'SELECT 1 AS x FROM account_recoveries WHERE user_id = $1 LIMIT 1',
      [userId],
    )
    if (recovery) {
      throw new OidcError('sso_failed', 'account recovery is pending for this account')
    }
    const mapping = await tx.get<{ user_id: string }>(
      'SELECT user_id FROM oidc_identities WHERE issuer = $1 AND subject = $2',
      [identity.issuer, identity.subject],
    )
    if (mapping && mapping.user_id !== userId) {
      throw new OidcError(
        'sso_identity_conflict',
        'that identity provider account is already linked to a different user',
      )
    }
    if (!mapping) {
      const existing = await tx.get<{ subject: string }>(
        'SELECT subject FROM oidc_identities WHERE issuer = $1 AND user_id = $2 LIMIT 1',
        [identity.issuer, userId],
      )
      if (existing) {
        throw new OidcError(
          'sso_identity_conflict',
          'this account is already linked to a different account at that identity provider',
        )
      }
      await tx.run(
        `INSERT INTO oidc_identities (issuer, subject, user_id, created_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (issuer, subject) DO NOTHING`,
        [identity.issuer, identity.subject, userId, nowIso()],
      )
      const bound = await tx.get<{ user_id: string }>(
        'SELECT user_id FROM oidc_identities WHERE issuer = $1 AND subject = $2',
        [identity.issuer, identity.subject],
      )
      if (!bound || bound.user_id !== userId) {
        throw new OidcError(
          'sso_identity_conflict',
          'that identity provider account is already linked to a different user',
        )
      }
    }
    const session = await primarySessionUser(tx, userId)
    if (!session) throw new OidcError('sso_failed', 'the account has no organization membership')
    return session
  })
}

/** Resolve only an exact durable issuer+subject mapping, never an email. */
async function sessionForOidcIdentity(
  db: Db,
  identity: OidcIdentityInput,
): Promise<SessionUser | null> {
  const mapping = await db.get<{ user_id: string }>(
    `SELECT user_id FROM oidc_identities
      WHERE issuer = $1 AND subject = $2`,
    [identity.issuer, identity.subject],
  )
  if (!mapping) return null
  const session = await primarySessionUser(db, mapping.user_id)
  if (!session) {
    throw new OidcError('sso_failed', 'the mapped OIDC user has no organization membership')
  }
  return session
}

/**
 * Link an existing account without treating an email match as proof of
 * ownership. SSO-only rows with no durable bindings are legacy rows eligible
 * for a one-time migration; password rows require the explicit deployment
 * opt-in. Both require the current provider to assert email_verified=true.
 *
 * The user-row lock serialises attempts to add different identities to one
 * legacy account. The identity primary key arbitrates concurrent attempts to
 * claim one subject across accounts; every insertion is re-read and checked.
 */
async function existingSsoSession(
  db: Db,
  existing: UserRow,
  claims: Record<string, unknown>,
  config: OidcConfig,
  identity: OidcIdentityInput,
): Promise<SessionUser> {
  return withTransaction(db, async (tx) => {
    const lockedUser = await tx.get<{ id: string; password_hash: string }>(
      'SELECT id, password_hash FROM users WHERE id = $1 FOR UPDATE',
      [existing.id],
    )
    if (!lockedUser) throw new OidcError('sso_failed', 'the existing user no longer exists')

    let mapping = await tx.get<{ user_id: string }>(
      `SELECT user_id FROM oidc_identities
        WHERE issuer = $1 AND subject = $2`,
      [identity.issuer, identity.subject],
    )
    if (mapping && mapping.user_id !== existing.id) {
      throw new OidcError(
        'sso_identity_conflict',
        'the OIDC subject is already linked to a different user',
      )
    }

    if (!mapping) {
      if (await hasPendingRecovery(tx, existing.id)) {
        throw new OidcError(
          'sso_recovery_pending',
          'account recovery is pending for this account',
        )
      }
      if (claims.email_verified !== true) {
        throw new OidcError(
          'sso_email_unverified',
          'linking an existing account requires an explicitly verified email',
        )
      }
      const legacySsoOnly = lockedUser.password_hash === SSO_ONLY_PASSWORD_HASH
      if (!legacySsoOnly && !config.allowEmailLink) {
        throw new OidcError(
          'sso_link_required',
          'refusing to link a password account by email without OIDC_ALLOW_EMAIL_LINK=true',
        )
      }
      const alreadyBound = await tx.get(
        'SELECT 1 AS x FROM oidc_identities WHERE user_id = $1 LIMIT 1',
        [existing.id],
      )
      if (alreadyBound) {
        throw new OidcError(
          'sso_link_required',
          'refusing to add another issuer or subject to an account by email',
        )
      }
      // Guard first-time auto-linking (both legacy/SCIM SSO-only accounts and
      // OIDC_ALLOW_EMAIL_LINK password accounts) against the user's org OIDC
      // issuer policy when one is configured.
      const existingPrimary = await primarySessionUser(tx, existing.id)
      if (existingPrimary) {
        const orgSettings = await loadOrgOidcSettings(tx, existingPrimary.org.id)
        if (!issuerMatchesOrg(orgSettings, identity.issuer)) {
          throw new OidcError(
            'sso_link_required',
            'refusing to link an account from an issuer that does not match the organization',
          )
        }
      }

      await tx.run(
        `INSERT INTO oidc_identities (issuer, subject, user_id, created_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (issuer, subject) DO NOTHING`,
        [identity.issuer, identity.subject, existing.id, nowIso()],
      )
      mapping = await tx.get<{ user_id: string }>(
        `SELECT user_id FROM oidc_identities
          WHERE issuer = $1 AND subject = $2`,
        [identity.issuer, identity.subject],
      )
      if (!mapping || mapping.user_id !== existing.id) {
        throw new OidcError(
          'sso_identity_conflict',
          'the OIDC subject is already linked to a different user',
        )
      }
    }

    const session = await primarySessionUser(tx, existing.id)
    if (!session) {
      throw new OidcError('sso_failed', 'the existing user has no organization membership')
    }
    return session
  })
}

function browserBindingForState(state: string): string {
  return createHash('sha256').update(state).digest('hex')
}

function validBrowserBinding(state: string, supplied: string): boolean {
  const expected = Buffer.from(browserBindingForState(state), 'utf8')
  const actual = Buffer.from(supplied, 'utf8')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

function envFlagEnabled(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes((value ?? '').trim().toLowerCase())
}

/* ------------------------------------------------------------------------- */
/* Transient login state (oidc_states)                                       */
/* ------------------------------------------------------------------------- */

interface SaveStateInput {
  state: string
  nonce: string
  codeVerifier: string
  redirectUri: string
  link?: OidcLinkTarget
}

async function saveOidcState(db: Db, input: SaveStateInput, now: number): Promise<void> {
  const createdAt = new Date(now).toISOString()
  const expiresAt = new Date(now + OIDC_STATE_TTL_MS).toISOString()
  // Opportunistic cleanup keeps the table small without a background job.
  await db.run('DELETE FROM oidc_states WHERE expires_at < $1', [createdAt])
  await db.run(
    `INSERT INTO oidc_states
       (state, nonce, code_verifier, redirect_uri, created_at, expires_at,
        link_user_id, link_session_token_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      input.state,
      input.nonce,
      input.codeVerifier,
      input.redirectUri,
      createdAt,
      expiresAt,
      input.link?.userId ?? null,
      input.link?.sessionTokenHash ?? null,
    ],
  )
}

/** Atomically take (and delete) a state row; null when unknown or expired. */
async function consumeOidcState(db: Db, state: string): Promise<OidcStateRow | null> {
  if (!state) return null
  const row = await db.get<OidcStateRow>(
    `DELETE FROM oidc_states
      WHERE state = $1
      RETURNING state, nonce, code_verifier, redirect_uri, created_at, expires_at, link_user_id, link_session_token_hash`,
    [state],
  )
  if (!row) return null
  if (Date.parse(row.expires_at) <= Date.now()) return null
  return row
}

/* ------------------------------------------------------------------------- */
/* Discovery / client configuration                                          */
/* ------------------------------------------------------------------------- */

interface CachedConfiguration {
  expiresAt: number
  value: Promise<Configuration>
}

const CONFIGURATION_CACHE = new Map<string, CachedConfiguration>()

/** Discover (and cache) the provider metadata and client authentication. */
async function oidcConfiguration(config: OidcConfig): Promise<Configuration> {
  const key = [config.issuer, config.clientId, config.clientSecret ?? '', config.redirectUri].join('\n')
  const cached = CONFIGURATION_CACHE.get(key)
  if (cached && cached.expiresAt > Date.now()) return cached.value

  const value = discoverOidcConfiguration(config)
  CONFIGURATION_CACHE.set(key, { value, expiresAt: Date.now() + OIDC_CONFIG_TTL_MS })
  try {
    return await value
  } catch (err) {
    CONFIGURATION_CACHE.delete(key)
    throw err
  }
}

async function discoverOidcConfiguration(config: OidcConfig): Promise<Configuration> {
  const issuer = new URL(config.issuer)
  // Production IdPs are https; plain http is allowed for local dev and tests
  // (openid-client otherwise refuses to talk to an insecure issuer).
  const insecure = issuer.protocol === 'http:'
  const clientAuth = config.clientSecret ? ClientSecretPost(config.clientSecret) : None()
  const configuration = await discovery(
    issuer,
    config.clientId,
    { redirect_uris: [config.redirectUri], response_types: ['code'] },
    clientAuth,
    insecure ? { execute: [allowInsecureRequests] } : undefined,
  )
  if (insecure) allowInsecureRequests(configuration)
  return configuration
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
