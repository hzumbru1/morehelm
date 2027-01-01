/**
 * Password hashing, registration/login and session storage.
 *
 * Auth model from docs/mvp-spec.md:
 * - passwords: scrypt with a unique per-user salt (parameters embedded in the hash)
 * - sessions: random 32-byte token; only its SHA-256 hash is stored; 30 days
 *
 * Every database call is async (Postgres dialect: `$1` placeholders, see db.ts).
 */
import { trimChars } from '@morehelm/shared'
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import type { Org, Role, SessionUser, User } from '@morehelm/shared'
import type { Db } from './db.js'
import { nowIso, withTransaction } from './db.js'

export const SESSION_COOKIE = 'wb_session'
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const SESSION_TTL_SECONDS = Math.floor(SESSION_TTL_MS / 1000)

/** Shared password policy for registration, account changes and admin resets. */
export const MIN_PASSWORD_LENGTH = 12
export const MAX_PASSWORD_LENGTH = 256

/** scrypt cost parameters (stored inside each hash so they can evolve). */
const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEY_LEN = 64
const SCRYPT_SALT_BYTES = 16

export interface RegisterInput {
  email: string
  password: string
  name: string
}

export interface LoginInput {
  email: string
  password: string
}

export interface UserRow {
  id: string
  email: string
  name: string
  password_hash: string
  created_at: string
}

export interface SessionRow {
  token_hash: string
  user_id: string
  expires_at: string
  created_at: string
  /** How the session was minted (#36); null on rows that predate schema v42. */
  auth_method: SessionAuthMethod | null
}

/**
 * How a session proved who it is. `password` covers every local
 * credential path — password sign-in, registration, invite acceptance,
 * and a completed account recovery — because the question the value
 * answers is only "did the identity provider vouch for this session?"
 * An org that requires SSO needs that answer to revoke the sessions
 * its policy no longer allows, instead of letting them ride out the
 * 30-day TTL (#36).
 */
export type SessionAuthMethod = 'password' | 'oidc'

/** Row shape of the primary membership join used by `primarySessionUser`. */
interface PrimaryMembershipRow {
  user_id: string
  email: string
  name: string
  theme_mode: string | null
  accent_color: string | null
  org_id: string
  org_name: string
  org_slug: string
  role: Role
  /** `EXISTS(instance_admins …)`; PGlite/pg report a real boolean. */
  instance_admin: boolean
  /** `EXISTS(workspaces …)` for the org; hides legacy Docker Workspaces UI unless used. */
  has_workspaces: boolean
}

/** Raised by registerUser when the email is already taken. */
export class DuplicateEmailError extends Error {
  constructor(email: string) {
    super(`email already registered: ${email}`)
    this.name = 'DuplicateEmailError'
  }
}

/** The org requires SSO, so a new password account would be bricked on arrival (#36). */
export class SsoRequiredError extends Error {
  constructor() {
    super(
      'this workspace requires single sign-on (SSO), so a password account would have no way to sign in; provision them through your identity provider instead',
    )
    this.name = 'SsoRequiredError'
  }
}

/** `scrypt$N$r$p$<saltHex>$<hashHex>` — no plaintext secret is stored. */
export function hashPassword(password: string, salt?: Buffer): string {
  const saltBuf = salt ?? randomBytes(SCRYPT_SALT_BYTES)
  const hash = scryptSync(password, saltBuf, SCRYPT_KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: 64 * 1024 * 1024,
  })
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${saltBuf.toString('hex')}$${hash.toString('hex')}`
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const [, nStr, rStr, pStr, saltHex, hashHex] = parts
  const N = Number(nStr)
  const r = Number(rStr)
  const p = Number(pStr)
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false
  let salt: Buffer
  let expected: Buffer
  try {
    salt = Buffer.from(saltHex, 'hex')
    expected = Buffer.from(hashHex, 'hex')
  } catch {
    return false
  }
  if (salt.length === 0 || expected.length === 0) return false
  let actual: Buffer
  try {
    actual = scryptSync(password, salt, expected.length, { N, r, p, maxmem: 64 * 1024 * 1024 })
  } catch {
    return false
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/** SHA-256 hex of a session token — this is what lands in the sessions table. */
export function hashSessionToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function toUser(row: UserRow): User {
  return { id: row.id, email: row.email, name: row.name }
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

/**
 * Create a user, their personal org (`<name>'s workspace`), an `owner`
 * membership, and return the SessionUser for the owner.
 *
 * The three inserts share one transaction, so a failure leaves no partial
 * account behind.
 */
export async function registerUser(db: Db, input: RegisterInput): Promise<SessionUser> {
  const email = normalizeEmail(input.email)
  const name = input.name.trim()
  const password = input.password

  if (await findUserByEmail(db, email)) throw new DuplicateEmailError(email)

  const now = nowIso()
  const user: User = { id: randomUUID(), email, name }
  const org: Org = { id: randomUUID(), name: `${name}'s workspace`, slug: await uniqueOrgSlug(db, name) }
  const role: Role = 'owner'
  const passwordHash = hashPassword(password)

  await withTransaction(db, async (tx) => {
    await tx.run('INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)', [
      user.id,
      user.email,
      user.name,
      passwordHash,
      now,
    ])
    await tx.run('INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)', [
      org.id,
      org.name,
      org.slug,
      now,
    ])
    await tx.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      org.id,
      user.id,
      role,
    ])
  })

  // The instance-admin seat is claimed by the register route *after* this
  // returns (ensureFirstInstanceAdmin), so a brand-new account never holds it
  // yet; /api/auth/me and login recompute it through primarySessionUser.
  return { user, org, role, instanceAdmin: false }
}

/** Input for creating an account inside an *existing* organization. */
export interface CreateOrgMemberInput {
  /** Org the new user joins (always the caller's org, never a request field). */
  orgId: string
  email: string
  password: string
  name: string
  /** Role granted in that org; `owner` is deliberately not creatable. */
  role: 'admin' | 'member'
}

/**
 * Create a user plus a single membership in an existing org.
 *
 * This is the admin-side counterpart of {@link registerUser}: it does **not**
 * create an org and grants one role in `input.orgId` (`admin` or `member`).
 * The password is scrypt-hashed exactly like self-registration, and the user +
 * membership inserts share one transaction, so a failure leaves no partial
 * account behind. Throws {@link DuplicateEmailError} when the email is taken
 * (including by a user who already belongs to another org — accounts are
 * global, memberships are per org).
 */
export async function createOrgMember(
  db: Db,
  input: CreateOrgMemberInput,
): Promise<{ user: User; role: 'admin' | 'member'; createdAt: string }> {
  const email = normalizeEmail(input.email)
  const name = input.name.trim()
  const role = input.role

  if (await findUserByEmail(db, email)) throw new DuplicateEmailError(email)

  const now = nowIso()
  const user: User = { id: randomUUID(), email, name }
  const passwordHash = hashPassword(input.password)

  try {
    await withTransaction(db, async (tx) => {
      // Under the org lock the governance save also takes (#36): a
      // workspace that requires SSO must not gain a fresh password
      // account, which could neither sign in nor reach the link flow.
      // Invites already refused this; direct creation was the open
      // door beside them. A deployment that links verified SSO email
      // to password accounts is the exception, since that member's
      // first provider sign-in binds them. The env flag is read here
      // rather than through oidc.ts, which imports this module.
      await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [input.orgId])
      const policy = await tx.get<{ require_sso_login: number }>(
        'SELECT require_sso_login FROM org_governance_policies WHERE org_id = $1',
        [input.orgId],
      )
      const emailLink = ['1', 'true', 'yes', 'on'].includes(
        (process.env.OIDC_ALLOW_EMAIL_LINK ?? '').trim().toLowerCase(),
      )
      if (policy?.require_sso_login === 1 && !emailLink) {
        throw new SsoRequiredError()
      }
      await tx.run('INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)', [
        user.id,
        user.email,
        user.name,
        passwordHash,
        now,
      ])
      await tx.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
        input.orgId,
        user.id,
        role,
      ])
    })
  } catch (err) {
    // The pre-check above loses a race against a concurrent registration; the
    // UNIQUE constraint is the real arbiter, so surface it as the same 409 the
    // routes render for DuplicateEmailError.
    if (isUniqueViolation(err)) throw new DuplicateEmailError(email)
    throw err
  }

  return { user, role, createdAt: now }
}

/** True for a Postgres unique-constraint violation (pg and PGlite both set `code`). */
function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === '23505'
  )
}

/**
 * Marker stored in `users.password_hash` for accounts created through OIDC.
 * It is not a valid scrypt hash, so `verifyPassword` always rejects it: an SSO
 * account can only sign in through the identity provider.
 */
export const SSO_ONLY_PASSWORD_HASH = 'oidc$sso-only'

/** Stable external identity attached to a newly provisioned SSO account. */
export interface OidcIdentityInput {
  issuer: string
  subject: string
}

/** Input for provisioning a user from verified OIDC claims. */
export interface SsoProvisionInput {
  email: string
  /** Display name from the ID token; falls back to the email local part. */
  name?: string | null
  /** `orgs.slug` the new user should join (from OIDC_DEFAULT_ORG_SLUG). */
  orgSlug?: string | null
  /** Role to grant in that org (default `member`). */
  role?: Role
  /** Required durable issuer+subject binding for the new account. */
  identity: OidcIdentityInput
}

/**
 * Create an SSO-only user plus an org membership.
 *
 * - With `orgSlug` set and an existing org: join it with `role`.
 * - With `orgSlug` set but no such org: create that org and make the user its
 *   owner (someone has to administer it).
 * - Without `orgSlug`: create a personal `<name>'s workspace` with the user as
 *   owner, exactly like password registration.
 *
 * The user row gets {@link SSO_ONLY_PASSWORD_HASH} — they cannot log in with a
 * password. The issuer+subject binding is inserted in the same transaction as
 * the user/org/membership. Returns null when the email or identity already
 * exists (including a concurrent provisioning race); the OIDC caller resolves
 * the committed winner without treating an email match as identity proof.
 */
export async function provisionSsoUser(db: Db, input: SsoProvisionInput): Promise<SessionUser | null> {
  const email = normalizeEmail(input.email)
  if (!email) return null
  const { issuer, subject } = input.identity
  if (!issuer.trim() || !subject.trim()) {
    throw new Error('provisioning an SSO user requires a nonempty OIDC issuer and subject')
  }
  if (await findUserByEmail(db, email)) return null

  const fallbackName = email.split('@')[0] ?? 'SSO user'
  const name = (input.name ?? '').trim() || fallbackName
  const now = nowIso()
  const user: User = { id: randomUUID(), email, name }

  const configuredSlug = typeof input.orgSlug === 'string' ? input.orgSlug.trim() : ''
  let org: Org
  let role: Role
  if (configuredSlug) {
    const existing = await db.get<{ id: string; name: string; slug: string }>(
      'SELECT id, name, slug FROM orgs WHERE slug = $1',
      [configuredSlug],
    )
    if (existing) {
      org = { id: existing.id, name: existing.name, slug: existing.slug }
      role = input.role ?? 'member'
    } else {
      org = { id: randomUUID(), name: prettifySlug(configuredSlug), slug: configuredSlug }
      role = 'owner'
    }
  } else {
    org = { id: randomUUID(), name: `${name}'s workspace`, slug: await uniqueOrgSlug(db, name) }
    role = 'owner'
  }

  try {
    await withTransaction(db, async (tx) => {
      await tx.run('INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)', [
        user.id,
        user.email,
        user.name,
        SSO_ONLY_PASSWORD_HASH,
        now,
      ])
      // The org row is only new for the personal-org and first-user-of-slug
      // paths; an existing default org must not be inserted twice.
      const orgExists = await tx.get('SELECT 1 AS x FROM orgs WHERE id = $1', [org.id])
      if (!orgExists) {
        await tx.run('INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)', [
          org.id,
          org.name,
          org.slug,
          now,
        ])
      }
      await tx.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
        org.id,
        user.id,
        role,
      ])
      // The binding is part of the account-creation transaction. A concurrent
      // login using the same issuer+subject can therefore never leave a second
      // user (or a user without its binding) behind after a unique conflict.
      await tx.run(
        `INSERT INTO oidc_identities (issuer, subject, user_id, created_at)
         VALUES ($1, $2, $3, $4)`,
        [issuer, subject, user.id, now],
      )
    })
  } catch (err) {
    // The email and identity primary-key pre-checks can both lose a race. The
    // database constraints are authoritative; completeOidcLogin resolves the
    // committed winner or turns a different-owner identity into a conflict.
    if (isUniqueViolation(err)) return null
    throw err
  }

  // Same seat-provisioning order as registerUser: the OIDC callback claims the
  // instance-admin seat after provisioning, so this first SessionUser is not an
  // instance admin yet (a later /me recomputes it).
  return { user, org, role, instanceAdmin: false }
}

/** A successful credential verification: who logged in, and the exact password hash that was verified. */
export interface VerifiedLogin {
  user: SessionUser
  /**
   * The password hash {@link verifyPassword} matched. Because every
   * password set re-salts, any later password change — self-service or
   * an admin reset — replaces this value, so it serves as the
   * credential epoch {@link createSessionIfPasswordCurrent} re-checks
   * at session issuance.
   */
  passwordHash: string
}

/**
 * Verify credentials; returns the verified login (session context plus
 * the verified hash) or null. SSO-only accounts have no usable
 * password hash and therefore never match here.
 */
export async function verifyLoginCredentials(
  db: Db,
  input: LoginInput,
): Promise<VerifiedLogin | null> {
  const row = await findUserByEmail(db, normalizeEmail(input.email))
  if (!row) return null
  if (!verifyPassword(input.password, row.password_hash)) return null
  const user = await primarySessionUser(db, row.id)
  if (!user) return null
  return { user, passwordHash: row.password_hash }
}

/**
 * Verify credentials; returns the primary org context or null. SSO-only
 * accounts have no usable password hash and therefore never match here.
 */
export async function loginUser(db: Db, input: LoginInput): Promise<SessionUser | null> {
  const verified = await verifyLoginCredentials(db, input)
  return verified?.user ?? null
}

export async function findUserByEmail(db: Db, email: string): Promise<UserRow | null> {
  const row = await db.get<UserRow>('SELECT * FROM users WHERE email = $1', [normalizeEmail(email)])
  return row ?? null
}

async function insertSession(
  db: Db,
  userId: string,
  authMethod: SessionAuthMethod,
): Promise<string> {
  const token = randomBytes(32).toString('base64url')
  const now = nowIso()
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString()
  await db.run(
    'INSERT INTO sessions (token_hash, user_id, expires_at, created_at, auth_method) VALUES ($1, $2, $3, $4, $5)',
    [hashSessionToken(token), userId, expiresAt, now, authMethod],
  )
  return token
}

/**
 * The authenticator state a sign-in actually verified: the enabled secret's
 * ciphertext, or null when no authenticator was enabled. Session minting
 * re-checks it under the user row lock, the same way it re-checks the
 * password hash. Without that, a sign-in that started before TOTP was
 * enrolled — or that proved a secret a reset has since replaced — would
 * still mint a session the current credentials never authorized. The
 * ciphertext is only ever compared, never returned or logged.
 */
export type TotpEpoch = string | null

/** True when the account's authenticator still matches `epoch` (see {@link TotpEpoch}). */
export async function totpEpochCurrent(db: Db, userId: string, epoch: TotpEpoch): Promise<boolean> {
  const row = await db.get<{ secret_ciphertext: string }>(
    'SELECT secret_ciphertext FROM user_totp WHERE user_id = $1 AND enabled <> 0',
    [userId],
  )
  return (row?.secret_ciphertext ?? null) === epoch
}

/**
 * Insert a session row and return the raw token (never stored as-is).
 * The method defaults to `password` because that is the restrictive
 * answer: a caller that forgets to say gets a session an SSO-only org
 * will revoke, never one it has to trust.
 */
export async function createSession(
  db: Db,
  userId: string,
  authMethod: SessionAuthMethod = 'password',
): Promise<string> {
  return insertSession(db, userId, authMethod)
}

/**
 * True when any org the user belongs to requires SSO login. Sessions
 * are global and password sign-in already refuses on any such org
 * (NEW-15), so every other check has to ask the question the same way.
 */
export async function ssoRequiredForUser(db: Db, userId: string): Promise<boolean> {
  const row = await db.get<{ org_id: string }>(
    `SELECT g.org_id
       FROM memberships m
       JOIN org_governance_policies g ON g.org_id = m.org_id
      WHERE m.user_id = $1 AND g.require_sso_login = 1
      LIMIT 1`,
    [userId],
  )
  return row !== undefined
}

/**
 * Issue a session for a password login, but only if the password that
 * was verified is still the account's password.
 *
 * Verification (scrypt) and issuance are separate awaits, so an admin
 * reset — or a self-service change — can commit in between: it
 * replaces the password and destroys every session, yet a session
 * issued afterwards from the pre-change verification would resurrect
 * access under a credential the owner no longer holds. This closes
 * that interleaving: inside one transaction the user row is locked
 * (the same `FOR UPDATE` lock the reset and self-change paths take,
 * so the two serialize) and the stored hash must still equal the
 * verified one. If the reset wins, the hashes differ and no session
 * is issued; if issuance wins, the reset's session destruction —
 * which runs after its password update, under the same lock — removes
 * the session just created. Either way no session survives a password
 * change it predates. Returns the raw token, or null when the
 * credential changed underneath the login.
 */
export async function createSessionIfPasswordCurrent(
  db: Db,
  userId: string,
  verifiedPasswordHash: string,
  verifiedTotpEpoch?: TotpEpoch,
): Promise<string | null> {
  return withTransaction(db, async (tx) => {
    const row = await tx.get<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = $1 FOR UPDATE',
      [userId],
    )
    if (!row || row.password_hash !== verifiedPasswordHash) return null
    // An account with a pending admin recovery is on hold (#35): the same
    // user lock issuance takes means a login in flight can't resurrect a
    // session after the recovery revoked them all.
    const recovery = await tx.get(
      'SELECT 1 AS x FROM account_recoveries WHERE user_id = $1 LIMIT 1',
      [userId],
    )
    if (recovery) return null
    if (
      verifiedTotpEpoch !== undefined &&
      !(await totpEpochCurrent(tx, userId, verifiedTotpEpoch))
    ) {
      return null
    }
    // The route checked the SSO policy before the authenticator, so an
    // admin can enable it while this sign-in is in flight (#36). Asking
    // again here doesn't close that window on its own — the enabling
    // transaction may not have committed yet — which is why
    // getSessionUser also refuses a password session in an SSO-only
    // org. This check keeps the common case from minting a session
    // that the very next request would throw away.
    if (await ssoRequiredForUser(tx, userId)) return null
    return insertSession(tx, userId, 'password')
  })
}

/** Resolve a raw token to its session user, or null when invalid/expired. */
export async function getSessionUser(db: Db, token: string): Promise<SessionUser | null> {
  if (!token) return null
  const tokenHash = hashSessionToken(token)
  const row = await db.get<
    Pick<SessionRow, 'token_hash' | 'user_id' | 'expires_at' | 'auth_method'> & {
      sso_required: boolean
    }
  >(
    `SELECT s.token_hash, s.user_id, s.expires_at, s.auth_method,
            EXISTS (
              SELECT 1 FROM memberships m
              JOIN org_governance_policies g ON g.org_id = m.org_id
               WHERE m.user_id = s.user_id AND g.require_sso_login = 1
            ) AS sso_required
       FROM sessions s WHERE s.token_hash = $1`,
    [tokenHash],
  )
  if (!row) return null
  if (Date.parse(row.expires_at) <= Date.now()) {
    await db.run('DELETE FROM sessions WHERE token_hash = $1', [tokenHash])
    return null
  }
  // A password session doesn't outlive the policy that forbids it
  // (#36). Enabling "Require SSO" revokes these rows outright, and
  // this is the backstop for the sign-in that was already in flight
  // while the admin saved: its row landed after the revocation sweep,
  // and without this it would work for another 30 days.
  //
  // A NULL method is deliberately spared. That row predates schema
  // v42, so nobody knows how it signed in, and in an org that already
  // required SSO before the upgrade it may be the only way an unlinked
  // member can still reach Account settings and link their identity.
  // Killing it on sight would brick exactly the people #36 is about.
  // Saving governance again while the policy is on revokes it for
  // everyone who does have an SSO path; members without one keep
  // theirs until they link an identity.
  if (row.auth_method === 'password' && Boolean(row.sso_required)) {
    await db.run('DELETE FROM sessions WHERE token_hash = $1', [tokenHash])
    return null
  }
  return primarySessionUser(db, row.user_id)
}

export async function destroySession(db: Db, token: string): Promise<void> {
  if (!token) return
  await db.run('DELETE FROM sessions WHERE token_hash = $1', [hashSessionToken(token)])
}

/** Delete all sessions for a user (logout-everywhere helper). */
export async function destroyUserSessions(db: Db, userId: string): Promise<void> {
  await db.run('DELETE FROM sessions WHERE user_id = $1', [userId])
  await revokeUserApiTokens(db, userId)
}

/** Kill every personal API token of an account (password, recovery, email or TOTP change). */
export async function revokeUserApiTokens(db: Db, userId: string): Promise<void> {
  await db.run('UPDATE api_tokens SET revoked_at = $1 WHERE user_id = $2 AND revoked_at IS NULL', [
    nowIso(),
    userId,
  ])
}

/** Replace an account's password with a freshly salted scrypt hash. */
export async function setUserPassword(db: Db, userId: string, password: string): Promise<void> {
  await db.run('UPDATE users SET password_hash = $1 WHERE id = $2', [hashPassword(password), userId])
}

/**
 * Build a SessionUser from a user id, choosing their primary membership
 * (owner, then admin, then member). Returns null if the user has no org.
 */
export async function primarySessionUser(db: Db, userId: string): Promise<SessionUser | null> {
  const row = await db.get<PrimaryMembershipRow>(
    `SELECT u.id AS user_id, u.email, u.name, u.theme_mode, u.accent_color,
            o.id AS org_id, o.name AS org_name, o.slug AS org_slug,
            m.role AS role,
            EXISTS (SELECT 1 FROM instance_admins ia WHERE ia.user_id = u.id) AS instance_admin,
            EXISTS (SELECT 1 FROM workspaces w WHERE w.org_id = o.id) AS has_workspaces
       FROM users u
       JOIN memberships m ON m.user_id = u.id
       JOIN orgs o ON o.id = m.org_id
      WHERE u.id = $1
      ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
               o.created_at ASC,
               m.org_id ASC
      LIMIT 1`,
    [userId],
  )
  if (!row) return null
  const workspacesEnabled =
    ['1', 'true', 'yes', 'on'].includes(
      (process.env.MOREHELM_ENABLE_WORKSPACES ?? '').trim().toLowerCase(),
    ) || Boolean(row.has_workspaces)
  const themeMode =
    row.theme_mode === 'dark' || row.theme_mode === 'oled' || row.theme_mode === 'light'
      ? row.theme_mode
      : null
  const accentColor =
    typeof row.accent_color === 'string' && row.accent_color.trim().length > 0
      ? row.accent_color.trim()
      : null
  return {
    user: { id: row.user_id, email: row.email, name: row.name },
    org: { id: row.org_id, name: row.org_name, slug: row.org_slug },
    role: row.role,
    // Defensive: some drivers can surface EXISTS as 0/1 instead of a boolean.
    instanceAdmin: Boolean(row.instance_admin),
    ...(workspacesEnabled ? { workspacesEnabled: true } : {}),
    ...(themeMode || accentColor ? { appearance: { themeMode, accentColor } } : {}),
  }
}

/**
 * Org id of the user's primary membership (owner, then admin, then member), or
 * null when the user belongs to no org. Used to scope login-failure audit rows.
 */
export async function primaryOrgIdForUser(db: Db, userId: string): Promise<string | null> {
  const row = await db.get<{ org_id: string }>(
    `SELECT m.org_id AS org_id
       FROM memberships m
      WHERE m.user_id = $1
      ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
               m.org_id ASC
      LIMIT 1`,
    [userId],
  )
  return row?.org_id ?? null
}

async function uniqueOrgSlug(db: Db, name: string): Promise<string> {
  const base = slugify(name) || 'workspace'
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const suffix = randomBytes(3).toString('hex')
    const slug = `${base.slice(0, 40)}-${suffix}`
    const exists = await db.get('SELECT 1 AS x FROM orgs WHERE slug = $1', [slug])
    if (!exists) return slug
  }
  return `${base.slice(0, 20)}-${randomUUID()}`
}

function slugify(value: string): string {
  return trimChars(value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-'), '-').slice(0, 40)
}

/** Human-ish org name from a configured slug (`acme-corp` → `Acme corp`). */
function prettifySlug(slug: string): string {
  const words = slug
    .split(/[-_.\s]+/)
    .map((word) => word.trim())
    .filter((word) => word.length > 0)
  if (words.length === 0) return slug
  return words
    .map((word, index) => (index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word))
    .join(' ')
}
