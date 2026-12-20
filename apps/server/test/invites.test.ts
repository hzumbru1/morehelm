/**
 * Email invitation + admin password-reset tests (slice 5).
 *
 * Runs on an isolated in-memory PGlite Postgres (see helpers/db.ts) and wires
 * the auth + member routes directly, so the suite does not depend on the HTTP
 * integration in app.ts.
 *
 * Covered:
 *  - POST /api/members/invites: owner/admin RBAC, the one-time invite link in
 *    the create reply (with `emailSent: false, mailerConfigured: false` — no
 *    email provider is configured), the token never appearing in the invite
 *    row, the list, or the audit log;
 *  - POST /api/auth/invites/accept: creates the account + membership, signs
 *    the user in, is single-use (second accept is 400), and refuses
 *    unknown/expired/revoked tokens with an indistinguishable 400;
 *  - POST /api/members/:userId/password: sets a new password, revokes the
 *    target's sessions, is audited, and never returns the password.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import {
  MEMBER_PASSWORD_RESET_ACTION,
  registerMemberRoutes,
  type Member,
} from '../src/routes/members.js'

interface SessionUserBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string; slug: string }
  role: string
}

interface TestUser {
  id: string
  email: string
  orgId: string
  cookie: string
}

interface InviteBody {
  id: string
  orgId: string
  email: string
  name: string
  role: string
  expiresAt: string
  createdBy: string
  createdAt: string
  status: string
  usedAt: string | null
  token?: string
  tokenHash?: string
}

interface InviteCreateBody {
  invite?: InviteBody
  inviteUrl?: string
  emailSent?: boolean
  mailerConfigured?: boolean
  error?: string
}

interface InviteListBody {
  invites: InviteBody[]
  error?: string
}

interface AuditRow {
  action: string
  org_id: string
  actor_user_id: string | null
  target_type: string | null
  target_id: string | null
  metadata_json: string | null
}

interface ErrorBody {
  error?: string
}

let db: Db
let app: FastifyInstance

async function buildApp(): Promise<FastifyInstance> {
  const next = Fastify()
  await next.register(cookie)
  registerAuthRoutes(next, db)
  registerMemberRoutes(next, db)
  await next.ready()
  return next
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function registerUser(email: string, name: string): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password12345', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, email: body.user.email, orgId: body.org.id, cookie: sessionCookie(res) }
}

/** Move an already-registered user into `orgId` with `role` (single membership). */
async function joinOrg(user: TestUser, orgId: string, role: string): Promise<void> {
  await db.run('DELETE FROM memberships WHERE user_id = $1', [user.id])
  await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
    orgId,
    user.id,
    role,
  ])
}

async function createInvite(
  caller: TestUser,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: InviteCreateBody; raw: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/members/invites',
    headers: { cookie: caller.cookie },
    payload,
  })
  return { status: res.statusCode, body: res.json() as InviteCreateBody, raw: res.body }
}

async function acceptInvite(
  token: string,
  password: string,
): Promise<{ status: number; body: SessionUserBody & ErrorBody; raw: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/invites/accept',
    payload: { token, password },
  })
  return { status: res.statusCode, body: res.json() as SessionUserBody & ErrorBody, raw: res.body }
}

function tokenFromUrl(inviteUrl: string): string {
  const parsed = new URL(inviteUrl, 'http://localhost')
  return new URLSearchParams(parsed.hash.replace(/^#/, '')).get('invite') ?? ''
}

beforeEach(async () => {
  db = await createTestDb()
  app = await buildApp()
  resetRateLimits()
})

afterEach(async () => {
  await app.close()
})

describe('invites', () => {
  it('owner creates an invite: link returned once, no mailer, token never stored in clear', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')

    const { status, body, raw } = await createInvite(owner, {
      email: 'teammate@example.com',
      name: 'Teammate',
      role: 'member',
    })
    expect(status).toBe(200)
    expect(body.invite?.email).toBe('teammate@example.com')
    expect(body.invite?.status).toBe('pending')
    expect(body.invite?.token).toBeUndefined()
    expect(body.invite?.tokenHash).toBeUndefined()
    expect(body.emailSent).toBe(false)
    expect(body.mailerConfigured).toBe(false)
    expect(body.inviteUrl).toMatch(/\/#invite=[A-Za-z0-9_-]+$/)
    expect(raw).not.toContain('token_hash')

    // The stored row holds only a hash.
    const rows = await db.all<{ token_hash: string }>(
      'SELECT token_hash FROM org_invites WHERE id = $1',
      [body.invite?.id],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(rows[0].token_hash).not.toContain(tokenFromUrl(body.inviteUrl ?? ''))

    const list = await app.inject({
      method: 'GET',
      url: '/api/members/invites',
      headers: { cookie: owner.cookie },
    })
    expect(list.statusCode).toBe(200)
    const listed = (list.json() as InviteListBody).invites
    expect(listed).toHaveLength(1)
    expect(listed[0].status).toBe('pending')
    expect(list.body).not.toContain('token_hash')
  })

  it('a member cannot create invites; accepting an invite for a taken email is a 409', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')
    const member = await registerUser('member@example.com', 'Member')
    await joinOrg(member, owner.orgId, 'member')

    const forbidden = await createInvite(member, {
      email: 'x@example.com',
      name: 'X',
      role: 'member',
    })
    expect(forbidden.status).toBe(403)

    // Creating an invite for an existing member's email succeeds (the admin
    // may not know); the 409 surfaces when the invite is redeemed, because
    // the account already exists.
    const created = await createInvite(owner, {
      email: 'member@example.com',
      name: 'Member',
      role: 'member',
    })
    expect(created.status).toBe(200)
    const taken = await acceptInvite(tokenFromUrl(created.body.inviteUrl ?? ''), 'password12345')
    expect(taken.status).toBe(409)
  })

  it('accept creates the account + membership, signs in, and is single-use', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')
    const { body } = await createInvite(owner, {
      email: 'new@example.com',
      name: 'New',
      role: 'member',
    })
    const token = tokenFromUrl(body.inviteUrl ?? '')
    expect(token.length).toBeGreaterThan(20)

    const accepted = await acceptInvite(token, 'newpassword12345')
    expect(accepted.status).toBe(200)
    expect(accepted.body.user.email).toBe('new@example.com')
    expect(accepted.body.org.id).toBe(owner.orgId)
    expect(accepted.body.role).toBe('member')

    // The invite is spent: a second accept is a 400, like an unknown token.
    const again = await acceptInvite(token, 'newpassword12345')
    expect(again.status).toBe(400)
    const unknown = await acceptInvite('no-such-token', 'newpassword12345')
    expect(unknown.status).toBe(400)
    expect(again.body.error).toBe(unknown.body.error)

    const rows = await db.all<{ status: string }>(
      "SELECT CASE WHEN used_at IS NOT NULL THEN 'used' ELSE 'pending' END AS status FROM org_invites WHERE id = $1",
      [body.invite?.id],
    )
    expect(rows[0].status).toBe('used')
  })

  it('expired and revoked invites are refused with the same 400', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')
    const first = await createInvite(owner, {
      email: 'a@example.com',
      name: 'A',
      role: 'member',
    })
    const second = await createInvite(owner, {
      email: 'b@example.com',
      name: 'B',
      role: 'member',
    })

    // Expire the first invite by moving its deadline into the past.
    await db.run('UPDATE org_invites SET expires_at = $1 WHERE id = $2', [
      new Date(Date.now() - 1000).toISOString(),
      first.body.invite?.id,
    ])
    const expired = await acceptInvite(tokenFromUrl(first.body.inviteUrl ?? ''), 'password12345')
    expect(expired.status).toBe(400)

    // Revoke the second invite, then try to accept it.
    const revoked = await app.inject({
      method: 'DELETE',
      url: `/api/members/invites/${second.body.invite?.id}`,
      headers: { cookie: owner.cookie },
    })
    expect(revoked.statusCode).toBe(200)
    const afterRevoke = await acceptInvite(tokenFromUrl(second.body.inviteUrl ?? ''), 'password12345')
    expect(afterRevoke.status).toBe(400)
    expect(afterRevoke.body.error).toBe(expired.body.error)
  })

  it('audit trail records invite create/revoke/accept without the token', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')
    const { body } = await createInvite(owner, {
      email: 'audit@example.com',
      name: 'Audit',
      role: 'admin',
    })
    const token = tokenFromUrl(body.inviteUrl ?? '')
    await acceptInvite(token, 'password12345')

    const rows = await db.all<AuditRow>(
      'SELECT action, org_id, actor_user_id, target_type, target_id, metadata_json FROM audit_events WHERE org_id = $1 ORDER BY created_at',
      [owner.orgId],
    )
    const actions = rows.map((row) => row.action)
    expect(actions).toContain(AUDIT_ACTIONS.memberInviteCreate)
    expect(actions).toContain(AUDIT_ACTIONS.memberInviteAccept)
    for (const row of rows) {
      expect(row.metadata_json ?? '').not.toContain(token)
    }
  })

  it('blocks creating and accepting password invites when org requireSsoLogin is enabled (NEW-15)', async () => {
    const owner = await registerUser('owner-sso@example.com', 'Owner SSO')

    // Create a pending invite BEFORE enabling requireSsoLogin
    const pending = await createInvite(owner, {
      email: 'pending-sso@example.com',
      name: 'Pending SSO',
      role: 'member',
    })
    expect(pending.status).toBe(200)
    const pendingToken = tokenFromUrl(pending.body.inviteUrl ?? '')

    // Enable require_sso_login on the org
    await db.run(
      `INSERT INTO org_governance_policies (org_id, require_sso_login, updated_at)
       VALUES ($1, 1, '2026-12-16T00:00:00Z')
       ON CONFLICT (org_id) DO UPDATE SET require_sso_login = 1`,
      [owner.orgId],
    )

    // The owner is signed in through the provider, as anybody in an
    // SSO-only workspace now has to be (#36); a password session
    // wouldn't resolve at all.
    await db.run("UPDATE sessions SET auth_method = 'oidc' WHERE user_id = $1", [owner.id])

    // New password invite creation is forbidden (403)
    const blockedCreate = await createInvite(owner, {
      email: 'blocked@example.com',
      name: 'Blocked',
      role: 'member',
    })
    expect(blockedCreate.status).toBe(403)

    // Pre-existing pending invite cannot be accepted to bypass requireSsoLogin (403)
    const blockedAccept = await acceptInvite(pendingToken, 'password12345')
    expect(blockedAccept.status).toBe(403)

    // No user was created and the invite remains unredeemed
    expect(
      await db.get('SELECT 1 FROM users WHERE email = $1', ['pending-sso@example.com']),
    ).toBeUndefined()
    const inviteRow = await db.get<{ used_at: string | null }>(
      'SELECT used_at FROM org_invites WHERE id = $1',
      [pending.body.invite?.id],
    )
    expect(inviteRow?.used_at).toBeNull()
  })
})

describe('admin password reset', () => {
  it('issues a gated recovery, revokes sessions, is audited, and never sets a password (#35)', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')
    const member = await registerUser('member@example.com', 'Member')
    await joinOrg(member, owner.orgId, 'member')

    // The old "admin chooses the password" shape is refused, and a member
    // with no authenticator can't be recovered by link at all (email only).
    const chosen = await app.inject({
      method: 'POST',
      url: `/api/members/${member.id}/password`,
      headers: { cookie: owner.cookie },
      payload: { password: 'brandnewpassword1', adminPassword: 'password12345' },
    })
    expect(chosen.statusCode).toBe(400)
    const noFactor = await app.inject({
      method: 'POST',
      url: `/api/members/${member.id}/password`,
      headers: { cookie: owner.cookie },
      payload: { adminPassword: 'password12345' },
    })
    expect(noFactor.statusCode).toBe(409)

    await db.run(
      `INSERT INTO user_totp (user_id, secret_ciphertext, enabled, recovery_hashes_json, enabled_at, updated_at)
       VALUES ($1, 'v1:fake:cipher', 1, '[]', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z')`,
      [member.id],
    )
    const res = await app.inject({
      method: 'POST',
      url: `/api/members/${member.id}/password`,
      headers: { cookie: owner.cookie },
      payload: { adminPassword: 'password12345' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json().recovery).toMatchObject({ delivery: 'link', proof: 'totp' })

    // The member's old session is dead and no password the admin knows works.
    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: member.cookie },
    })
    expect(me.statusCode).toBe(401)
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'member@example.com', password: 'brandnewpassword1' },
    })
    expect(loginRes.statusCode).toBe(401)

    const rows = await db.all<AuditRow>(
      'SELECT action, target_id, metadata_json FROM audit_events WHERE org_id = $1 AND action = $2',
      [owner.orgId, MEMBER_PASSWORD_RESET_ACTION],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].target_id).toBe(member.id)
    expect(rows[0].metadata_json ?? '').not.toContain('brandnewpassword1')
    expect(rows[0].metadata_json ?? '').not.toContain('#recovery=')
  })

  it('a member cannot reset another member’s password', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')
    const member = await registerUser('member@example.com', 'Member')
    await joinOrg(member, owner.orgId, 'member')

    const forbidden = await app.inject({
      method: 'POST',
      url: `/api/members/${owner.id}/password`,
      headers: { cookie: member.cookie },
      payload: { password: 'brandnewpassword1' },
    })
    expect(forbidden.statusCode).toBe(403)
  })
})
