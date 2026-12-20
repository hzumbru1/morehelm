/**
 * Org member administration routes.
 *
 * Owners and admins of an org manage that org's members. Every route is
 * org-scoped: the org always comes from the session, never from the request,
 * so one org can never read or change another org's membership. Unknown ids —
 * including users who only belong to another org — are a `404`, and a plain
 * member of the org is a `403`, so the routes never confirm the existence of a
 * foreign member.
 *
 *   GET    /api/members             owners/admins: every member of the org as
 *                                   `{ members: Member[] }` (owner/admin/member
 *                                   order, then creation time, then email).
 *   POST   /api/members             owners/admins only. Body
 *                                   `{ email, name, password, role }` with
 *                                   `role` `admin` or `member` (default
 *                                   `member`; `owner` is not creatable). Creates
 *                                   the user account (scrypt password) and the
 *                                   membership in the caller's org. A taken
 *                                   email is a `409`.
 *   POST   /api/members/invites     owners/admins only. Body
 *                                   `{ email, name, role }` (`admin`/`member`,
 *                                   default `member`). Creates a single-use,
 *                                   7-day invite and returns it with the
 *                                   invite link (`/#invite=<token>`) — the
 *                                   token is shown exactly once, never logged,
 *                                   and only its SHA-256 hash is stored (see
 *                                   src/invites.ts). When an email provider is
 *                                   configured (Settings → Instance → Email, or
 *                                   `SMTP_URL`/`SMTP_FROM`), the invite is also
 *                                   emailed (`emailSent: true`); otherwise the
 *                                   admin copies the link and shares it out of
 *                                   band (`emailSent: false,
 *                                   mailerConfigured: false`, see
 *                                   src/mailer.ts). The link is always
 *                                   returned, so email is never the only way
 *                                   in.
 *   GET    /api/members/invites     owners/admins only. Every invite of the
 *                                   org (pending/expired/used), never a token.
 *   DELETE /api/members/invites/:id owners/admins only. Revokes the invite.
 *   PATCH  /api/members/:userId     owners/admins only. Body `{ role }`, one of
 *                                   `owner`/`admin`/`member`. The last owner can
 *                                   never be demoted (`409`).
 *   POST   /api/members/:userId/password
 *                                   owners/admins only. Body
 *                                   `{ adminPassword, adminTotpCode?,
 *                                   clearTotp? }`. Issues an account
 *                                   recovery (#35, src/account-recovery.ts)
 *                                   after re-authenticating the admin; the
 *                                   admin never sets or learns the member's
 *                                   password, and a `password` field is
 *                                   refused so an old client fails loudly.
 *   POST   /api/members/:userId/totp/reset
 *                                   owners/admins only, same re-authentication
 *                                   body (`DELETE .../totp` is an alias).
 *                                   Issues a recovery that forces TOTP
 *                                   re-enrollment instead of deleting the
 *                                   factor and leaving the password alone.
 *   DELETE /api/members/:userId     owners/admins only. Removes the membership
 *                                   only — the user account is kept, so they can
 *                                   still sign in to any other org they belong
 *                                   to. The last owner, and the caller
 *                                   themselves, cannot be removed (`409`/`400`).
 *
 * Passwords and password hashes are never returned. Create, role change,
 * password reset and removal are audited as `member.create` / `member.role` /
 * `member.password_reset` / `member.remove` with the member as the target;
 * invite creation, revocation and acceptance are audited as
 * `member.invite_create` / `member.invite_revoke` / `member.invite_accept`.
 * The audit metadata never contains a secret — in particular never an invite
 * token or its hash.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Role, SessionUser } from '@overseeker/shared'
import type { Db } from '../db.js'
import { SCHEMA_VERSION, nowIso, withTransaction } from '../db.js'
import {
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  createOrgMember,
  DuplicateEmailError,
  SsoRequiredError,
  verifyPassword,
} from '../auth.js'
import {
  insertRecovery,
  isSsoOnlyPasswordHash,
  planRecovery,
  rollbackUndeliveredRecovery,
  type RecoveryPlan,
} from '../account-recovery.js'
import { getUserTotpRow, verifyAndConsumeUserTotp } from '../totp.js'
import { enforceAdminReauthRateLimit } from '../fresh-reauth.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { createOrgInvite, listOrgInvites, revokeOrgInvite } from '../invites.js'
import { createMailer } from '../mailer.js'
import {
  cleanupOrgMemberData,
  offboardLiveMemberWork,
  offboardingAuditCounts,
  revokeSessionsIfNoRemainingMemberships,
  teardownOffboardedOwnedDeviceWork,
  type MemberOffboardingDeps,
} from '../member-cleanup.js'
import { clearAdminMappedGroupMemberships } from '../scim.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  HttpError,
  NotFoundError,
  UnauthorizedError,
  requireSession,
  sendError,
} from '../tenancy.js'

/** A member of the org as returned by the API (never a password/hash). */
export interface Member {
  /** Global user id (`users.id`), called `userId` because a member is a membership. */
  userId: string
  email: string
  name: string
  role: Role
  /** The account's creation time (`users.created_at`); memberships have no own timestamp. */
  createdAt: string
  /** Whether RFC 6238 TOTP 2FA is currently enabled on the user account (#23). */
  totpEnabled: boolean
}

/** Raw join row: `memberships` + `users`. */
export interface MemberRow {
  user_id: string
  email: string
  name: string
  role: Role
  created_at: string
  totp_enabled: boolean | number
}

/** Every role an owner/admin may assign with PATCH. */
export const MANAGED_ROLES: readonly Role[] = ['owner', 'admin', 'member']

/** Roles accepted when creating a member; `owner` is only reachable via PATCH. */
export const CREATABLE_ROLES: readonly Role[] = ['admin', 'member']

/** Longest accepted display name. */
export const MAX_MEMBER_NAME_LENGTH = 120

/** Longest accepted email (RFC 5321 mailbox limit). */
export const MAX_MEMBER_EMAIL_LENGTH = 254

export const MEMBER_PASSWORD_RESET_ACTION = 'member.password_reset'

/** Columns of {@link MemberRow}, joined from `memberships` + `users`. */
const MEMBER_SELECT = `
  SELECT u.id AS user_id, u.email, u.name, m.role, u.created_at,
         EXISTS (
           SELECT 1 FROM user_totp t WHERE t.user_id = u.id AND t.enabled <> 0
         ) AS totp_enabled
    FROM memberships m
    JOIN users u ON u.id = m.user_id`

/** Roles rank owner first for a stable, readable member list. */
const ROLE_ORDER = `CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END`

export function registerMemberRoutes(
  app: FastifyInstance,
  db: Db,
  offboarding: MemberOffboardingDeps = {},
): void {
  app.get('/api/members', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      // The roster (id, email, name, role) is readable by every org
      // member — conversation sharing needs a member picker for plain
      // members too. Mutations below stay owner/admin-only.

      const rows = await db.all<MemberRow>(
        `${MEMBER_SELECT}
          WHERE m.org_id = $1
          ORDER BY ${ROLE_ORDER}, u.created_at ASC, u.email ASC`,
        [session.org.id],
      )
      return reply.send({ members: rows.map(rowToMember) })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/members', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireManager(session.role)

      const body = asRecord(request.body)
      const email = parseEmail(body.email)
      const name = parseName(body.name)
      const password = parsePassword(body.password)
      const role = parseCreatableRole(body.role)

      let created: { user: { id: string; email: string; name: string }; role: 'admin' | 'member'; createdAt: string }
      try {
        created = await createOrgMember(db, { orgId: session.org.id, email, name, password, role })
      } catch (err) {
        if (err instanceof DuplicateEmailError) throw new ConflictError('email already registered')
        if (err instanceof SsoRequiredError) throw new ForbiddenError(err.message)
        throw err
      }

      const member: Member = {
        userId: created.user.id,
        email: created.user.email,
        name: created.user.name,
        role: created.role,
        createdAt: created.createdAt,
        totpEnabled: false,
      }

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.memberCreate,
        targetType: 'user',
        targetId: member.userId,
        metadata: { email: member.email, name: member.name, role: member.role },
        ip: clientIp(request),
      })

      return reply.send(member)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/members/invites', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireManager(session.role)

      const body = asRecord(request.body)
      const email = parseEmail(body.email)
      const name = parseName(body.name)
      const role = parseCreatableRole(body.role)

      const { invite, token } = await createOrgInvite(db, {
        orgId: session.org.id,
        email,
        name,
        role,
        createdBy: session.user.id,
      })

      // The invite link carries the one-time token: build it, hand it to the
      // admin once, and never log it. Email delivery is best-effort through
      // the mailer plug point (src/mailer.ts); with no provider configured
      // this is a no-op and the reply says so, so the UI tells the admin to
      // copy the link instead.
      const inviteUrl = inviteLinkUrl(token)
      const mailer = await createMailer(db)
      const publicUrlConfigured = configuredPublicOrigin() !== null
      let emailSent = false
      // Only an absolute link built from PUBLIC_URL may be emailed (see
      // configuredPublicOrigin). Without one the invite still works: the
      // admin gets a relative link and the web app completes it with the
      // origin they are actually browsing.
      if (mailer.configured && publicUrlConfigured) {
        try {
          await mailer.sendInvite({
            to: invite.email,
            name: invite.name,
            orgName: session.org.name,
            inviteUrl,
            expiresAt: invite.expiresAt,
          })
          emailSent = true
        } catch (err) {
          // A failed send must not lose the invite: the admin still gets the
          // link and can share it by hand.
          request.log.warn({ err }, 'failed to send invite email')
        }
      }

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.memberInviteCreate,
        targetType: 'invite',
        targetId: invite.id,
        metadata: { email: invite.email, name: invite.name, role: invite.role, emailSent },
        ip: clientIp(request),
      })

      return reply.send({ invite, inviteUrl, emailSent, mailerConfigured: mailer.configured, publicUrlConfigured })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/members/invites', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireManager(session.role)
      const invites = await listOrgInvites(db, session.org.id)
      return reply.send({ invites })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete<{ Params: { id: string } }>(
    '/api/members/invites/:id',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        requireManager(session.role)
        const id = readInviteId(request)
        // The invite's email is worth naming in the audit row; load it first
        // so a revoked invite is still identifiable after deletion.
        const existing = await db.get<{ email: string; name: string; role: string }>(
          'SELECT email, name, role FROM org_invites WHERE id = $1 AND org_id = $2',
          [id, session.org.id],
        )
        if (!existing) throw new NotFoundError('invite not found')
        await revokeOrgInvite(db, session.org.id, id)

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.memberInviteRevoke,
          targetType: 'invite',
          targetId: id,
          metadata: { email: existing.email, name: existing.name, role: existing.role },
          ip: clientIp(request),
        })
        return reply.send({ ok: true })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.post<{ Params: { userId: string } }>(
    '/api/members/:userId/password',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        requireManager(session.role)
        const body = asRecord(request.body)
        const result = await issueMemberRecovery(db, request, reply, session, readMemberId(request), offboarding, {
          request: 'password',
          clearTotpRequested: body.clearTotp === true,
          body,
        })
        return result === null ? reply : reply.send(result)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  // TOTP reset issues a recovery that forces re-enrollment; it never just
  // deletes the factor (#35). DELETE stays as an alias for older clients,
  // but it needs the same admin re-authentication body as the POST.
  const resetMemberTotp = async (
    request: FastifyRequest<{ Params: { userId: string } }>,
    reply: FastifyReply,
  ) => {
    try {
      const session = await requireSession(db, request)
      requireManager(session.role)
      const body = asRecord(request.body)
      const result = await issueMemberRecovery(db, request, reply, session, readMemberId(request), offboarding, {
        request: 'totp',
        clearTotpRequested: true,
        body,
      })
      return result === null ? reply : reply.send(result)
    } catch (err) {
      return sendError(reply, err)
    }
  }
  app.post<{ Params: { userId: string } }>('/api/members/:userId/totp/reset', resetMemberTotp)
  app.delete<{ Params: { userId: string } }>('/api/members/:userId/totp', resetMemberTotp)

  app.patch<{ Params: { userId: string } }>(
    '/api/members/:userId',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        requireManager(session.role)
        const userId = readMemberId(request)
        const { row, role, clearedAdminGroups } = await withTransaction(db, async (tx) => {
          // Every role mutation takes the same per-org row lock. In particular,
          // two owners demoting each other cannot both count two owners before
          // either UPDATE commits.
          await lockOrg(tx, session.org.id)
          const callerRole = await requireCurrentManager(tx, session)
          const row = await loadOrgMember(tx, session.org.id, userId)
          const role = parseRole(request.body)

          const [callerIsInstanceAdmin, targetIsInstanceAdmin] = await Promise.all([
            isInstanceAdmin(tx, session.user.id),
            isInstanceAdmin(tx, row.user_id),
          ])
          if (targetIsInstanceAdmin && !callerIsInstanceAdmin) {
            throw new ForbiddenError('only an instance admin can modify an instance admin role')
          }
          if (callerRole !== 'owner' && (row.role === 'owner' || role === 'owner')) {
            throw new ForbiddenError('only workspace owners can assign or modify owner roles')
          }

          // The last owner is the org's only remaining administrator-of-record;
          // demoting them would leave the org with nobody who can grant ownership.
          if (row.role === 'owner' && role !== 'owner') {
            await assertOrgKeepsAnOwner(tx, session.org.id)
          }

          // Settings is a manual appointment, and the seat says so
          // even when the role itself doesn't change (#38): an admin
          // who confirms a SCIM-granted admin here has appointed them
          // by hand, and the IdP dropping them from a group shouldn't
          // undo that. Demoting to member also clears their
          // admin-mapped group memberships, or the next group touch
          // would promote them straight back and the demotion would
          // look like it never happened.
          await tx.run(
            "UPDATE memberships SET role = $1, role_source = 'manual' WHERE org_id = $2 AND user_id = $3",
            [role, session.org.id, row.user_id],
          )
          const clearedAdminGroups =
            role === 'member'
              ? await clearAdminMappedGroupMemberships(tx, session.org.id, row.user_id)
              : 0
          return { row, role, clearedAdminGroups }
        })

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.memberRole,
          targetType: 'user',
          targetId: row.user_id,
          metadata: {
            email: row.email,
            from: row.role,
            to: role,
            ...(clearedAdminGroups > 0 ? { clearedAdminGroups } : {}),
          },
          ip: clientIp(request),
        })

        return reply.send({ ...rowToMember(row), role })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete<{ Params: { userId: string } }>(
    '/api/members/:userId',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        requireManager(session.role)
        const userId = readMemberId(request)
        const { row, cleanup } = await withTransaction(db, async (tx) => {
          // The owner count, target lookup and DELETE share this transaction and
          // the same org row lock used by PATCH.
          await lockOrg(tx, session.org.id)
          const callerRole = await requireCurrentManager(tx, session)
          const row = await loadOrgMember(tx, session.org.id, userId)

          if (row.user_id === session.user.id) {
            throw new BadRequestError('you cannot remove yourself from the organization')
          }

          const [callerIsInstanceAdmin, targetIsInstanceAdmin] = await Promise.all([
            isInstanceAdmin(tx, session.user.id),
            isInstanceAdmin(tx, row.user_id),
          ])
          if (targetIsInstanceAdmin && !callerIsInstanceAdmin) {
            throw new ForbiddenError('only an instance admin can remove an instance admin')
          }
          if (row.role === 'owner' && callerRole !== 'owner') {
            throw new ForbiddenError('only workspace owners can remove a workspace owner')
          }
          if (row.role === 'owner') {
            await assertOrgKeepsAnOwner(tx, session.org.id)
          }
          if (targetIsInstanceAdmin) {
            await assertRemovableInstanceAdmin(tx, row.user_id, session.org.id)
          }

          // Membership + org-scoped personal data cleanup (#30, #55, #56):
          // the user account (and any other orgs) stays intact.
          const cleanup = await cleanupOrgMemberData(
            tx,
            session.org.id,
            row.user_id,
            nowIso(),
            session.user.id,
          )
          return { row, cleanup }
        })

        // Only now that the removal has committed: cancel the member's live
        // runs and run setups in this org and wipe their ephemeral sessions
        // (#56). Doing it earlier would let a removal the protections above
        // refuse still kill that person's work.
        const liveWork = await offboardLiveMemberWork(offboarding, session.org.id, row.user_id)
        await teardownOffboardedOwnedDeviceWork(db, offboarding, session.org.id, cleanup)

        // Revoke active sessions if the user has no remaining org membership (#30).
        await revokeSessionsIfNoRemainingMemberships(db, row.user_id)

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.memberRemove,
          targetType: 'user',
          targetId: row.user_id,
          metadata: {
            email: row.email,
            role: row.role,
            ...offboardingAuditCounts(cleanup, liveWork),
          },
          ip: clientIp(request),
        })

        return reply.send({ ok: true })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}

/* ------------------------------------------------------------------------- */
/* Account recovery issuance (#35)                                           */
/* ------------------------------------------------------------------------- */

/**
 * The target checks both resets share, run once before the admin is asked to
 * re-authenticate (so a refused target never burns their TOTP code) and
 * again inside the issuing transaction under the org and user locks.
 */
async function loadRecoveryTarget(
  db: Db,
  session: SessionUser,
  userId: string,
  kind: 'password' | 'totp',
  lockUser: boolean,
): Promise<{ row: MemberRow; passwordHash: string; totpEnabled: boolean }> {
  const row = await loadOrgMember(db, session.org.id, userId)
  const [callerIsInstanceAdmin, targetIsInstanceAdmin] = await Promise.all([
    isInstanceAdmin(db, session.user.id),
    isInstanceAdmin(db, row.user_id),
  ])
  if (targetIsInstanceAdmin && !callerIsInstanceAdmin) {
    throw new ForbiddenError(
      kind === 'password'
        ? 'only an instance admin can reset an instance admin password'
        : 'only an instance admin can reset two-factor authentication for an instance admin',
    )
  }
  if (row.role === 'owner' && session.role !== 'owner') {
    throw new ForbiddenError(
      kind === 'password'
        ? 'only workspace owners can reset a workspace owner password'
        : 'only workspace owners can reset two-factor authentication for a workspace owner',
    )
  }
  if (!callerIsInstanceAdmin && (await hasOtherOrgMembership(db, row.user_id, session.org.id))) {
    throw new ConflictError(
      kind === 'password'
        ? 'cannot reset password for a user belonging to multiple workspaces; ask an instance admin'
        : 'cannot reset two-factor authentication for a user belonging to multiple workspaces; ask an instance admin',
    )
  }
  const userRow = await db.get<{ password_hash: string }>(
    `SELECT password_hash FROM users WHERE id = $1${lockUser ? ' FOR UPDATE' : ''}`,
    [row.user_id],
  )
  if (!userRow) throw new NotFoundError('member not found')
  const totpEnabled = Boolean(row.totp_enabled)
  if (kind === 'password' && isSsoOnlyPasswordHash(userRow.password_hash)) {
    throw new ConflictError(
      'this single sign-on account has no password; manage access in your identity provider',
    )
  }
  if (kind === 'totp' && !totpEnabled) {
    throw new ConflictError('two-factor authentication is not enabled for this member')
  }
  return { row, passwordHash: userRow.password_hash, totpEnabled }
}

/**
 * Re-authenticate the admin before a reset (#35): a hijacked session cookie
 * on its own must not be able to start a member's recovery. Password when
 * the admin has one, plus a current authenticator code when they have TOTP
 * (consumed through the same durable per-account budget as login). An
 * SSO-only admin with no authenticator has nothing to re-authenticate with,
 * so the reset is refused rather than waved through.
 */
async function reauthenticateAdmin(
  db: Db,
  adminId: string,
  body: Record<string, unknown>,
): Promise<void> {
  const [account, totpRow] = await Promise.all([
    db.get<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [adminId]),
    getUserTotpRow(db, adminId),
  ])
  if (!account) throw new UnauthorizedError('account not found')
  const totpEnabled = totpRow !== undefined && totpRow.enabled !== 0
  const hasPassword = account.password_hash.startsWith('scrypt$')
  if (!hasPassword && !totpEnabled) {
    throw new ConflictError(
      'your account has no password or authenticator to re-authenticate with; ask an administrator who does to issue this recovery',
    )
  }
  if (hasPassword) {
    const adminPassword = typeof body.adminPassword === 'string' ? body.adminPassword : ''
    if (!adminPassword) {
      throw new BadRequestError('your own password is required to confirm this reset')
    }
    if (!verifyPassword(adminPassword, account.password_hash)) {
      throw new UnauthorizedError('your password is incorrect')
    }
  }
  if (totpEnabled) {
    const code = typeof body.adminTotpCode === 'string' ? body.adminTotpCode : ''
    const check = await verifyAndConsumeUserTotp(db, adminId, code)
    if (check.required && check.locked) {
      throw new HttpError(429, 'too many two-factor attempts; try again later')
    }
    if (!check.required || !check.valid) {
      throw new UnauthorizedError(
        'a valid authenticator or recovery code for your own account is required to confirm this reset',
      )
    }
  }
}

/**
 * Issue a member recovery and deliver it the only way the plan allows (see
 * src/account-recovery.ts): emailed to the member whenever a provider is
 * configured, a copyable link only when no mailer exists *and* a surviving
 * factor still gates redemption, and refused when neither is true.
 */
async function issueMemberRecovery(
  db: Db,
  request: FastifyRequest,
  reply: FastifyReply,
  session: SessionUser,
  userId: string,
  offboarding: MemberOffboardingDeps,
  input: { request: 'password' | 'totp'; clearTotpRequested: boolean; body: Record<string, unknown> },
): Promise<Record<string, unknown> | null> {
  const kind = input.request
  const precheck = await loadRecoveryTarget(db, session, userId, kind, false)
  if ('password' in input.body) {
    throw new BadRequestError(
      'administrators cannot set a member password; this endpoint issues a recovery the member completes themselves',
    )
  }
  const planned = planRecovery({
    request: kind,
    clearTotpRequested: input.clearTotpRequested,
    totpEnabled: precheck.totpEnabled,
    passwordHash: precheck.passwordHash,
  })
  const mailer = await createMailer(db)
  // An emailed link needs a configured PUBLIC_URL as well as a mailer: the
  // hub must not guess its own address from the request (see
  // configuredPublicOrigin). A factor-gated recovery falls back to the
  // copyable relative link, exactly as it does with no mailer; an
  // email-only one has no safe fallback, so it's refused before the admin
  // burns a two-factor code on re-authentication.
  const publicOrigin = configuredPublicOrigin()
  if (planned.proof === 'none' && !mailer.configured) {
    throw new ConflictError(
      'this recovery has no surviving factor to verify, so its link can only go to the member\u2019s own email address — configure email in Settings \u2192 Instance \u2192 Email first',
    )
  }
  if (planned.proof === 'none' && publicOrigin === null) {
    throw new ConflictError(
      'this recovery has no surviving factor to verify, so its link can only go to the member\u2019s own email address — but PUBLIC_URL is not set, so the hub does not know the address members reach it at and will not guess one from the request. Set PUBLIC_URL to this hub\u2019s https:// origin and restart, then try again',
    )
  }
  const delivery: 'email' | 'link' = mailer.configured && publicOrigin !== null ? 'email' : 'link'

  // Password guessing against a hijacked admin session gets the same
  // per-user and per-IP budget the backup routes allow, counted before any
  // credential is checked so wrong guesses cost budget too.
  if (enforceAdminReauthRateLimit(request, reply, session.user.id)) return null
  await reauthenticateAdmin(db, session.user.id, input.body)

  const issued = await withTransaction(db, async (tx) => {
    await lockOrg(tx, session.org.id)
    const callerRole = await requireCurrentManager(tx, session)
    const target = await loadRecoveryTarget(tx, { ...session, role: callerRole }, userId, kind, true)
    const plan: RecoveryPlan = planRecovery({
      request: kind,
      clearTotpRequested: input.clearTotpRequested,
      totpEnabled: target.totpEnabled,
      passwordHash: target.passwordHash,
    })
    if (delivery === 'link' && plan.proof === 'none') {
      throw new ConflictError('account security changed; please try the reset again')
    }
    const recovery = await insertRecovery(tx, {
      userId: target.row.user_id,
      orgId: session.org.id,
      createdBy: session.user.id,
      plan,
    })
    return { ...recovery, target, plan }
  })

  const recoveryUrl = recoveryLinkUrl(issued.token)
  if (delivery === 'email') {
    try {
      await mailer.sendEmail({
        to: issued.target.row.email,
        subject: 'Recover your Overseeker account',
        text: [
          `Hi ${issued.target.row.name},`,
          '',
          `An administrator of ${session.org.name} started account recovery for you.`,
          'Your existing sessions have been signed out, and you cannot sign in again until you finish.',
          '',
          `Finish recovery here (the link works once and expires ${issued.expiresAt}):`,
          recoveryUrl,
          '',
          'If you were not expecting this, contact your administrator. Do not forward this link to anyone.',
        ].join('\n'),
      })
    } catch (err) {
      // An undelivered token must not leave the member locked out.
      request.log.warn({ err }, 'failed to send recovery email')
      await rollbackUndeliveredRecovery(db, {
        id: issued.id,
        userId: issued.target.row.user_id,
        priorPasswordHash: issued.target.passwordHash,
        supersededRecovery: issued.superseded,
      })
      throw new HttpError(
        502,
        'could not email the recovery link, so nothing was changed; check the email provider and try again',
      )
    }
  }

  // The hold stops work, not just sign-ins. Sessions died in the issuing
  // transaction, but a run already in flight keeps spending tokens and
  // writing to the member's device, and an ephemeral session keeps its
  // transcript in memory — exactly what a compromised account's attacker
  // would be using. Cancel both through the offboarding hook, in every org
  // the member belongs to, because the hold is global. This is a hold, not
  // a removal: devices stay connected and no credential is deleted, and
  // scheduled tasks and queued prompts keep their rows for the run starter
  // to refuse until recovery finishes. It runs after a successful email on
  // purpose — an undelivered recovery rolls back above, and a rollback
  // must not leave the member's work cancelled for a reset that never
  // happened. New starts can't slip into that window either: the recovery
  // row committed before the email, and the starter refuses while it exists.
  const memberOrgs = await db.all<{ org_id: string }>(
    'SELECT org_id FROM memberships WHERE user_id = $1',
    [issued.target.row.user_id],
  )
  const liveWork = { runsCancelled: 0, runStartsCancelled: 0, ephemeralSessionsDisposed: 0 }
  for (const { org_id: memberOrgId } of memberOrgs) {
    const cancelled = await offboardLiveMemberWork(
      offboarding,
      memberOrgId,
      issued.target.row.user_id,
      'recovery',
    )
    liveWork.runsCancelled += cancelled.runsCancelled
    liveWork.runStartsCancelled += cancelled.runStartsCancelled
    liveWork.ephemeralSessionsDisposed += cancelled.ephemeralSessionsDisposed
  }

  await writeAudit(db, {
    orgId: session.org.id,
    actorUserId: session.user.id,
    action: kind === 'password' ? MEMBER_PASSWORD_RESET_ACTION : AUDIT_ACTIONS.memberTotpReset,
    targetType: 'user',
    targetId: issued.target.row.user_id,
    metadata: {
      email: issued.target.row.email,
      delivery,
      proof: issued.plan.proof,
      resetPassword: issued.plan.resetPassword,
      clearTotp: issued.plan.clearTotp,
      expiresAt: issued.expiresAt,
      ...offboardingAuditCounts(liveWork),
    },
    ip: clientIp(request),
  })

  return {
    ok: true,
    // The old factor stays enabled until the member completes re-enrollment.
    totpEnabled: issued.target.totpEnabled,
    recovery: {
      delivery,
      emailSent: delivery === 'email',
      proof: issued.plan.proof,
      requiresNewPassword: issued.plan.resetPassword,
      requiresTotpEnrollment: issued.plan.clearTotp,
      expiresAt: issued.expiresAt,
      ...(delivery === 'link' ? { recoveryUrl } : {}),
    },
  }
}

/**
 * The hub's configured public origin, or null when `PUBLIC_URL` is unset or
 * isn't a usable http(s) URL.
 *
 * Bearer links — recovery and invite — are built from this and never from
 * the request. A `Host` header is caller-controlled, so deriving the host
 * from the request let whoever triggered a reset have a genuine,
 * single-use recovery token emailed to the member inside a link pointing
 * at a page the caller controls; one click and the fragment is theirs.
 * Without a configured origin the hub honestly doesn't know the address
 * members reach it at, so it doesn't email a guess: copyable links stay
 * relative and the web app, which does know its own origin, completes them.
 */
export function configuredPublicOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.PUBLIC_URL?.trim()
  if (!raw) return null
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null
  } catch {
    return null
  }
}

/**
 * The recovery link, with the token in the fragment so browsers never send
 * it to the server (and it can't land in a request log). Absolute only
 * when PUBLIC_URL is configured; relative otherwise, and a relative one is
 * never emailed.
 */
function recoveryLinkUrl(token: string): string {
  return `${configuredPublicOrigin() ?? ''}/#recovery=${encodeURIComponent(token)}`
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

/** Map a `memberships`+`users` join row onto the API shape. */
export function rowToMember(row: MemberRow): Member {
  return {
    userId: row.user_id,
    email: row.email,
    name: row.name,
    role: row.role,
    createdAt: row.created_at,
    totpEnabled: Boolean(row.totp_enabled),
  }
}

async function isInstanceAdmin(db: Db, userId: string): Promise<boolean> {
  const row = await db.get<{ x: number }>(
    'SELECT 1 AS x FROM instance_admins WHERE user_id = $1',
    [userId],
  )
  return Boolean(row)
}

async function hasOtherOrgMembership(db: Db, userId: string, orgId: string): Promise<boolean> {
  const row = await db.get<{ x: number }>(
    'SELECT 1 AS x FROM memberships WHERE user_id = $1 AND org_id <> $2 LIMIT 1',
    [userId, orgId],
  )
  return Boolean(row)
}

/**
 * Prevent bricking deployment administration: refuse removing an instance admin's
 * last org membership when no other instance admin with an active membership exists.
 */
async function assertRemovableInstanceAdmin(
  db: Db,
  userId: string,
  orgId: string,
): Promise<void> {
  // Serialize with concurrent instance-admin revocations, transfers, and removals
  // on the same schema_migrations sentinel row used by ensureFirstInstanceAdmin /
  // revokeInstanceAdmin / transferInstanceAdmin.
  const lock = await db.get(
    'SELECT version FROM schema_migrations WHERE version = $1 FOR UPDATE',
    [SCHEMA_VERSION],
  )
  if (!lock) throw new Error('schema migration sentinel is missing; run migrate() first')
  if (await hasOtherOrgMembership(db, userId, orgId)) return
  const other = await db.get<{ count: number | string }>(
    `SELECT COUNT(*) AS count
       FROM instance_admins ia
      WHERE ia.user_id <> $1
        AND EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = ia.user_id)`,
    [userId],
  )
  if (Number(other?.count ?? 0) < 1) {
    throw new ConflictError('cannot remove the last instance admin from their only organization')
  }
}

function isOrgAdmin(role: Role): boolean {
  return role === 'owner' || role === 'admin'
}

/** Members cannot manage members at all; owners/admins can. */
function requireManager(role: Role): void {
  if (!isOrgAdmin(role)) throw new ForbiddenError('members can only be managed by owners and admins')
}

/**
 * Serialise membership mutations for one org on both pg and PGlite. Callers use
 * the transaction handle for the lock, subsequent owner check and mutation.
 */
async function lockOrg(tx: Db, orgId: string): Promise<void> {
  await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [orgId])
}

/**
 * The caller's current manager role, re-read inside the mutating
 * transaction rather than trusted from the session snapshot. The session
 * was read before re-authentication or any other await, so a demotion or
 * removal landing in that span must not still issue a recovery, change a
 * role or remove someone. Callers hold the org lock, which serializes the
 * member routes; the membership row lock also catches a SCIM demotion,
 * which doesn't take the org lock. Checks that depend on the caller being
 * an owner use this role, so an owner demoted to admin in the meantime
 * loses owner-only rights at the same moment.
 */
async function requireCurrentManager(tx: Db, session: SessionUser): Promise<Role> {
  const caller = await tx.get<{ role: Role }>(
    'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2 FOR UPDATE',
    [session.org.id, session.user.id],
  )
  if (!caller || !isOrgAdmin(caller.role)) {
    throw new ForbiddenError('you are no longer an owner or admin of this organization')
  }
  return caller.role
}

/**
 * Load the target membership inside `orgId`, or throw `404`. Foreign users are
 * indistinguishable from unknown ones: the query is org-scoped, never global.
 */
async function loadOrgMember(db: Db, orgId: string, userId: string): Promise<MemberRow> {
  const row = await db.get<MemberRow>(`${MEMBER_SELECT} WHERE m.org_id = $1 AND m.user_id = $2`, [
    orgId,
    userId,
  ])
  if (!row) throw new NotFoundError('member not found')
  return row
}

/**
 * Throw `409` when `orgId` has only one owner left. Callers hold the org row
 * lock and invoke this on the same transaction handle as the following write,
 * making the check-and-mutation atomic against other member role/delete routes.
 */
async function assertOrgKeepsAnOwner(db: Db, orgId: string): Promise<void> {
  const row = await db.get<{ owner_count: number | string }>(
    `SELECT COUNT(*) AS owner_count FROM memberships WHERE org_id = $1 AND role = 'owner'`,
    [orgId],
  )
  if (Number(row?.owner_count ?? 0) <= 1) {
    throw new ConflictError('the organization must keep at least one owner')
  }
}

function readMemberId(request: FastifyRequest): string {
  const raw = (request.params as { userId?: unknown } | undefined)?.userId
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new BadRequestError('member id is required')
  }
  return raw
}

function readInviteId(request: FastifyRequest): string {
  const raw = (request.params as { id?: unknown } | undefined)?.id
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new BadRequestError('invite id is required')
  }
  return raw
}

/**
 * The invite-accept link (`/#invite=<token>`) handed to the admin once.
 *
 * The token rides in the fragment, exactly like a recovery link
 * (#41). It used to sit in the query string, which meant every hub
 * request log and every proxy in front of the hub held a live invite
 * for its whole seven days — at admin role, if that's what the invite
 * was for. Browsers don't send fragments, so now nothing between the
 * invitee and the hub sees it, and the web app reads it out of the
 * address bar and posts it in a body. The logger redacts sensitive
 * query parameters too (src/logging.ts), which covers links issued
 * before this change.
 *
 * Same origin rule as recovery links: absolute only from a configured
 * `PUBLIC_URL`, relative otherwise, and never derived from the
 * request's `Host` header.
 */
function inviteLinkUrl(token: string): string {
  return `${configuredPublicOrigin() ?? ''}/#invite=${encodeURIComponent(token)}`
}

/** Normalise and validate an email; the same shape `/api/auth/login` expects. */
function parseEmail(value: unknown): string {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (
    email.length === 0 ||
    email.length > MAX_MEMBER_EMAIL_LENGTH ||
    !/^[^\s@]+@[^\s@]+$/.test(email)
  ) {
    throw new BadRequestError('a valid email is required')
  }
  return email
}

/** Trimmed, non-empty display name within the max length. */
function parseName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : ''
  if (name.length === 0) throw new BadRequestError('name is required')
  if (name.length > MAX_MEMBER_NAME_LENGTH) {
    throw new BadRequestError(`name must be ${MAX_MEMBER_NAME_LENGTH} characters or fewer`)
  }
  return name
}

/** Same password policy as self-registration; never trim the secret. */
function parsePassword(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new BadRequestError('password is required')
  }
  if (value.length < MIN_PASSWORD_LENGTH || value.length > MAX_PASSWORD_LENGTH) {
    throw new BadRequestError(
      `password must be between ${MIN_PASSWORD_LENGTH} and ${MAX_PASSWORD_LENGTH} characters`,
    )
  }
  return value
}

/** POST role: `admin`/`member`, defaulting to `member`; `owner` is a `400`. */
function parseCreatableRole(value: unknown): 'admin' | 'member' {
  if (value === undefined || value === null) return 'member'
  if (value === 'admin' || value === 'member') return value
  throw new BadRequestError(`role must be one of: ${CREATABLE_ROLES.join(', ')}`)
}

/** PATCH role: required, one of `owner`/`admin`/`member`. */
function parseRole(body: unknown): Role {
  const record = asRecord(body)
  const value = record.role
  if (value === undefined || value === null) throw new BadRequestError('role is required')
  if (typeof value === 'string' && MANAGED_ROLES.includes(value as Role)) return value as Role
  throw new BadRequestError(`role must be one of: ${MANAGED_ROLES.join(', ')}`)
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
