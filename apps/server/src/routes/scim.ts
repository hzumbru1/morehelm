/**
 * SCIM 2.0 Provisioning & Deprovisioning routes (schema v37/v40).
 *
 * Admin management routes (session-authenticated, org owners/admins only):
 *   GET    /api/org/scim/tokens
 *   POST   /api/org/scim/tokens
 *   DELETE /api/org/scim/tokens/:id
 *   GET    /api/org/scim/groups
 *   PATCH  /api/org/scim/groups/:id
 *
 * SCIM 2.0 RFC 7643 / RFC 7644 routes (Bearer token auth, org-scoped):
 *   GET    /api/scim/v2/ServiceProviderConfig
 *   GET    /api/scim/v2/ResourceTypes
 *   GET    /api/scim/v2/Schemas
 *   GET    /api/scim/v2/Users
 *   GET    /api/scim/v2/Users/:id
 *   POST   /api/scim/v2/Users
 *   PUT    /api/scim/v2/Users/:id
 *   PATCH  /api/scim/v2/Users/:id
 *   DELETE /api/scim/v2/Users/:id
 *   GET    /api/scim/v2/Groups
 *   GET    /api/scim/v2/Groups/:id
 *   POST   /api/scim/v2/Groups
 *   PUT    /api/scim/v2/Groups/:id
 *   PATCH  /api/scim/v2/Groups/:id
 *   DELETE /api/scim/v2/Groups/:id
 */
import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import { newId, nowIso, withTransaction } from '../db.js'
import { getEffectivePublicUrl } from '../public-url.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { SSO_ONLY_PASSWORD_HASH, destroyUserSessions } from '../auth.js'
import { isSsoOnlyPasswordHash } from '../account-recovery.js'
import { enforceAdminReauthRateLimit, requireFreshReauthentication } from '../fresh-reauth.js'
import { deleteOidcTotpChallenges } from '../totp.js'
import {
  cleanupOrgMemberData,
  offboardLiveMemberWork,
  offboardingAuditCounts,
  revokeSessionsIfNoRemainingMemberships,
  teardownOffboardedOwnedDeviceWork,
  type MemberOffboardingDeps,
} from '../member-cleanup.js'
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
  requireSession,
  sendError,
} from '../tenancy.js'
import {
  SCIM_CONTENT_TYPE,
  SCIM_ERROR_SCHEMA,
  SCIM_GROUP_SCHEMA,
  SCIM_LIST_SCHEMA,
  SCIM_RESOURCE_TYPE_SCHEMA,
  SCIM_SPC_SCHEMA,
  SCIM_USER_SCHEMA,
  authenticateScimBearer,
  clearAdminMappedGroupMemberships,
  createScimToken,
  formatScimGroup,
  formatScimUser,
  listOrgScimGroups,
  parseScimBoolean,
  parseScimEqFilter,
  reconcileScimRolesForUsers,
  rowToScimTokenSummary,
  type ScimGroupMemberRow,
  type ScimGroupRow,
  type ScimTokenRow,
  type ScimUserRow,
} from '../scim.js'
import { ssoPathBlockedForUser } from '../sso-readiness.js'

const MAX_TOKEN_NAME_LENGTH = 100
const MAX_DISPLAY_NAME_LENGTH = 120
const MAX_EMAIL_LENGTH = 254
const MAX_SCIM_PATCH_OPERATIONS = 100
const MAX_SCIM_GROUP_MEMBERS_PER_REQUEST = 1000
/**
 * How many distinct users one request may touch, however it touches
 * them (#67). Capping the member entries in the body wasn't enough:
 * replacing or wiping a group, deleting one, or mapping one to a role
 * all affect whoever is already in it, and a group built up a thousand
 * at a time has no ceiling of its own. Twice the entry cap, so a
 * legitimate full replace of a maximum-size group — a thousand leaving
 * and a thousand different people arriving — still fits in one request.
 */
const MAX_SCIM_AFFECTED_USERS_PER_REQUEST = 2000

function tooManyAffectedUsers(count: number): string {
  return (
    `This request would affect ${count} users (max ${MAX_SCIM_AFFECTED_USERS_PER_REQUEST}); ` +
    'split the group change into smaller batches'
  )
}

interface ScimUserRowWithMembership extends ScimUserRow {
  has_membership: boolean | number
}

class ScimTxError extends Error {
  constructor(
    readonly statusCode: number,
    readonly detail: string,
    readonly scimType?: string,
  ) {
    super(detail)
    this.name = 'ScimTxError'
  }
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function isAdminRole(role: string): boolean {
  return role === 'owner' || role === 'admin'
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === '23505'
  )
}

async function isInstanceAdmin(db: Db, userId: string): Promise<boolean> {
  const row = await db.get<{ x: number }>(
    'SELECT 1 AS x FROM instance_admins WHERE user_id = $1',
    [userId],
  )
  return Boolean(row)
}

function scimBaseUrl(request: FastifyRequest): string {
  const configured = getEffectivePublicUrl(process.env) ?? ''
  if (configured) {
    try {
      const parsed = new URL(configured)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return `${parsed.origin}/api/scim/v2`
      }
    } catch {
      // Fall through to request-derived host/protocol if PUBLIC_URL is malformed.
    }
  }
  const proto = request.protocol || 'http'
  const host = request.headers.host || 'localhost'
  return `${proto}://${host}/api/scim/v2`
}

function sendScimJson(reply: FastifyReply, statusCode: number, body: unknown) {
  return reply.code(statusCode).header('content-type', SCIM_CONTENT_TYPE).send(body)
}

function sendScimError(
  reply: FastifyReply,
  statusCode: number,
  detail: string,
  scimType?: string,
) {
  return sendScimJson(reply, statusCode, {
    schemas: [SCIM_ERROR_SCHEMA],
    status: String(statusCode),
    detail,
    ...(scimType ? { scimType } : {}),
  })
}

async function requireScimAuth(
  db: Db,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<{ orgId: string; tokenId: string } | null> {
  const auth = await authenticateScimBearer(db, request.headers.authorization)
  if (!auth) {
    void sendScimError(reply, 401, 'Invalid or missing SCIM bearer token')
    return null
  }
  return auth
}

function extractEmailFromScimUser(body: Record<string, unknown>): string | null {
  if (typeof body.userName === 'string' && body.userName.includes('@')) {
    return normalizeEmail(body.userName)
  }
  if (Array.isArray(body.emails)) {
    const primary = body.emails.find(
      (e) =>
        e &&
        typeof e === 'object' &&
        (e as Record<string, unknown>).primary === true &&
        typeof (e as Record<string, unknown>).value === 'string',
    ) as Record<string, unknown> | undefined
    if (primary && typeof primary.value === 'string' && primary.value.trim()) {
      return normalizeEmail(primary.value)
    }
    const first = body.emails.find(
      (e) => e && typeof e === 'object' && typeof (e as Record<string, unknown>).value === 'string',
    ) as Record<string, unknown> | undefined
    if (first && typeof first.value === 'string' && first.value.trim()) {
      return normalizeEmail(first.value)
    }
  }
  if (typeof body.userName === 'string' && body.userName.trim()) {
    return normalizeEmail(body.userName)
  }
  return null
}

function extractNameFromScimUser(body: Record<string, unknown>, fallbackEmail: string): string {
  if (typeof body.displayName === 'string' && body.displayName.trim()) {
    return body.displayName.trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
  }
  const nameObj = asRecord(body.name)
  if (typeof nameObj.formatted === 'string' && nameObj.formatted.trim()) {
    return nameObj.formatted.trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
  }
  const given = typeof nameObj.givenName === 'string' ? nameObj.givenName.trim() : ''
  const family = typeof nameObj.familyName === 'string' ? nameObj.familyName.trim() : ''
  const combined = `${given} ${family}`.trim()
  if (combined) return combined.slice(0, MAX_DISPLAY_NAME_LENGTH)
  return fallbackEmail.split('@')[0]?.slice(0, MAX_DISPLAY_NAME_LENGTH) || 'User'
}

/**
 * Extract the highest-precedence recognized MoreHelm role from a SCIM `roles`
 * value (`owner` > `admin` > `member`), or `null` when absent/unrecognized.
 */
function extractRoleFromScimRoles(rawRoles: unknown): 'owner' | 'admin' | 'member' | null {
  // An explicitly empty list is the IdP saying this user holds no
  // elevated role, which in a one-role model is `member` (#67). It
  // used to read as "no opinion", so clearing roles in the IdP left an
  // admin an admin. An absent attribute is still no opinion.
  if (Array.isArray(rawRoles) && rawRoles.length === 0) return 'member'
  const items = Array.isArray(rawRoles) ? rawRoles : rawRoles !== undefined && rawRoles !== null ? [rawRoles] : []
  let found: 'owner' | 'admin' | 'member' | null = null
  for (const item of items) {
    const val =
      typeof item === 'string'
        ? item
        : item && typeof item === 'object' && typeof (item as Record<string, unknown>).value === 'string'
          ? String((item as Record<string, unknown>).value)
          : ''
    const lower = val.trim().toLowerCase()
    if (lower === 'owner') return 'owner'
    if (lower === 'admin') found = 'admin'
    else if (lower === 'member' && found === null) found = 'member'
  }
  return found
}

function extractRoleFromScimUser(body: Record<string, unknown>): 'owner' | 'admin' | 'member' | null {
  return extractRoleFromScimRoles(body.roles)
}

/**
 * Only treat `userName`, `emails.value`, `emails[type eq "work"].value`, or
 * `emails[primary eq true].value` as primary email mutations in PATCH (NEW-25).
 */
function isPrimaryScimEmailPatchPath(rawPath: string): boolean {
  const trimmed = rawPath.trim()
  const lower = trimmed.toLowerCase()
  if (lower === 'username' || lower === 'emails.value') return true
  return /^emails\[(?:type\s+eq\s+"work"|primary\s+eq\s+true)\]\.value$/i.test(trimmed)
}

/**
 * Fetch an active org member OR a soft-deactivated (`deleted_at IS NULL`)
 * SCIM-linked user for `orgId` (#8). Hard-deleted rows (`deleted_at IS NOT NULL`)
 * and users from other orgs return `undefined` (404).
 */
async function fetchScimUserRow(
  db: Db,
  orgId: string,
  userId: string,
): Promise<ScimUserRowWithMembership | undefined> {
  return db.get<ScimUserRowWithMembership>(
    `SELECT u.id AS user_id, u.email, u.name,
            COALESCE(m.role, 'member') AS role,
            u.created_at,
            l.external_id,
            CASE WHEN m.user_id IS NULL THEN 0 ELSE COALESCE(l.active, 1) END AS active,
            l.updated_at AS link_updated_at,
            (m.user_id IS NOT NULL) AS has_membership
       FROM users u
       LEFT JOIN memberships m ON m.org_id = $1 AND m.user_id = u.id
       LEFT JOIN scim_user_links l ON l.org_id = $1 AND l.user_id = u.id
      WHERE u.id = $2
        AND (m.user_id IS NOT NULL OR (l.user_id IS NOT NULL AND l.deleted_at IS NULL))`,
    [orgId, userId],
  )
}

async function fetchScimGroupMembers(
  db: Db,
  orgId: string,
  groupId: string,
): Promise<ScimGroupMemberRow[]> {
  return db.all<ScimGroupMemberRow>(
    `SELECT gm.user_id, u.email, u.name
       FROM scim_group_members gm
       JOIN memberships m ON m.org_id = gm.org_id AND m.user_id = gm.user_id
       JOIN users u ON u.id = gm.user_id
      WHERE gm.org_id = $1 AND gm.group_id = $2
      ORDER BY LOWER(u.email) ASC`,
    [orgId, groupId],
  )
}

function countRawMemberEntries(value: unknown): number {
  if (Array.isArray(value)) return value.length
  if (value !== undefined && value !== null) return 1
  return 0
}

function extractMemberIds(members: unknown): string[] {
  if (!Array.isArray(members)) return []
  const ids: string[] = []
  for (const item of members) {
    if (typeof item === 'string' && item.trim()) {
      ids.push(item.trim())
    } else if (item && typeof item === 'object') {
      const val = (item as Record<string, unknown>).value
      if (typeof val === 'string' && val.trim()) ids.push(val.trim())
    }
  }
  return Array.from(new Set(ids))
}

/** Batch-verify candidate member IDs against `memberships` in a single query (#21). */
async function filterOrgMemberIds(
  tx: Db,
  orgId: string,
  candidateIds: readonly string[],
): Promise<string[]> {
  if (candidateIds.length === 0) return []
  const rows = await tx.all<{ user_id: string }>(
    'SELECT user_id FROM memberships WHERE org_id = $1 AND user_id = ANY($2)',
    [orgId, [...candidateIds]],
  )
  return rows.map((r) => r.user_id)
}

/**
 * Evaluate a SCIM User.roles update (#22 — demotion-only):
 * - Unchanged or omitted role: no-op (`null`).
 * - Modifying an `owner`: `409`.
 * - Promoting to `admin` or `owner`: `400` (`scimType: 'mutability'`).
 * - Demoting `admin` -> `member`: allowed (`'member'`).
 */
function resolveScimUserRoleMutation(
  existingRole: string,
  requestedRole: 'owner' | 'admin' | 'member' | null,
):
  | { ok: true; nextRole: 'member' | null }
  | { ok: false; status: number; detail: string; scimType?: string } {
  if (requestedRole === null || requestedRole === existingRole) {
    return { ok: true, nextRole: null }
  }
  if (existingRole === 'owner') {
    return { ok: false, status: 409, detail: 'Cannot modify workspace owner role via SCIM' }
  }
  if (requestedRole === 'admin' || requestedRole === 'owner') {
    return {
      ok: false,
      status: 400,
      detail:
        'Admin promotion via SCIM User.roles is not permitted; use an admin-mapped SCIM group or Settings -> Members',
      scimType: 'mutability',
    }
  }
  // existingRole === 'admin' && requestedRole === 'member'
  return { ok: true, nextRole: 'member' }
}

/**
 * The one transaction behind SCIM User PUT and PATCH, so the two verbs can
 * never drift apart on what a bearer token may do to an account. Everything
 * is re-read under the user row lock; the snapshot the route took earlier
 * only shaped the request.
 *
 * The email rule is the load-bearing one. `users.email` is not a profile
 * field here — it is the login name and the only address an email-only
 * account recovery (#35) will go to — so rewriting it is how a token holder
 * would turn "can start a recovery" into "becomes the member": point the
 * email at themselves, start the recovery, collect the link. SCIM may
 * therefore change the email only of an account it manages end to end and
 * that holds no local credential a recovery could be aimed at:
 *
 *   - SCIM created the account in this org, which the link's
 *     `provenance` records and nothing else can manufacture. A link's
 *     mere existence was the old test, and it wasn't one: manual
 *     removal writes an inactive link so a later POST can reactivate
 *     the same person (#67), and this very update writes one for a
 *     current member it first touches, so a token needed only one
 *     harmless request -- or somebody else's removal -- before the
 *     email rewrite. Reactivating, syncing and deprovisioning all
 *     leave provenance exactly as they found it, and rows written
 *     before the column existed don't pass, because a fabricated link
 *     and a real one can't be told apart in them, and
 *   - the account is SSO-only — no hub password, and no recovery already
 *     pending, since that marker isn't the SSO one — and
 *   - no authenticator is enabled (an SSO account's TOTP reset is
 *     email-only, so a TOTP is exactly what would make the new address
 *     worth stealing), and
 *   - the account is neither an owner of this org nor an instance admin,
 *     and belongs to no other org (the multi-org check above).
 *
 * A legitimate IdP rename still works for the accounts an IdP actually
 * owns: provisioned through SCIM, signing in through SSO, with the IdP
 * holding the second factor too. Anyone who set a hub password or enrolled
 * a local authenticator keeps their email until they or an administrator
 * change it in the hub, and the IdP gets a 409 it can surface instead of a
 * silent divergence. An email change that does go through revokes sessions
 * and kills pending recoveries and OIDC challenges in the same transaction,
 * and the caller audits the old and new addresses.
 *
 * Instance admins are out of reach for the rest of the update as well: a
 * token can neither demote one through `roles` nor reactivate one who was
 * removed, which would hand back the membership instance access needs.
 * Deprovisioning already refused them; these were the open doors beside it.
 */
async function applyScimUserUpdate(
  db: Db,
  input: {
    orgId: string
    userId: string
    email: string
    name: string
    externalId: string | null
    requestedRole: 'owner' | 'admin' | 'member' | null
  },
): Promise<{
  wasInactive: boolean
  roleChanged: { from: string; to: string } | null
  emailChanged: { from: string; to: string } | null
  clearedAdminGroups: number
}> {
  const { orgId, userId: id, email, name, externalId, requestedRole } = input
  const now = nowIso()
  return withTransaction(db, async (tx) => {
    // The org row first, the lock governance, invites, member removal
    // and SCIM group writes all take. Reactivation asks whether this
    // account would be bricked in an SSO-only workspace, and without
    // the lock that answer and the membership insert were two moments:
    // an admin could enable the policy -- readiness having seen a
    // member list this person wasn't on -- while the IdP put a
    // password account with no identity straight into it.
    await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [orgId])
    const user = await tx.get<{ email: string; name: string; password_hash: string }>(
      'SELECT email, name, password_hash FROM users WHERE id = $1 FOR UPDATE',
      [id],
    )
    if (!user) throw new ScimTxError(404, 'User not found')
    const membership = await tx.get<{ role: string }>(
      'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2 FOR UPDATE',
      [orgId, id],
    )
    const link = await tx.get<{ deleted_at: string | null; provenance: string | null }>(
      'SELECT deleted_at, provenance FROM scim_user_links WHERE org_id = $1 AND user_id = $2',
      [orgId, id],
    )
    if (!membership && (!link || link.deleted_at !== null)) {
      throw new ScimTxError(404, 'User not found')
    }
    const wasInactive = !membership
    // Reactivating somebody into an SSO-only workspace they have no
    // identity for produces a member who can neither sign in nor reach
    // the link flow (#36). The IdP gets a refusal it can surface
    // instead, and an admin can sort the identity out first.
    if (wasInactive && (await ssoPathBlockedForUser(tx, orgId, id))) {
      throw new ScimTxError(
        409,
        'This workspace requires single sign-on and this account has no linked identity for it; an administrator must link or recreate the account before SCIM can reactivate it',
        'mutability',
      )
    }
    const instanceAdmin = await isInstanceAdmin(tx, id)
    if (wasInactive && instanceAdmin) {
      throw new ScimTxError(
        403,
        'Cannot reactivate an instance admin via SCIM; an instance admin must restore that membership in Settings',
      )
    }

    const existingRole = membership?.role ?? 'member'
    const roleCheck = resolveScimUserRoleMutation(existingRole, requestedRole)
    if (!roleCheck.ok) {
      throw new ScimTxError(roleCheck.status, roleCheck.detail, roleCheck.scimType)
    }
    if (instanceAdmin && roleCheck.nextRole !== null) {
      throw new ScimTxError(
        403,
        'Cannot modify the role of an instance admin via SCIM; only an instance admin can change that seat in Settings',
      )
    }

    const otherOrgMembership = await tx.get<{ org_id: string }>(
      'SELECT org_id FROM memberships WHERE user_id = $1 AND org_id <> $2 LIMIT 1',
      [id, orgId],
    )
    if (otherOrgMembership && (email !== user.email || name !== user.name)) {
      throw new ScimTxError(
        409,
        'Cannot overwrite global email or name for a user belonging to multiple workspaces',
      )
    }

    let emailChanged: { from: string; to: string } | null = null
    if (email !== user.email) {
      if (instanceAdmin) {
        throw new ScimTxError(403, 'Cannot modify email address of an instance admin via SCIM')
      }
      if (existingRole === 'owner' && membership) {
        throw new ScimTxError(409, 'Cannot modify email address of a workspace owner via SCIM')
      }
      if (link?.provenance !== 'scim_provisioned') {
        // No link, a 'former_member' link manual removal wrote, a
        // 'scim_linked' one an earlier update wrote, or a row older
        // than provenance: none of them prove the IdP owns this
        // account, so none of them may move its recovery address.
        throw new ScimTxError(
          409,
          'SCIM did not provision this account in this workspace, so it cannot change the login and recovery email; change it in the hub instead',
          'mutability',
        )
      }
      if (!isSsoOnlyPasswordHash(user.password_hash)) {
        throw new ScimTxError(
          409,
          'This account has a hub password, so SCIM cannot change its login and recovery email; change it in the hub instead',
          'mutability',
        )
      }
      const totp = await tx.get(
        'SELECT 1 AS x FROM user_totp WHERE user_id = $1 AND enabled <> 0',
        [id],
      )
      if (totp) {
        throw new ScimTxError(
          409,
          'This account has a hub authenticator, so SCIM cannot change its login and recovery email; change it in the hub instead',
          'mutability',
        )
      }
      const collision = await tx.get<{ id: string }>(
        'SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id <> $2',
        [email, id],
      )
      if (collision) {
        throw new ScimTxError(409, 'Email address is already in use', 'uniqueness')
      }
      emailChanged = { from: user.email, to: email }
    }

    await tx.run('UPDATE users SET email = $1, name = $2 WHERE id = $3', [email, name, id])
    if (emailChanged) {
      // The address every credential was issued against just changed, so
      // nothing issued against the old one may survive it.
      await destroyUserSessions(tx, id)
      await tx.run('DELETE FROM account_recoveries WHERE user_id = $1', [id])
      await deleteOidcTotpChallenges(tx, id)
    }
    let clearedAdminGroups = 0
    if (wasInactive) {
      await tx.run(
        `INSERT INTO memberships (org_id, user_id, role)
         VALUES ($1, $2, 'member')
         ON CONFLICT (org_id, user_id) DO NOTHING`,
        [orgId, id],
      )
    } else if (requestedRole === 'member') {
      // An explicit demotion, and it has to stick (#38). Leaving the
      // admin-mapped membership in place meant the next group touch —
      // any group, however unrelated — promoted them straight back, so
      // the IdP's own demotion looked like it never happened. This runs
      // even when they're already a plain member, because a member
      // still sitting in a mapped group is that same promotion waiting
      // for a trigger. If the IdP syncs the group again it re-adds
      // them, which is its latest word rather than an accident.
      clearedAdminGroups = await clearAdminMappedGroupMemberships(tx, orgId, id)
      if (roleCheck.nextRole !== null) {
        await tx.run(
          "UPDATE memberships SET role = $1, role_source = 'manual' WHERE org_id = $2 AND user_id = $3",
          [roleCheck.nextRole, orgId, id],
        )
      }
    }
    // An update that first touches a current member records the
    // IdP's external id, and that's all it records: 'scim_linked'
    // never becomes 'scim_provisioned', however many syncs follow.
    await tx.run(
      `INSERT INTO scim_user_links (org_id, user_id, external_id, active, deleted_at, updated_at, provenance)
       VALUES ($1, $2, $3, 1, NULL, $4, 'scim_linked')
       ON CONFLICT (org_id, user_id) DO UPDATE
         SET external_id = EXCLUDED.external_id,
             active = 1,
             deleted_at = NULL,
             updated_at = EXCLUDED.updated_at`,
      [orgId, id, externalId, now],
    )
    return {
      wasInactive,
      roleChanged:
        !wasInactive && roleCheck.nextRole !== null
          ? { from: existingRole, to: roleCheck.nextRole }
          : null,
      emailChanged,
      clearedAdminGroups,
    }
  })
}

async function deprovisionScimUser(
  db: Db,
  orgId: string,
  userId: string,
  ip: string | null,
  reason: 'delete' | 'deactivate',
  offboarding: MemberOffboardingDeps = {},
): Promise<{ ok: true } | { ok: false; status: number; detail: string }> {
  const now = nowIso()
  const deletedAt = reason === 'delete' ? now : null
  const txResult = await withTransaction(db, async (tx) => {
    // Serialize with concurrent membership/owner changes (NEW-20).
    await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [orgId])
    // The member routes' protections apply here too (#40), and a SCIM token
    // clears none of them: it is neither a workspace owner nor an instance
    // admin. Checking only the sole owner let a leaked token deprovision an
    // owner of a two-owner org, or the instance admin, together with their
    // credentials, memories, shares and scheduled work. Those seats are
    // removed by a person holding the matching authority in Settings, never
    // by the IdP — so an IdP that tries gets a refusal it can surface,
    // instead of the hub quietly losing an administrator. The instance-admin
    // check runs even with no membership in this org: cleanup would still
    // wipe that account's org-scoped rows.
    const membership = await tx.get<{ role: string }>(
      'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
      [orgId, userId],
    )
    if (membership?.role === 'owner') {
      return {
        ok: false as const,
        status: 409,
        detail:
          'Cannot deprovision a workspace owner via SCIM; transfer or remove the owner seat in Settings first',
      }
    }
    if (await isInstanceAdmin(tx, userId)) {
      return {
        ok: false as const,
        status: 403,
        detail:
          'Cannot deprovision an instance admin via SCIM; an instance admin must remove that seat in Settings first',
      }
    }
    const cleanup = await cleanupOrgMemberData(tx, orgId, userId, now)
    await tx.run(
      `INSERT INTO scim_user_links (org_id, user_id, external_id, active, deleted_at, updated_at, provenance)
       VALUES ($1, $2, NULL, 0, $3, $4, 'former_member')
       ON CONFLICT (org_id, user_id) DO UPDATE
         SET active = 0,
             deleted_at = CASE WHEN $3 IS NOT NULL THEN $3 ELSE scim_user_links.deleted_at END,
             updated_at = EXCLUDED.updated_at`,
      [orgId, userId, deletedAt, now],
    )
    return { ok: true as const, cleanup }
  })
  if (!txResult.ok) return txResult

  // Committed, so now cancel live work (#56) — the same shared hook manual
  // removal uses. Never before the transaction: a deprovision the
  // protections above refuse must not kill an owner's runs on its way out.
  const liveWork = await offboardLiveMemberWork(offboarding, orgId, userId)
  await teardownOffboardedOwnedDeviceWork(db, offboarding, orgId, txResult.cleanup)

  // Immediately invalidate all active sessions if the user no longer belongs
  // to any other org (prevents cross-org session DoS on multi-org accounts).
  await revokeSessionsIfNoRemainingMemberships(db, userId)
  await writeAudit(db, {
    orgId,
    actorUserId: null,
    action: AUDIT_ACTIONS.scimUserDeprovision,
    targetType: 'user',
    targetId: userId,
    metadata: { reason, ...offboardingAuditCounts(txResult.cleanup, liveWork) },
    ip,
  })
  return { ok: true }
}

export function registerScimRoutes(
  app: FastifyInstance,
  db: Db,
  offboarding: MemberOffboardingDeps = {},
): void {
  // Accept RFC 7644 `application/scim+json` payloads alongside `application/json`.
  app.addContentTypeParser(
    'application/scim+json',
    { parseAs: 'string' },
    (_request, body, done) => {
      try {
        const text = typeof body === 'string' ? body.trim() : ''
        done(null, text ? JSON.parse(text) : {})
      } catch (err) {
        done(err instanceof Error ? err : new Error('Invalid SCIM JSON payload'))
      }
    },
  )

  /* ---------------------------------------------- Org Admin SCIM API ---- */

  app.get('/api/org/scim/tokens', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (!isAdminRole(session.role)) {
        throw new ForbiddenError('only workspace owners and admins can manage SCIM tokens')
      }
      const rows = await db.all<ScimTokenRow>(
        `SELECT id, org_id, name, token_prefix, token_hash, created_by, created_at, last_used_at, revoked_at
           FROM scim_tokens
          WHERE org_id = $1
          ORDER BY created_at DESC`,
        [session.org.id],
      )
      return reply.send({
        endpointUrl: scimBaseUrl(request),
        tokens: rows.map(rowToScimTokenSummary),
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/org/scim/tokens', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (!isAdminRole(session.role)) {
        throw new ForbiddenError('only workspace owners and admins can create SCIM tokens')
      }
      const body = asRecord(request.body)
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      if (!name || name.length > MAX_TOKEN_NAME_LENGTH) {
        throw new BadRequestError(`name must be 1–${MAX_TOKEN_NAME_LENGTH} characters`)
      }
      // A SCIM token can provision and deprovision people, so a session
      // cookie alone — up to 30 days old, possibly hijacked — must not be
      // enough to mint one. Same fresh re-authentication as backups, and
      // rate-limited before any credential is checked.
      if (enforceAdminReauthRateLimit(request, reply, session.user.id)) return reply
      await requireFreshReauthentication(db, request, session.user.id, {
        password: body.password,
        totpCode: body.totpCode,
      })
      const created = await createScimToken(db, {
        orgId: session.org.id,
        name,
        createdBy: session.user.id,
      })
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.scimTokenCreate,
        targetType: 'scim_token',
        targetId: created.token.id,
        metadata: { name, tokenPrefix: created.token.tokenPrefix },
        ip: clientIp(request),
      })
      return reply.code(201).send(created)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete('/api/org/scim/tokens/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (!isAdminRole(session.role)) {
        throw new ForbiddenError('only workspace owners and admins can revoke SCIM tokens')
      }
      const { id } = request.params as { id: string }
      const existing = await db.get<Pick<ScimTokenRow, 'id' | 'name' | 'revoked_at'>>(
        'SELECT id, name, revoked_at FROM scim_tokens WHERE id = $1 AND org_id = $2',
        [id, session.org.id],
      )
      if (!existing) throw new NotFoundError('SCIM token not found')
      if (!existing.revoked_at) {
        await db.run('UPDATE scim_tokens SET revoked_at = $1 WHERE id = $2 AND org_id = $3', [
          nowIso(),
          id,
          session.org.id,
        ])
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.scimTokenRevoke,
          targetType: 'scim_token',
          targetId: id,
          metadata: { name: existing.name },
          ip: clientIp(request),
        })
      }
      return reply.send({ ok: true })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/org/scim/groups', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (!isAdminRole(session.role)) {
        throw new ForbiddenError('only workspace owners and admins can view SCIM groups')
      }
      const groups = await listOrgScimGroups(db, session.org.id)
      return reply.send({ groups })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.patch('/api/org/scim/groups/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (!isAdminRole(session.role)) {
        throw new ForbiddenError('only workspace owners and admins can configure SCIM groups')
      }
      const { id } = request.params as { id: string }
      const group = await db.get<ScimGroupRow>(
        'SELECT * FROM scim_groups WHERE id = $1 AND org_id = $2',
        [id, session.org.id],
      )
      if (!group) throw new NotFoundError('SCIM group not found')

      const body = asRecord(request.body)
      const rawRole = body.mappedRole
      let mappedRole: 'admin' | 'member' | null = null
      if (rawRole === null || rawRole === '') {
        mappedRole = null
      } else if (rawRole === 'admin' || rawRole === 'member') {
        mappedRole = rawRole
      } else {
        throw new BadRequestError('mappedRole must be "admin", "member", or null')
      }

      // One transaction under the org lock, reconciliation included.
      // The affected set used to be a snapshot taken before the write
      // and the roles were fixed up afterwards, which left two ways
      // to keep an admin seat nobody meant to keep: somebody the IdP
      // added to the group between the snapshot and the update wasn't
      // in the set, so unmapping never demoted them, and a crash
      // between the commit and the reconciliation left the mapping
      // changed with no retry anywhere. The cap is counted in here
      // for the same reason — a ceiling checked against a stale count
      // isn't a ceiling.
      //
      // Mapping a group touches everybody in it, however the group got
      // that big, so it carries the same ceiling as a SCIM group write
      // (#67). Unmapping the last admin group still demotes the seats
      // it granted (NEW-8), and provenance means that's now simply
      // what reconciliation does — a SCIM-granted seat with no mapped
      // membership left is over, while a manual admin in the same
      // group keeps theirs (#38).
      await withTransaction(db, async (tx) => {
        await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [session.org.id])
        const current = await tx.get<ScimGroupRow>(
          'SELECT * FROM scim_groups WHERE id = $1 AND org_id = $2',
          [id, session.org.id],
        )
        if (!current) throw new NotFoundError('SCIM group not found')
        const members = await tx.all<{ user_id: string }>(
          'SELECT user_id FROM scim_group_members WHERE org_id = $1 AND group_id = $2',
          [session.org.id, id],
        )
        if (members.length > MAX_SCIM_AFFECTED_USERS_PER_REQUEST) {
          throw new BadRequestError(tooManyAffectedUsers(members.length))
        }
        await tx.run(
          'UPDATE scim_groups SET mapped_role = $1, updated_at = $2 WHERE id = $3 AND org_id = $4',
          [mappedRole, nowIso(), id, session.org.id],
        )
        await reconcileScimRolesForUsers(
          tx,
          session.org.id,
          members.map((m) => m.user_id),
        )
      })

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.scimGroupUpdate,
        targetType: 'scim_group',
        targetId: id,
        metadata: { mappedRole },
        ip: clientIp(request),
      })

      const groups = await listOrgScimGroups(db, session.org.id)
      const updated = groups.find((g) => g.id === id)
      return reply.send({ group: updated })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /* -------------------------------------- SCIM 2.0 Discovery Endpoints -- */

  app.get('/api/scim/v2/ServiceProviderConfig', async (request, reply) => {
    const auth = await requireScimAuth(db, request, reply)
    if (!auth) return
    const base = scimBaseUrl(request)
    return sendScimJson(reply, 200, {
      schemas: [SCIM_SPC_SCHEMA],
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: 200 },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [
        {
          type: 'oauthbearertoken',
          name: 'OAuth Bearer Token',
          description: 'Authentication using a workspace SCIM 2.0 Bearer token.',
          primary: true,
        },
      ],
      meta: {
        resourceType: 'ServiceProviderConfig',
        location: `${base}/ServiceProviderConfig`,
      },
    })
  })

  app.get('/api/scim/v2/ResourceTypes', async (request, reply) => {
    const auth = await requireScimAuth(db, request, reply)
    if (!auth) return
    const base = scimBaseUrl(request)
    const resources = [
      {
        schemas: [SCIM_RESOURCE_TYPE_SCHEMA],
        id: 'User',
        name: 'User',
        endpoint: '/Users',
        schema: SCIM_USER_SCHEMA,
        meta: { resourceType: 'ResourceType', location: `${base}/ResourceTypes/User` },
      },
      {
        schemas: [SCIM_RESOURCE_TYPE_SCHEMA],
        id: 'Group',
        name: 'Group',
        endpoint: '/Groups',
        schema: SCIM_GROUP_SCHEMA,
        meta: { resourceType: 'ResourceType', location: `${base}/ResourceTypes/Group` },
      },
    ]
    return sendScimJson(reply, 200, {
      schemas: [SCIM_LIST_SCHEMA],
      totalResults: resources.length,
      startIndex: 1,
      itemsPerPage: resources.length,
      Resources: resources,
    })
  })

  app.get('/api/scim/v2/Schemas', async (request, reply) => {
    const auth = await requireScimAuth(db, request, reply)
    if (!auth) return
    const resources = [
      { id: SCIM_USER_SCHEMA, name: 'User', description: 'SCIM 2.0 User Account' },
      { id: SCIM_GROUP_SCHEMA, name: 'Group', description: 'SCIM 2.0 Group' },
    ]
    return sendScimJson(reply, 200, {
      schemas: [SCIM_LIST_SCHEMA],
      totalResults: resources.length,
      startIndex: 1,
      itemsPerPage: resources.length,
      Resources: resources,
    })
  })

  /* -------------------------------------------- SCIM 2.0 Users Routes --- */

  app.get('/api/scim/v2/Users', async (request, reply) => {
    const auth = await requireScimAuth(db, request, reply)
    if (!auth) return
    const query = request.query as { filter?: string; startIndex?: string; count?: string }
    const startIndex = Math.max(1, Number.parseInt(query.startIndex ?? '1', 10) || 1)
    const count = Math.min(200, Math.max(1, Number.parseInt(query.count ?? '100', 10) || 100))

    let rows = await db.all<ScimUserRow>(
      `SELECT u.id AS user_id, u.email, u.name,
              COALESCE(m.role, 'member') AS role,
              u.created_at,
              l.external_id,
              CASE WHEN m.user_id IS NULL THEN 0 ELSE COALESCE(l.active, 1) END AS active,
              l.updated_at AS link_updated_at
         FROM users u
         LEFT JOIN memberships m ON m.org_id = $1 AND m.user_id = u.id
         LEFT JOIN scim_user_links l ON l.org_id = $1 AND l.user_id = u.id
        WHERE m.user_id IS NOT NULL OR (l.user_id IS NOT NULL AND l.deleted_at IS NULL)
        ORDER BY u.created_at ASC, u.email ASC`,
      [auth.orgId],
    )

    const parsedFilter = parseScimEqFilter(query.filter)
    if (query.filter && !parsedFilter) {
      return sendScimError(reply, 400, 'Unsupported SCIM filter syntax', 'invalidFilter')
    }
    if (parsedFilter) {
      const needle = parsedFilter.value.trim().toLowerCase()
      if (
        parsedFilter.attribute === 'username' ||
        parsedFilter.attribute === 'emails.value' ||
        parsedFilter.attribute.startsWith('emails[')
      ) {
        rows = rows.filter((r) => r.email.toLowerCase() === needle)
      } else if (parsedFilter.attribute === 'externalid') {
        rows = rows.filter((r) => (r.external_id ?? '').toLowerCase() === needle)
      } else if (parsedFilter.attribute === 'id') {
        rows = rows.filter((r) => r.user_id.toLowerCase() === needle)
      } else {
        return sendScimError(
          reply,
          400,
          `Unsupported filter attribute: ${parsedFilter.attribute}`,
          'invalidFilter',
        )
      }
    }

    const totalResults = rows.length
    const page = rows.slice(startIndex - 1, startIndex - 1 + count)
    const base = scimBaseUrl(request)
    return sendScimJson(reply, 200, {
      schemas: [SCIM_LIST_SCHEMA],
      totalResults,
      startIndex,
      itemsPerPage: page.length,
      Resources: page.map((r) => formatScimUser(r, base)),
    })
  })

  app.get('/api/scim/v2/Users/:id', async (request, reply) => {
    const auth = await requireScimAuth(db, request, reply)
    if (!auth) return
    const { id } = request.params as { id: string }
    const row = await fetchScimUserRow(db, auth.orgId, id)
    if (!row) return sendScimError(reply, 404, 'User not found')
    return sendScimJson(reply, 200, formatScimUser(row, scimBaseUrl(request)))
  })

  app.post('/api/scim/v2/Users', async (request, reply) => {
    const auth = await requireScimAuth(db, request, reply)
    if (!auth) return
    const body = asRecord(request.body)
    const email = extractEmailFromScimUser(body)
    if (!email || !email.includes('@') || email.length > MAX_EMAIL_LENGTH) {
      return sendScimError(reply, 400, 'A valid userName or email address is required', 'invalidValue')
    }
    const name = extractNameFromScimUser(body, email)
    const externalId =
      typeof body.externalId === 'string' && body.externalId.trim() ? body.externalId.trim() : null
    const active = parseScimBoolean(body.active) ?? true

    // #22 (aligned with #3): Reject admin/owner assignment via SCIM User.roles.
    const requestedRole = extractRoleFromScimUser(body)
    if (requestedRole === 'admin' || requestedRole === 'owner') {
      return sendScimError(
        reply,
        400,
        'Admin or owner role cannot be assigned via SCIM User.roles; use an admin-mapped SCIM group or Settings -> Members',
        'mutability',
      )
    }
    const assignedRole = 'member' as const

    const existingUser = await db.get<{ id: string; email: string; name: string }>(
      'SELECT id, email, name FROM users WHERE LOWER(email) = LOWER($1)',
      [email],
    )
    if (existingUser) {
      // #8: Reactivate in place ONLY if the user has an inactive SCIM link for
      // THIS org and is not currently an active member (never hijack a foreign org's user).
      const activeInOrg = await db.get<{ user_id: string }>(
        'SELECT user_id FROM memberships WHERE org_id = $1 AND user_id = $2',
        [auth.orgId, existingUser.id],
      )
      const inactiveLink = !activeInOrg
        ? await db.get<{ active: number; external_id: string | null }>(
            'SELECT active, external_id FROM scim_user_links WHERE org_id = $1 AND user_id = $2 AND active = 0',
            [auth.orgId, existingUser.id],
          )
        : undefined
      if (!inactiveLink) {
        return sendScimError(reply, 409, 'A user with this email already exists', 'uniqueness')
      }

      const now = nowIso()
      try {
        await withTransaction(db, async (tx) => {
          // Org lock before the user lock, as everywhere else: the SSO
          // check below and the membership insert have to be one
          // moment, or an admin enabling "require SSO" in between
          // bricks the account this POST is reactivating. The snapshot
          // that got us here is rechecked under the lock too, since a
          // removal or a rejoin may have landed since it was taken.
          await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [auth.orgId])
          await tx.get('SELECT id FROM users WHERE id = $1 FOR UPDATE', [existingUser.id])
          const stillMember = await tx.get(
            'SELECT 1 AS x FROM memberships WHERE org_id = $1 AND user_id = $2',
            [auth.orgId, existingUser.id],
          )
          const stillInactive = await tx.get(
            'SELECT 1 AS x FROM scim_user_links WHERE org_id = $1 AND user_id = $2 AND active = 0',
            [auth.orgId, existingUser.id],
          )
          if (stillMember || !stillInactive) {
            throw new ScimTxError(409, 'A user with this email already exists', 'uniqueness')
          }
          // Reactivating a removed instance admin would hand back the
          // membership instance access needs, on a bearer token's say-so.
          if (await isInstanceAdmin(tx, existingUser.id)) {
            throw new ScimTxError(
              403,
              'Cannot reactivate an instance admin via SCIM; an instance admin must restore that membership in Settings',
            )
          }
          // Same door as the PUT/PATCH reactivation (#36): don't put a
          // password account back into an SSO-only workspace it has no
          // identity for. An inactive POST is fine, since it grants no
          // membership.
          if (active && (await ssoPathBlockedForUser(tx, auth.orgId, existingUser.id))) {
            throw new ScimTxError(
              409,
              'This workspace requires single sign-on and this account has no linked identity for it; an administrator must link or recreate the account before SCIM can reactivate it',
              'mutability',
            )
          }
          const otherOrg = await tx.get<{ org_id: string }>(
            'SELECT org_id FROM memberships WHERE user_id = $1 AND org_id <> $2 LIMIT 1',
            [existingUser.id, auth.orgId],
          )
          if (!otherOrg && name !== existingUser.name) {
            await tx.run('UPDATE users SET name = $1 WHERE id = $2', [name, existingUser.id])
          }
          if (active) {
            await tx.run(
              `INSERT INTO memberships (org_id, user_id, role)
               VALUES ($1, $2, $3)
               ON CONFLICT (org_id, user_id) DO NOTHING`,
              [auth.orgId, existingUser.id, assignedRole],
            )
          }
          // Provenance isn't touched: reactivating somebody a person
          // removed doesn't make SCIM the account's creator, so it
          // still can't rewrite their recovery email afterwards.
          await tx.run(
            `UPDATE scim_user_links
                SET external_id = COALESCE($3, external_id),
                    active = $4,
                    deleted_at = NULL,
                    updated_at = $5
              WHERE org_id = $1 AND user_id = $2`,
            [auth.orgId, existingUser.id, externalId, active ? 1 : 0, now],
          )
      })
    } catch (err) {
      if (err instanceof ScimTxError) {
        return sendScimError(reply, err.statusCode, err.detail, err.scimType)
      }
      throw err
    }

      await writeAudit(db, {
        orgId: auth.orgId,
        actorUserId: null,
        action: AUDIT_ACTIONS.scimUserProvision,
        targetType: 'user',
        targetId: existingUser.id,
        metadata: { role: assignedRole, active, reactivated: true },
        ip: clientIp(request),
      })

      const base = scimBaseUrl(request)
      const reactivated = (await fetchScimUserRow(db, auth.orgId, existingUser.id)) ?? {
        user_id: existingUser.id,
        email: existingUser.email,
        name,
        role: assignedRole,
        created_at: now,
        external_id: externalId ?? inactiveLink.external_id,
        active: active ? 1 : 0,
        link_updated_at: now,
      }
      return reply
        .code(201)
        .header('content-type', SCIM_CONTENT_TYPE)
        .header('location', `${base}/Users/${encodeURIComponent(existingUser.id)}`)
        .send(formatScimUser(reactivated, base))
    }

    const now = nowIso()
    const userId = randomUUID()

    try {
      await withTransaction(db, async (tx) => {
        // Same org lock as reactivation, so provisioning and an SSO
        // transition serialize instead of interleaving.
        await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [auth.orgId])
        // Store SSO_ONLY_PASSWORD_HASH (NEW-7) so SCIM-provisioned users have no
        // password login and auto-link cleanly on their first verified OIDC sign-in.
        await tx.run(
          'INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)',
          [userId, email, name, SSO_ONLY_PASSWORD_HASH, now],
        )
        if (active) {
          await tx.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
            auth.orgId,
            userId,
            assignedRole,
          ])
        }
        await tx.run(
          // The one place 'scim_provisioned' is written: SCIM created
          // this account, in this transaction, so the hub can prove
          // the IdP owns it when a rename asks later.
          `INSERT INTO scim_user_links (org_id, user_id, external_id, active, deleted_at, updated_at, provenance)
           VALUES ($1, $2, $3, $4, NULL, $5, 'scim_provisioned')
           ON CONFLICT (org_id, user_id) DO UPDATE
             SET external_id = EXCLUDED.external_id,
                 active = EXCLUDED.active,
                 deleted_at = NULL,
                 updated_at = EXCLUDED.updated_at`,
          [auth.orgId, userId, externalId, active ? 1 : 0, now],
        )
      })
    } catch (err) {
      if (isUniqueViolation(err)) {
        return sendScimError(reply, 409, 'A user with this email already exists', 'uniqueness')
      }
      throw err
    }

    await writeAudit(db, {
      orgId: auth.orgId,
      actorUserId: null,
      action: AUDIT_ACTIONS.scimUserProvision,
      targetType: 'user',
      targetId: userId,
      metadata: { role: assignedRole, active },
      ip: clientIp(request),
    })

    const base = scimBaseUrl(request)
    const row = (await fetchScimUserRow(db, auth.orgId, userId)) ?? {
      user_id: userId,
      email,
      name,
      role: assignedRole,
      created_at: now,
      external_id: externalId,
      active: active ? 1 : 0,
      link_updated_at: now,
    }
    return reply
      .code(201)
      .header('content-type', SCIM_CONTENT_TYPE)
      .header('location', `${base}/Users/${encodeURIComponent(userId)}`)
      .send(formatScimUser(row, base))
  })

  app.put('/api/scim/v2/Users/:id', async (request, reply) => {
    const auth = await requireScimAuth(db, request, reply)
    if (!auth) return
    const { id } = request.params as { id: string }
    const existing = await fetchScimUserRow(db, auth.orgId, id)
    if (!existing) return sendScimError(reply, 404, 'User not found')

    const body = asRecord(request.body)
    const email = extractEmailFromScimUser(body) ?? existing.email
    if (!email.includes('@') || email.length > MAX_EMAIL_LENGTH) {
      return sendScimError(reply, 400, 'Invalid email address', 'invalidValue')
    }
    const name = extractNameFromScimUser(body, email)
    const externalId =
      typeof body.externalId === 'string' && body.externalId.trim()
        ? body.externalId.trim()
        : existing.external_id
    const active = parseScimBoolean(body.active) ?? true

    const roleCheck = resolveScimUserRoleMutation(existing.role, extractRoleFromScimUser(body))
    if (!roleCheck.ok) {
      return sendScimError(reply, roleCheck.status, roleCheck.detail, roleCheck.scimType)
    }

    if (!active) {
      if (!Boolean(existing.has_membership)) {
        return sendScimJson(
          reply,
          200,
          formatScimUser({ ...existing, active: 0 }, scimBaseUrl(request)),
        )
      }
      const result = await deprovisionScimUser(
        db,
        auth.orgId,
        id,
        clientIp(request),
        'deactivate',
        offboarding,
      )
      if (!result.ok) return sendScimError(reply, result.status, result.detail)
      return sendScimJson(
        reply,
        200,
        formatScimUser({ ...existing, active: 0 }, scimBaseUrl(request)),
      )
    }

    let applied: Awaited<ReturnType<typeof applyScimUserUpdate>>
    try {
      applied = await applyScimUserUpdate(db, {
        orgId: auth.orgId,
        userId: id,
        email,
        name,
        externalId,
        requestedRole: extractRoleFromScimUser(body),
      })
    } catch (err) {
      if (err instanceof ScimTxError) {
        return sendScimError(reply, err.statusCode, err.detail, err.scimType)
      }
      if (isUniqueViolation(err)) {
        return sendScimError(reply, 409, 'Email address is already in use', 'uniqueness')
      }
      throw err
    }

    await writeAudit(db, {
      orgId: auth.orgId,
      actorUserId: null,
      action: AUDIT_ACTIONS.scimUserUpdate,
      targetType: 'user',
      targetId: id,
      metadata: {
        via: 'PUT',
        ...(applied.wasInactive ? { reactivated: true } : {}),
        ...(applied.roleChanged ? { roleChanged: applied.roleChanged } : {}),
        ...(applied.clearedAdminGroups > 0 ? { clearedAdminGroups: applied.clearedAdminGroups } : {}),
        // Both addresses, always: an email rewrite the audit log can't
        // show is one nobody can investigate after the fact.
        ...(applied.emailChanged ? { emailChanged: applied.emailChanged } : {}),
      },
      ip: clientIp(request),
    })

    const updated = await fetchScimUserRow(db, auth.orgId, id)
    if (!updated) return sendScimError(reply, 404, 'User not found')
    return sendScimJson(reply, 200, formatScimUser(updated, scimBaseUrl(request)))
  })

  app.patch('/api/scim/v2/Users/:id', async (request, reply) => {
    const auth = await requireScimAuth(db, request, reply)
    if (!auth) return
    const { id } = request.params as { id: string }
    const existing = await fetchScimUserRow(db, auth.orgId, id)
    if (!existing) return sendScimError(reply, 404, 'User not found')

    const body = asRecord(request.body)
    const operations = Array.isArray(body.Operations) ? body.Operations : []
    if (operations.length > MAX_SCIM_PATCH_OPERATIONS) {
      return sendScimError(
        reply,
        400,
        `Too many PATCH operations (max ${MAX_SCIM_PATCH_OPERATIONS})`,
        'tooMany',
      )
    }

    let email = existing.email
    let name = existing.name
    let externalId = existing.external_id
    let active = existing.active === null ? true : existing.active !== 0
    let requestedRole: 'owner' | 'admin' | 'member' | null = null

    for (const rawOp of operations) {
      const opObj = asRecord(rawOp)
      const op = typeof opObj.op === 'string' ? opObj.op.trim().toLowerCase() : ''
      const rawPath = typeof opObj.path === 'string' ? opObj.path.trim() : ''
      const path = rawPath.toLowerCase()
      const value = opObj.value

      if (op === 'remove') {
        // `remove roles` used to fall through and do nothing at all
        // (#67), so an IdP that de-elevates people this way — Entra
        // does — left every one of them an admin while reporting a
        // successful sync. Removing the attribute, or removing the
        // elevated role they actually hold, is a demotion to the
        // baseline, and it goes through the same demotion-only check
        // as any other roles write: owners and instance admins stay
        // protected, and mapped group memberships are cleared so it
        // sticks. Removing a role they don't hold, or the baseline
        // itself, changes nothing, because a member can't hold less
        // than `member`.
        const filterMatch = /^roles\[value\s+eq\s+"([^"]+)"\]$/i.exec(rawPath)
        if (filterMatch) {
          const target = (filterMatch[1] ?? '').trim().toLowerCase()
          if (target === existing.role && target !== 'member') requestedRole = 'member'
        } else if (path === 'roles') {
          if (value === undefined || value === null) {
            requestedRole = 'member'
          } else {
            const target = extractRoleFromScimRoles(value)
            if (target !== null && target === existing.role && target !== 'member') {
              requestedRole = 'member'
            }
          }
        }
        continue
      }
      if (op !== 'replace' && op !== 'add') continue

      if (!path && value && typeof value === 'object' && !Array.isArray(value)) {
        const valRec = value as Record<string, unknown>
        if ('active' in valRec) {
          const parsed = parseScimBoolean(valRec.active)
          if (parsed !== undefined) active = parsed
        }
        if (typeof valRec.displayName === 'string' && valRec.displayName.trim()) {
          name = valRec.displayName.trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
        }
        if (typeof valRec.userName === 'string' && valRec.userName.includes('@')) {
          email = normalizeEmail(valRec.userName)
        }
        if (typeof valRec.externalId === 'string') {
          externalId = valRec.externalId.trim() || null
        }
        if ('roles' in valRec) {
          const parsedRole = extractRoleFromScimRoles(valRec.roles)
          if (parsedRole !== null) requestedRole = parsedRole
        }
      } else if (path === 'active') {
        const parsed = parseScimBoolean(value)
        if (parsed !== undefined) active = parsed
      } else if (path === 'displayname' || path === 'name.formatted') {
        if (typeof value === 'string' && value.trim()) {
          name = value.trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
        }
      } else if (isPrimaryScimEmailPatchPath(rawPath)) {
        if (typeof value === 'string' && value.includes('@')) {
          email = normalizeEmail(value)
        }
      } else if (path === 'externalid') {
        if (typeof value === 'string') externalId = value.trim() || null
      } else if (path === 'roles') {
        const parsedRole = extractRoleFromScimRoles(value)
        if (parsedRole !== null) requestedRole = parsedRole
      }
    }

    const roleCheck = resolveScimUserRoleMutation(existing.role, requestedRole)
    if (!roleCheck.ok) {
      return sendScimError(reply, roleCheck.status, roleCheck.detail, roleCheck.scimType)
    }

    if (!active) {
      if (!Boolean(existing.has_membership)) {
        return sendScimJson(
          reply,
          200,
          formatScimUser({ ...existing, active: 0 }, scimBaseUrl(request)),
        )
      }
      const result = await deprovisionScimUser(
        db,
        auth.orgId,
        id,
        clientIp(request),
        'deactivate',
        offboarding,
      )
      if (!result.ok) return sendScimError(reply, result.status, result.detail)
      return sendScimJson(
        reply,
        200,
        formatScimUser({ ...existing, active: 0 }, scimBaseUrl(request)),
      )
    }

    if (email.length > MAX_EMAIL_LENGTH) {
      return sendScimError(reply, 400, 'Invalid email address', 'invalidValue')
    }

    let applied: Awaited<ReturnType<typeof applyScimUserUpdate>>
    try {
      applied = await applyScimUserUpdate(db, {
        orgId: auth.orgId,
        userId: id,
        email,
        name,
        externalId,
        requestedRole: requestedRole,
      })
    } catch (err) {
      if (err instanceof ScimTxError) {
        return sendScimError(reply, err.statusCode, err.detail, err.scimType)
      }
      if (isUniqueViolation(err)) {
        return sendScimError(reply, 409, 'Email address is already in use', 'uniqueness')
      }
      throw err
    }

    await writeAudit(db, {
      orgId: auth.orgId,
      actorUserId: null,
      action: AUDIT_ACTIONS.scimUserUpdate,
      targetType: 'user',
      targetId: id,
      metadata: {
        via: 'PATCH',
        ...(applied.wasInactive ? { reactivated: true } : {}),
        ...(applied.roleChanged ? { roleChanged: applied.roleChanged } : {}),
        ...(applied.clearedAdminGroups > 0 ? { clearedAdminGroups: applied.clearedAdminGroups } : {}),
        // Both addresses, always: an email rewrite the audit log can't
        // show is one nobody can investigate after the fact.
        ...(applied.emailChanged ? { emailChanged: applied.emailChanged } : {}),
      },
      ip: clientIp(request),
    })

    const updated = await fetchScimUserRow(db, auth.orgId, id)
    if (!updated) return sendScimError(reply, 404, 'User not found')
    return sendScimJson(reply, 200, formatScimUser(updated, scimBaseUrl(request)))
  })

  app.delete('/api/scim/v2/Users/:id', async (request, reply) => {
    const auth = await requireScimAuth(db, request, reply)
    if (!auth) return
    const { id } = request.params as { id: string }
    const existing = await fetchScimUserRow(db, auth.orgId, id)
    if (!existing) return sendScimError(reply, 404, 'User not found')
    const result = await deprovisionScimUser(
      db,
      auth.orgId,
      id,
      clientIp(request),
      'delete',
      offboarding,
    )
    if (!result.ok) return sendScimError(reply, result.status, result.detail)
    return reply.code(204).send()
  })

  /* ------------------------------------------- SCIM 2.0 Groups Routes --- */

  app.get('/api/scim/v2/Groups', async (request, reply) => {
    const auth = await requireScimAuth(db, request, reply)
    if (!auth) return
    const query = request.query as { filter?: string; startIndex?: string; count?: string }
    const startIndex = Math.max(1, Number.parseInt(query.startIndex ?? '1', 10) || 1)
    const count = Math.min(200, Math.max(1, Number.parseInt(query.count ?? '100', 10) || 100))

    let groups = await db.all<ScimGroupRow>(
      'SELECT * FROM scim_groups WHERE org_id = $1 ORDER BY LOWER(display_name) ASC',
      [auth.orgId],
    )
    const parsedFilter = parseScimEqFilter(query.filter)
    if (query.filter && !parsedFilter) {
      return sendScimError(reply, 400, 'Unsupported SCIM filter syntax', 'invalidFilter')
    }
    if (parsedFilter) {
      const needle = parsedFilter.value.trim().toLowerCase()
      if (parsedFilter.attribute === 'displayname') {
        groups = groups.filter((g) => g.display_name.toLowerCase() === needle)
      } else if (parsedFilter.attribute === 'externalid') {
        groups = groups.filter((g) => (g.external_id ?? '').toLowerCase() === needle)
      } else {
        return sendScimError(
          reply,
          400,
          `Unsupported filter attribute: ${parsedFilter.attribute}`,
          'invalidFilter',
        )
      }
    }

    const totalResults = groups.length
    const page = groups.slice(startIndex - 1, startIndex - 1 + count)
    const base = scimBaseUrl(request)
    const formatted = await Promise.all(
      page.map(async (g) => {
        const members = await fetchScimGroupMembers(db, auth.orgId, g.id)
        return formatScimGroup(g, members, base)
      }),
    )

    return sendScimJson(reply, 200, {
      schemas: [SCIM_LIST_SCHEMA],
      totalResults,
      startIndex,
      itemsPerPage: formatted.length,
      Resources: formatted,
    })
  })

  app.get('/api/scim/v2/Groups/:id', async (request, reply) => {
    const auth = await requireScimAuth(db, request, reply)
    if (!auth) return
    const { id } = request.params as { id: string }
    const group = await db.get<ScimGroupRow>(
      'SELECT * FROM scim_groups WHERE id = $1 AND org_id = $2',
      [id, auth.orgId],
    )
    if (!group) return sendScimError(reply, 404, 'Group not found')
    const members = await fetchScimGroupMembers(db, auth.orgId, group.id)
    return sendScimJson(reply, 200, formatScimGroup(group, members, scimBaseUrl(request)))
  })

  app.post('/api/scim/v2/Groups', async (request, reply) => {
    const auth = await requireScimAuth(db, request, reply)
    if (!auth) return
    const body = asRecord(request.body)
    const displayName = typeof body.displayName === 'string' ? body.displayName.trim() : ''
    if (!displayName || displayName.length > MAX_DISPLAY_NAME_LENGTH) {
      return sendScimError(reply, 400, 'displayName is required', 'invalidValue')
    }
    if (
      Array.isArray(body.members) &&
      body.members.length > MAX_SCIM_GROUP_MEMBERS_PER_REQUEST
    ) {
      return sendScimError(
        reply,
        400,
        `Too many group members in one request (max ${MAX_SCIM_GROUP_MEMBERS_PER_REQUEST})`,
        'tooMany',
      )
    }
    const externalId =
      typeof body.externalId === 'string' && body.externalId.trim() ? body.externalId.trim() : null
    const existing = await db.get<{ id: string }>(
      'SELECT id FROM scim_groups WHERE org_id = $1 AND LOWER(display_name) = LOWER($2)',
      [auth.orgId, displayName],
    )
    if (existing) {
      return sendScimError(reply, 409, 'Group with that displayName already exists', 'uniqueness')
    }

    const id = newId()
    const now = nowIso()
    const memberIds = extractMemberIds(body.members)

    try {
      await withTransaction(db, async (tx) => {
        await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [auth.orgId])
        await tx.run(
          `INSERT INTO scim_groups (id, org_id, display_name, external_id, mapped_role, created_at, updated_at)
           VALUES ($1, $2, $3, $4, NULL, $5, $6)`,
          [id, auth.orgId, displayName, externalId, now, now],
        )
        const validMemberIds = await filterOrgMemberIds(tx, auth.orgId, memberIds)
        for (const uid of validMemberIds) {
          await tx.run(
            `INSERT INTO scim_group_members (org_id, group_id, user_id, added_at)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (group_id, user_id) DO NOTHING`,
            [auth.orgId, id, uid, now],
          )
        }
        // Inside the transaction, like every group write: a crash
        // after the commit used to leave the membership landed and
        // the roles stale, with nothing scheduled to notice.
        await reconcileScimRolesForUsers(tx, auth.orgId, validMemberIds)
      })
    } catch (err) {
      if (isUniqueViolation(err)) {
        return sendScimError(reply, 409, 'Group with that displayName already exists', 'uniqueness')
      }
      throw err
    }

    await writeAudit(db, {
      orgId: auth.orgId,
      actorUserId: null,
      action: AUDIT_ACTIONS.scimGroupCreate,
      targetType: 'scim_group',
      targetId: id,
      metadata: { displayName, memberCount: memberIds.length },
      ip: clientIp(request),
    })

    const group = (await db.get<ScimGroupRow>('SELECT * FROM scim_groups WHERE id = $1', [id]))!
    const members = await fetchScimGroupMembers(db, auth.orgId, id)
    const base = scimBaseUrl(request)
    return reply
      .code(201)
      .header('content-type', SCIM_CONTENT_TYPE)
      .header('location', `${base}/Groups/${encodeURIComponent(id)}`)
      .send(formatScimGroup(group, members, base))
  })

  app.put('/api/scim/v2/Groups/:id', async (request, reply) => {
    const auth = await requireScimAuth(db, request, reply)
    if (!auth) return
    const { id } = request.params as { id: string }
    const existing = await db.get<ScimGroupRow>(
      'SELECT * FROM scim_groups WHERE id = $1 AND org_id = $2',
      [id, auth.orgId],
    )
    if (!existing) return sendScimError(reply, 404, 'Group not found')

    const body = asRecord(request.body)
    if (
      Array.isArray(body.members) &&
      body.members.length > MAX_SCIM_GROUP_MEMBERS_PER_REQUEST
    ) {
      return sendScimError(
        reply,
        400,
        `Too many group members in one request (max ${MAX_SCIM_GROUP_MEMBERS_PER_REQUEST})`,
        'tooMany',
      )
    }
    const nextMemberIds = extractMemberIds(body.members)
    const now = nowIso()

    // Everything that depends on stored state happens in here, under
    // the org lock: the group row this request is replacing, the
    // members it's replacing, the cap over both sets, and the role
    // reconciliation for exactly those people. The snapshot used to
    // sit outside and the reconciliation after the commit, so a
    // concurrent add wasn't in the affected set and kept an admin
    // seat this replace had just taken the group away from -- and a
    // crash in the gap left the same stale seat with no retry. A
    // refused cap now rolls the whole replace back, which is also
    // what "checked before the write" was trying to say.
    try {
      await withTransaction(db, async (tx) => {
        await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [auth.orgId])
        const current = await tx.get<ScimGroupRow>(
          'SELECT * FROM scim_groups WHERE id = $1 AND org_id = $2',
          [id, auth.orgId],
        )
        if (!current) throw new ScimTxError(404, 'Group not found')
        const displayName =
          typeof body.displayName === 'string' && body.displayName.trim()
            ? body.displayName.trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
            : current.display_name
        if (displayName.toLowerCase() !== current.display_name.toLowerCase()) {
          const collision = await tx.get<{ id: string }>(
            'SELECT id FROM scim_groups WHERE org_id = $1 AND LOWER(display_name) = LOWER($2) AND id <> $3',
            [auth.orgId, displayName, id],
          )
          if (collision) {
            throw new ScimTxError(409, 'Group with that displayName already exists', 'uniqueness')
          }
        }
        const externalId =
          typeof body.externalId === 'string'
            ? body.externalId.trim() || null
            : current.external_id
        // The raw rows, not the membership-joined view: a stale row for
        // somebody who has left is still a row this request deletes, and
        // counting only the pretty version would understate the work.
        const prevMembers = await tx.all<{ user_id: string }>(
          'SELECT user_id FROM scim_group_members WHERE org_id = $1 AND group_id = $2',
          [auth.orgId, id],
        )
        const affected = [...prevMembers.map((m) => m.user_id), ...nextMemberIds]
        const affectedCount = new Set(affected).size
        if (affectedCount > MAX_SCIM_AFFECTED_USERS_PER_REQUEST) {
          throw new ScimTxError(400, tooManyAffectedUsers(affectedCount), 'tooMany')
        }
        await tx.run(
          'UPDATE scim_groups SET display_name = $1, external_id = $2, updated_at = $3 WHERE id = $4 AND org_id = $5',
          [displayName, externalId, now, id, auth.orgId],
        )
        await tx.run(
          'DELETE FROM scim_group_members WHERE org_id = $1 AND group_id = $2',
          [auth.orgId, id],
        )
        const validMemberIds = await filterOrgMemberIds(tx, auth.orgId, nextMemberIds)
        for (const uid of validMemberIds) {
          await tx.run(
            `INSERT INTO scim_group_members (org_id, group_id, user_id, added_at)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (group_id, user_id) DO NOTHING`,
            [auth.orgId, id, uid, now],
          )
        }
        await reconcileScimRolesForUsers(tx, auth.orgId, affected)
      })
    } catch (err) {
      if (err instanceof ScimTxError) {
        return sendScimError(reply, err.statusCode, err.detail, err.scimType)
      }
      if (isUniqueViolation(err)) {
        return sendScimError(reply, 409, 'Group with that displayName already exists', 'uniqueness')
      }
      throw err
    }

    await writeAudit(db, {
      orgId: auth.orgId,
      actorUserId: null,
      action: AUDIT_ACTIONS.scimGroupUpdate,
      targetType: 'scim_group',
      targetId: id,
      metadata: { via: 'PUT', memberCount: nextMemberIds.length },
      ip: clientIp(request),
    })

    const updated = (await db.get<ScimGroupRow>('SELECT * FROM scim_groups WHERE id = $1', [id]))!
    const members = await fetchScimGroupMembers(db, auth.orgId, id)
    return sendScimJson(reply, 200, formatScimGroup(updated, members, scimBaseUrl(request)))
  })

  app.patch('/api/scim/v2/Groups/:id', async (request, reply) => {
    const auth = await requireScimAuth(db, request, reply)
    if (!auth) return
    const { id } = request.params as { id: string }
    const existing = await db.get<ScimGroupRow>(
      'SELECT * FROM scim_groups WHERE id = $1 AND org_id = $2',
      [id, auth.orgId],
    )
    if (!existing) return sendScimError(reply, 404, 'Group not found')

    const body = asRecord(request.body)
    const operations = Array.isArray(body.Operations) ? body.Operations : []
    if (operations.length > MAX_SCIM_PATCH_OPERATIONS) {
      return sendScimError(
        reply,
        400,
        `Too many PATCH operations (max ${MAX_SCIM_PATCH_OPERATIONS})`,
        'tooMany',
      )
    }

    // Pre-validate total member array entries across all operations before opening tx (#21).
    let totalMemberEntries = 0
    for (const rawOp of operations) {
      const opObj = asRecord(rawOp)
      const op = typeof opObj.op === 'string' ? opObj.op.trim().toLowerCase() : ''
      const path = typeof opObj.path === 'string' ? opObj.path.trim().toLowerCase() : ''
      const value = opObj.value
      if (op === 'add' && path === 'members') {
        totalMemberEntries += countRawMemberEntries(value)
      } else if (op === 'add' && !path && value && typeof value === 'object') {
        totalMemberEntries += countRawMemberEntries((value as Record<string, unknown>).members)
      } else if (op === 'replace' && path === 'members') {
        totalMemberEntries += countRawMemberEntries(value)
      } else if (
        op === 'replace' &&
        !path &&
        value &&
        typeof value === 'object' &&
        !Array.isArray(value) &&
        'members' in value
      ) {
        totalMemberEntries += countRawMemberEntries((value as Record<string, unknown>).members)
      } else if (op === 'remove' && path.startsWith('members') && value !== undefined) {
        totalMemberEntries += countRawMemberEntries(value)
      }
      if (totalMemberEntries > MAX_SCIM_GROUP_MEMBERS_PER_REQUEST) {
        return sendScimError(
          reply,
          400,
          `Too many group members in one PATCH request (max ${MAX_SCIM_GROUP_MEMBERS_PER_REQUEST})`,
          'tooMany',
        )
      }
    }

    const affectedUserIds = new Set<string>()
    // Every operation reports who it touched through here, and the
    // ceiling is enforced as they accumulate (#67). The body-entry cap
    // above can't see a `replace members` or a bare `remove members`
    // wiping a group of any size, nor a hundred operations each adding
    // their own people. Throwing inside the transaction rolls the whole
    // PATCH back, so a refused request never leaves a group half-synced.
    const noteAffected = (ids: Iterable<string>): void => {
      for (const uid of ids) affectedUserIds.add(uid)
      if (affectedUserIds.size > MAX_SCIM_AFFECTED_USERS_PER_REQUEST) {
        throw new ScimTxError(400, tooManyAffectedUsers(affectedUserIds.size), 'tooMany')
      }
    }
    let displayName = existing.display_name
    let externalId = existing.external_id
    let storedName = existing.display_name
    const now = nowIso()

    try {
      await withTransaction(db, async (tx) => {
        // Org lock and a fresh row before any operation runs: the
        // snapshot above only answered 404, and a PATCH that only
        // touches members must not write back a name another request
        // has since changed. The operations already counted their
        // affected set in here; the reconciliation joins them below,
        // so a crash can't leave the membership landed and the roles
        // stale.
        await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [auth.orgId])
        const current = await tx.get<ScimGroupRow>(
          'SELECT * FROM scim_groups WHERE id = $1 AND org_id = $2',
          [id, auth.orgId],
        )
        if (!current) throw new ScimTxError(404, 'Group not found')
        displayName = current.display_name
        externalId = current.external_id
        storedName = current.display_name
        const replaceGroupMembers = async (rawMembers: unknown): Promise<void> => {
          const currentMembers = await tx.all<{ user_id: string }>(
            'SELECT user_id FROM scim_group_members WHERE org_id = $1 AND group_id = $2',
            [auth.orgId, id],
          )
          noteAffected(currentMembers.map((c) => c.user_id))
          await tx.run(
            'DELETE FROM scim_group_members WHERE org_id = $1 AND group_id = $2',
            [auth.orgId, id],
          )
          const nextIds = extractMemberIds(rawMembers)
          const validIds = await filterOrgMemberIds(tx, auth.orgId, nextIds)
          for (const uid of validIds) {
            await tx.run(
              `INSERT INTO scim_group_members (org_id, group_id, user_id, added_at)
               VALUES ($1, $2, $3, $4)
               ON CONFLICT (group_id, user_id) DO NOTHING`,
              [auth.orgId, id, uid, now],
            )
            noteAffected([uid])
          }
        }
        for (const rawOp of operations) {
          const opObj = asRecord(rawOp)
          const op = typeof opObj.op === 'string' ? opObj.op.trim().toLowerCase() : ''
          const rawPath = typeof opObj.path === 'string' ? opObj.path.trim() : ''
          const path = rawPath.toLowerCase()
          const value = opObj.value

          if (op === 'replace' && path === 'displayname' && typeof value === 'string' && value.trim()) {
            displayName = value.trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
          } else if (op === 'replace' && path === 'externalid' && typeof value === 'string') {
            externalId = value.trim() || null
          } else if (op === 'replace' && !path && value && typeof value === 'object' && !Array.isArray(value)) {
            const valRec = value as Record<string, unknown>
            if (typeof valRec.displayName === 'string' && valRec.displayName.trim()) {
              displayName = valRec.displayName.trim().slice(0, MAX_DISPLAY_NAME_LENGTH)
            }
            if (typeof valRec.externalId === 'string') {
              externalId = valRec.externalId.trim() || null
            }
            if ('members' in valRec) {
              await replaceGroupMembers(valRec.members)
            }
          } else if (op === 'add' && (path === 'members' || (!path && value && typeof value === 'object'))) {
            const memberList =
              path === 'members'
                ? extractMemberIds(Array.isArray(value) ? value : [value])
                : extractMemberIds((value as Record<string, unknown>).members)
            const validIds = await filterOrgMemberIds(tx, auth.orgId, memberList)
            for (const uid of validIds) {
              await tx.run(
                `INSERT INTO scim_group_members (org_id, group_id, user_id, added_at)
                 VALUES ($1, $2, $3, $4)
                 ON CONFLICT (group_id, user_id) DO NOTHING`,
                [auth.orgId, id, uid, now],
              )
              noteAffected([uid])
            }
          } else if (op === 'replace' && path === 'members') {
            await replaceGroupMembers(value)
          } else if (op === 'remove' && path.startsWith('members')) {
            const filterMatch = /members\[value\s+eq\s+"([^"]+)"\]/i.exec(rawPath)
            if (filterMatch) {
              const uid = filterMatch[1]
              await tx.run(
                'DELETE FROM scim_group_members WHERE org_id = $1 AND group_id = $2 AND user_id = $3',
                [auth.orgId, id, uid],
              )
              noteAffected([uid])
            } else if (value !== undefined) {
              const toRemove = extractMemberIds(Array.isArray(value) ? value : [value])
              for (const uid of toRemove) {
                await tx.run(
                  'DELETE FROM scim_group_members WHERE org_id = $1 AND group_id = $2 AND user_id = $3',
                  [auth.orgId, id, uid],
                )
                noteAffected([uid])
              }
            } else if (path === 'members') {
              // Wipe all members ONLY when `value === undefined` (NEW-25).
              const current = await tx.all<{ user_id: string }>(
                'SELECT user_id FROM scim_group_members WHERE org_id = $1 AND group_id = $2',
                [auth.orgId, id],
              )
              noteAffected(current.map((c) => c.user_id))
              await tx.run(
                'DELETE FROM scim_group_members WHERE org_id = $1 AND group_id = $2',
                [auth.orgId, id],
              )
            }
          }
        }

        // Case-insensitive displayName collision check (NEW-25).
        if (displayName.toLowerCase() !== storedName.toLowerCase()) {
          const collision = await tx.get<{ id: string }>(
            'SELECT id FROM scim_groups WHERE org_id = $1 AND LOWER(display_name) = LOWER($2) AND id <> $3',
            [auth.orgId, displayName, id],
          )
          if (collision) {
            throw new ScimTxError(409, 'Group with that displayName already exists', 'uniqueness')
          }
        }

        await tx.run(
          'UPDATE scim_groups SET display_name = $1, external_id = $2, updated_at = $3 WHERE id = $4 AND org_id = $5',
          [displayName, externalId, now, id, auth.orgId],
        )
        await reconcileScimRolesForUsers(tx, auth.orgId, Array.from(affectedUserIds))
      })
    } catch (err) {
      if (err instanceof ScimTxError) {
        return sendScimError(reply, err.statusCode, err.detail, err.scimType)
      }
      if (isUniqueViolation(err)) {
        return sendScimError(reply, 409, 'Group with that displayName already exists', 'uniqueness')
      }
      throw err
    }

    await writeAudit(db, {
      orgId: auth.orgId,
      actorUserId: null,
      action: AUDIT_ACTIONS.scimGroupUpdate,
      targetType: 'scim_group',
      targetId: id,
      metadata: { via: 'PATCH', affectedMembers: affectedUserIds.size },
      ip: clientIp(request),
    })

    const updated = (await db.get<ScimGroupRow>('SELECT * FROM scim_groups WHERE id = $1', [id]))!
    const members = await fetchScimGroupMembers(db, auth.orgId, id)
    return sendScimJson(reply, 200, formatScimGroup(updated, members, scimBaseUrl(request)))
  })

  app.delete('/api/scim/v2/Groups/:id', async (request, reply) => {
    const auth = await requireScimAuth(db, request, reply)
    if (!auth) return
    const { id } = request.params as { id: string }
    const existing = await db.get<ScimGroupRow>(
      'SELECT * FROM scim_groups WHERE id = $1 AND org_id = $2',
      [id, auth.orgId],
    )
    if (!existing) return sendScimError(reply, 404, 'Group not found')

    // Snapshot, cap, delete and reconciliation in one transaction
    // under the org lock. Counting and reconciling outside it meant
    // somebody added in the gap kept the admin seat this deletion was
    // supposed to take back, and a crash after the commit left every
    // seat stale with nothing to retry. Deleting the last admin group
    // demotes the seats it granted (NEW-8); manual admins who happened
    // to be in it keep theirs (#38).
    try {
      await withTransaction(db, async (tx) => {
        await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [auth.orgId])
        const current = await tx.get<ScimGroupRow>(
          'SELECT * FROM scim_groups WHERE id = $1 AND org_id = $2',
          [id, auth.orgId],
        )
        if (!current) throw new ScimTxError(404, 'Group not found')
        const members = await tx.all<{ user_id: string }>(
          'SELECT user_id FROM scim_group_members WHERE org_id = $1 AND group_id = $2',
          [auth.orgId, id],
        )
        if (members.length > MAX_SCIM_AFFECTED_USERS_PER_REQUEST) {
          throw new ScimTxError(
            400,
            `${tooManyAffectedUsers(members.length)}; remove the members in batches first, then delete the empty group`,
            'tooMany',
          )
        }
        await tx.run(
          'DELETE FROM scim_group_members WHERE org_id = $1 AND group_id = $2',
          [auth.orgId, id],
        )
        await tx.run('DELETE FROM scim_groups WHERE id = $1 AND org_id = $2', [id, auth.orgId])
        await reconcileScimRolesForUsers(
          tx,
          auth.orgId,
          members.map((m) => m.user_id),
        )
      })
    } catch (err) {
      if (err instanceof ScimTxError) {
        return sendScimError(reply, err.statusCode, err.detail, err.scimType)
      }
      throw err
    }

    await writeAudit(db, {
      orgId: auth.orgId,
      actorUserId: null,
      action: AUDIT_ACTIONS.scimGroupDelete,
      targetType: 'scim_group',
      targetId: id,
      metadata: { displayName: existing.display_name },
      ip: clientIp(request),
    })
    return reply.code(204).send()
  })
}
