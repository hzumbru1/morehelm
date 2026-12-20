/**
 * Email invitations (Settings → Members), without an email provider.
 *
 * An owner/admin creates an invite for an email + name + role. The invite
 * carries a single-use, expiring token:
 *
 * - the token is 32 random bytes (base64url); only its SHA-256 hash is stored
 *   (`org_invites.token_hash`), so a database read cannot redeem an invite;
 * - the token is returned to the admin exactly once, inside the invite link
 *   (`/#invite=<token>`); it is never logged, audited or returned again.
 *   The fragment is what makes "never logged" true rather than
 *   aspirational (#41): a browser doesn't send it, so neither the hub's
 *   request logger nor a proxy in front of it ever sees the token, and
 *   the logger redacts sensitive query parameters for the links issued
 *   before the move;
 * - the invite expires 7 days after creation (`INVITE_TTL_DAYS`) and becomes
 *   unusable once accepted (`used_at`).
 *
 * Accepting an invite (`POST /api/auth/invites/accept`, see routes/auth.ts)
 * creates the account (scrypt password, like self-registration) and the
 * membership in the invite's org, marks the invite used and signs the user in.
 * Invites bypass the closed-registration gate — that is their purpose: the
 * admin already vetted the address. A taken email is a `409`, and an unknown,
 * expired or already-used token is a `400` that does not say which.
 *
 * Email delivery is the configurable provider (see src/mailer.ts): when the
 * instance admin has saved an SMTP provider in Settings → Instance → Email,
 * or `SMTP_URL`/`SMTP_FROM` is set, the invite is emailed and the reply says
 * `emailSent: true`; otherwise the admin copies the link and shares it out
 * of band (`emailSent: false, mailerConfigured: false`). The link is always
 * returned as well, so email is never the only way in.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { Role, SessionUser } from '@overseeker/shared'
import type { Db } from './db.js'
import { newId, nowIso, withTransaction } from './db.js'
import {
  DuplicateEmailError,
  createSession,
  findUserByEmail,
  hashPassword,
  primarySessionUser,
} from './auth.js'
import { getOrgGovernancePolicy } from './org-governance.js'
import { ForbiddenError } from './tenancy.js'

/** How long an invite stays redeemable after creation, in whole days. */
export const INVITE_TTL_DAYS = 7

/** Entropy for the invite token (32 random bytes, base64url). */
export const INVITE_TOKEN_BYTES = 32

/** Invite lifetime in milliseconds (for expiry arithmetic). */
export const INVITE_TTL_MS = INVITE_TTL_DAYS * 24 * 60 * 60 * 1000

/** How an invite is shown to admins (never the token or its hash). */
export interface OrgInvite {
  id: string
  orgId: string
  email: string
  name: string
  role: Role
  expiresAt: string
  createdBy: string
  createdAt: string
  /** `pending`, `expired` or `used` (derived from `used_at`/`expires_at`). */
  status: 'pending' | 'expired' | 'used'
  usedAt: string | null
}

/** Raw `org_invites` row. */
export interface OrgInviteRow {
  id: string
  org_id: string
  email: string
  name: string
  role: Role
  token_hash: string
  expires_at: string
  created_by: string
  created_at: string
  used_at: string | null
}

/** Input for creating an invite (org always comes from the session). */
export interface CreateOrgInviteInput {
  orgId: string
  email: string
  name: string
  role: 'admin' | 'member'
  createdBy: string
}

/** Raised when an invite token cannot be redeemed (unknown/expired/used). */
export class InvalidInviteError extends Error {
  constructor(message = 'this invite link is invalid or expired') {
    super(message)
    this.name = 'InvalidInviteError'
  }
}

/** A fresh invite token (returned to the admin exactly once). */
export function generateInviteToken(): string {
  return randomBytes(INVITE_TOKEN_BYTES).toString('base64url')
}

/** SHA-256 hex of an invite token — this is what lands in `org_invites`. */
export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/**
 * Create an invite and return it together with the one-time token. The token
 * is the caller's responsibility from here on: store nothing, log nothing.
 */
export async function createOrgInvite(
  db: Db,
  input: CreateOrgInviteInput,
  now: number = Date.now(),
): Promise<{ invite: OrgInvite; token: string }> {
  const governance = await getOrgGovernancePolicy(db, input.orgId)
  if (governance.requireSsoLogin) {
    throw new ForbiddenError(
      'this workspace requires single sign-on (SSO); password invitations are disabled',
    )
  }
  const token = generateInviteToken()
  const createdAt = new Date(now).toISOString()
  const expiresAt = new Date(now + INVITE_TTL_MS).toISOString()
  const row: OrgInviteRow = {
    id: newId(),
    org_id: input.orgId,
    email: input.email.trim().toLowerCase(),
    name: input.name.trim(),
    role: input.role,
    token_hash: hashInviteToken(token),
    expires_at: expiresAt,
    created_by: input.createdBy,
    created_at: createdAt,
    used_at: null,
  }
  await db.run(
    `INSERT INTO org_invites
       (id, org_id, email, name, role, token_hash, expires_at, created_by, created_at, used_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      row.id,
      row.org_id,
      row.email,
      row.name,
      row.role,
      row.token_hash,
      row.expires_at,
      row.created_by,
      row.created_at,
      row.used_at,
    ],
  )
  return { invite: rowToInvite(row, now), token }
}

/** Every invite of an org, newest first (pending, expired and used). */
export async function listOrgInvites(db: Db, orgId: string, now: number = Date.now()): Promise<OrgInvite[]> {
  const rows = await db.all<OrgInviteRow>(
    `SELECT id, org_id, email, name, role, token_hash, expires_at, created_by, created_at, used_at
       FROM org_invites
      WHERE org_id = $1
      ORDER BY created_at DESC, id DESC`,
    [orgId],
  )
  return rows.map((row) => rowToInvite(row, now))
}

/**
 * Revoke (delete) an invite of an org. Returns false when the id is unknown
 * or belongs to another org, so the caller can answer `404` without leaking
 * which org owns it.
 */
export async function revokeOrgInvite(db: Db, orgId: string, inviteId: string): Promise<boolean> {
  const deleted = await db.run('DELETE FROM org_invites WHERE id = $1 AND org_id = $2', [
    inviteId,
    orgId,
  ])
  return deleted > 0
}

/**
 * Redeem an invite token: create the account + membership and mark the invite
 * used, all in one transaction, then open a session for the new user.
 *
 * The token lookup, expiry/used checks and the `used_at` write share the
 * transaction, so two concurrent accepts of the same link cannot both create
 * accounts. A taken email is a {@link DuplicateEmailError} (`409`); an
 * unknown, expired or already-used token is an {@link InvalidInviteError}
 * (`400`) that does not distinguish the cases.
 *
 * Returns the new session user plus a fresh (unhashed) session token.
 */
export async function acceptOrgInvite(
  db: Db,
  token: string,
  password: string,
): Promise<{ session: SessionUser; sessionToken: string }> {
  if (typeof token !== 'string' || token.length === 0) throw new InvalidInviteError()
  const tokenHash = hashInviteToken(token)

  const accepted = await withTransaction(db, async (tx) => {
    // Take the org row lock before the invite row, in the same order member
    // removal and role changes take them. On Postgres the creator check
    // below was otherwise a race: acceptance locked the invite and read a
    // creator who was still a manager, removal (holding the org lock)
    // deleted the membership and then blocked on the invite row, and when
    // acceptance committed the invite was used, so removal's unused-invite
    // delete skipped it — leaving the removed admin's alternate account in
    // the org. Serializing on the org makes acceptance and removal run one
    // after the other, so whichever goes second sees the other's result.
    // The unlocked peek only learns which org to lock; every field that
    // matters is re-read under both locks.
    const peek = await tx.get<{ org_id: string }>(
      'SELECT org_id FROM org_invites WHERE token_hash = $1',
      [tokenHash],
    )
    if (!peek) throw new InvalidInviteError()
    await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [peek.org_id])
    const row = await tx.get<OrgInviteRow>(
      `SELECT id, org_id, email, name, role, token_hash, expires_at, created_by, created_at, used_at
         FROM org_invites
        WHERE token_hash = $1 FOR UPDATE`,
      [tokenHash],
    )
    if (!row) throw new InvalidInviteError()
    if (row.used_at !== null) throw new InvalidInviteError()
    if (Date.parse(row.expires_at) <= Date.now()) throw new InvalidInviteError()

    // An invite is delegated manager authority, so it dies with that
    // authority (#55). Member removal already deletes the removed member's
    // unused invites; this check covers what deletion cannot — an invite
    // minted concurrently with the removal, and a creator who was demoted
    // to plain member (or removed before this check existed). The refusal
    // is the same indistinguishable invalid-link error, and the dead row is
    // deleted so it does not linger in Settings as if it were pending —
    // hence returning null rather than throwing, which would roll the
    // deletion back with the rest of this transaction.
    // FOR UPDATE because SCIM role changes don't take the org lock: a
    // demotion in flight either commits before this read or waits for it.
    const creator = await tx.get<{ role: Role }>(
      'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2 FOR UPDATE',
      [row.org_id, row.created_by],
    )
    if (!creator || (creator.role !== 'owner' && creator.role !== 'admin')) {
      await tx.run('DELETE FROM org_invites WHERE id = $1', [row.id])
      return null
    }

    const governance = await getOrgGovernancePolicy(tx, row.org_id)
    if (governance.requireSsoLogin) {
      throw new ForbiddenError(
        'this workspace requires single sign-on (SSO); password invitation acceptance is disabled',
      )
    }

    if (await findUserByEmail(tx, row.email)) throw new DuplicateEmailError(row.email)

    const now = nowIso()
    const userId = newId()
    await tx.run(
      'INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)',
      [userId, row.email, row.name, hashPassword(password), now],
    )
    await tx.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      row.org_id,
      userId,
      row.role,
    ])
    await tx.run('UPDATE org_invites SET used_at = $1 WHERE id = $2', [now, row.id])
    return { userId, orgId: row.org_id, email: row.email, name: row.name, role: row.role as Role }
  })
  if (!accepted) throw new InvalidInviteError()

  // Recompute the session view (org name/slug, instance-admin flag) instead of
  // trusting the invite row: the org may have been renamed since the invite
  // was created.
  const session = await primarySessionUser(db, accepted.userId)
  if (!session) throw new InvalidInviteError('could not open a session for the invited account')
  const sessionToken = await createSession(db, accepted.userId)
  return { session, sessionToken }
}

/**
 * Map a raw invite row onto the API shape. `status` is derived at read time
 * so an invite that passed its expiry reads as `expired` without a sweep.
 */
export function rowToInvite(row: OrgInviteRow, now: number = Date.now()): OrgInvite {
  const status =
    row.used_at !== null ? 'used' : Date.parse(row.expires_at) <= now ? 'expired' : 'pending'
  return {
    id: row.id,
    orgId: row.org_id,
    email: row.email,
    name: row.name,
    role: row.role,
    expiresAt: row.expires_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
    status,
    usedAt: row.used_at,
  }
}
