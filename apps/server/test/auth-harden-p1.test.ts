/**
 * Adversarial-review regressions for the Phase 1 auth/identity seams. The
 * tests walk the attacks a fresh reviewer ran for real, not just the guards:
 *
 *   - an org admin mints a SCIM token, rewrites a member's login/recovery
 *     email to an address they control, then collects the email-only
 *     recovery (#35) and becomes the member;
 *   - a poisoned `Host` header aims an emailed recovery or invite token at
 *     a page the caller controls;
 *   - a demoted admin's SCIM token keeps deprovisioning people and re-adds
 *     its creator to an admin-mapped group;
 *   - SCIM demotes an instance admin, or reactivates a removed one and
 *     hands back the membership instance access needs;
 *   - a recovery hold leaves live runs, ephemeral transcripts and scheduled
 *     work running, and removing one membership lifts the global hold.
 *
 * One fix here has no deterministic test, on purpose: invite acceptance
 * now takes the org lock before the invite row, in the same order removal
 * takes them. That interleaving needs two real Postgres connections, and
 * the embedded test database is a single writer, so a "concurrent" test
 * would pass whatever the code did. The lock order is the fix; a fake race
 * would only pretend to prove it. The caller re-read on recovery issuance
 * is testable, by demoting the admin after their session lookup.
 */
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createSessionIfNoPendingRecovery } from '../src/account-recovery.js'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { cleanupOrgMemberData } from '../src/member-cleanup.js'
import { createTestDb } from './helpers/db.js'
import { startMockSmtpServer, type MockSmtpServer } from './helpers/mock-smtp.js'

const PASSWORD = 'password12345'
const SECRET_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

interface TestUser {
  id: string
  email: string
  orgId: string
  cookie: string
}

let db: Db
let app: FastifyInstance
let smtp: MockSmtpServer | null = null

beforeEach(async () => {
  process.env.INSTANCE_SECRET_KEY = SECRET_KEY
  delete process.env.SMTP_URL
  delete process.env.SMTP_FROM
  delete process.env.PUBLIC_URL
  delete process.env.AUTH_RATE_LIMIT_MAX
  resetRateLimits()
  db = await createTestDb()
  app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
  await app.ready()
})

afterEach(async () => {
  await smtp?.close()
  smtp = null
  delete process.env.SMTP_URL
  delete process.env.SMTP_FROM
  delete process.env.PUBLIC_URL
  delete process.env.AUTH_RATE_LIMIT_MAX
  await app.close()
  await db.close()
})

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function login(email: string, password = PASSWORD) {
  resetRateLimits()
  return app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } })
}

async function makeUser(
  email: string,
  name: string,
  placement?: { orgId: string; role: string },
): Promise<TestUser> {
  resetRateLimits()
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: PASSWORD, name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  const user: TestUser = { id: body.user.id, email, orgId: body.org.id, cookie: sessionCookie(res) }
  if (placement) {
    await db.run('DELETE FROM memberships WHERE user_id = $1', [user.id])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      placement.orgId,
      user.id,
      placement.role,
    ])
    user.orgId = placement.orgId
    user.cookie = sessionCookie(await login(email))
  }
  return user
}

async function mintScimToken(caller: TestUser, name = 'IdP'): Promise<{ authorization: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/org/scim/tokens',
    headers: { cookie: caller.cookie },
    payload: { name, password: PASSWORD },
  })
  expect(res.statusCode).toBe(201)
  return { authorization: `Bearer ${(res.json() as { bearerToken: string }).bearerToken}` }
}

function scimPatch(auth: { authorization: string }, path: string, operations: unknown[]) {
  return app.inject({
    method: 'PATCH',
    url: path,
    headers: { ...auth, 'content-type': 'application/scim+json' },
    payload: JSON.stringify({
      schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'],
      Operations: operations,
    }),
  })
}

function scimJson(
  auth: { authorization: string },
  method: 'POST' | 'PUT',
  path: string,
  body: Record<string, unknown>,
) {
  return app.inject({
    method,
    url: path,
    headers: { ...auth, 'content-type': 'application/scim+json' },
    payload: JSON.stringify(body),
  })
}

async function enableMailer(publicUrl?: string): Promise<MockSmtpServer> {
  smtp = await startMockSmtpServer()
  process.env.SMTP_URL = `smtp://127.0.0.1:${smtp.port}`
  process.env.SMTP_FROM = 'hub@example.com'
  if (publicUrl) process.env.PUBLIC_URL = publicUrl
  return smtp
}

async function auditMetadata(action: string, targetId: string): Promise<Record<string, unknown>> {
  const row = await db.get<{ metadata_json: string }>(
    'SELECT metadata_json FROM audit_events WHERE action = $1 AND target_id = $2 ORDER BY created_at DESC LIMIT 1',
    [action, targetId],
  )
  expect(row).toBeTruthy()
  return JSON.parse(row?.metadata_json ?? '{}') as Record<string, unknown>
}

async function roleOf(orgId: string, userId: string): Promise<string | undefined> {
  return (
    await db.get<{ role: string }>('SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2', [
      orgId,
      userId,
    ])
  )?.role
}

describe('SCIM cannot rewrite a recovery email it does not own', () => {
  it('stops the mint-token, rewrite-email, collect-recovery impersonation', async () => {
    const alice = await makeUser('alice@harden.test', 'Alice')
    const attacker = await makeUser('attacker@harden.test', 'Attacker', {
      orgId: alice.orgId,
      role: 'admin',
    })
    const victim = await makeUser('victim@harden.test', 'Victim', {
      orgId: alice.orgId,
      role: 'member',
    })

    // A session cookie alone no longer mints a token, and neither does a
    // wrong password.
    for (const payload of [{ name: 'IdP' }, { name: 'IdP', password: 'not-the-password' }]) {
      const refused = await app.inject({
        method: 'POST',
        url: '/api/org/scim/tokens',
        headers: { cookie: attacker.cookie },
        payload,
      })
      expect(refused.statusCode).toBe(401)
    }
    const scim = await mintScimToken(attacker)

    // The rewrite itself is refused on both verbs: the victim has a hub
    // password and SCIM never provisioned them.
    const patched = await scimPatch(scim, `/api/scim/v2/Users/${victim.id}`, [
      { op: 'replace', path: 'userName', value: 'attacker-alt@harden.test' },
    ])
    expect(patched.statusCode).toBe(409)
    const put = await scimJson(scim, 'PUT', `/api/scim/v2/Users/${victim.id}`, {
      userName: 'attacker-alt@harden.test',
      displayName: 'Victim',
      active: true,
    })
    expect(put.statusCode).toBe(409)

    // Touching the account first doesn't manufacture a claim either. This
    // harmless PUT creates a SCIM link, and the email still won't move,
    // because the password is what the guard actually keys on.
    expect(
      (
        await scimJson(scim, 'PUT', `/api/scim/v2/Users/${victim.id}`, {
          userName: victim.email,
          displayName: 'Victim',
          active: true,
        })
      ).statusCode,
    ).toBe(200)
    expect(
      (
        await scimPatch(scim, `/api/scim/v2/Users/${victim.id}`, [
          { op: 'replace', path: 'emails[type eq "work"].value', value: 'attacker-alt@harden.test' },
        ])
      ).statusCode,
    ).toBe(409)
    expect(
      (await db.get<{ email: string }>('SELECT email FROM users WHERE id = $1', [victim.id]))?.email,
    ).toBe(victim.email)

    // So the email-only recovery the attacker starts next goes to the
    // victim, and the attacker never sees the token.
    const mail = await enableMailer('https://hub.example.com')
    const issued = await app.inject({
      method: 'POST',
      url: `/api/members/${victim.id}/password`,
      headers: { cookie: attacker.cookie },
      payload: { adminPassword: PASSWORD },
    })
    expect(issued.statusCode).toBe(200)
    expect(mail.messages).toHaveLength(1)
    expect(mail.messages[0]?.to).toEqual([victim.email])
    expect(issued.body).not.toContain('#recovery=')
  })

  it('still lets an IdP rename the SSO account it provisioned, and sweeps its sessions', async () => {
    const alice = await makeUser('alice@rename.test', 'Alice')
    const scim = await mintScimToken(alice)
    const created = await scimJson(scim, 'POST', '/api/scim/v2/Users', {
      userName: 'old-name@rename.test',
      displayName: 'Renamed Person',
      externalId: 'idp-1',
      active: true,
    })
    expect(created.statusCode).toBe(201)
    const userId = (created.json() as { id: string }).id

    // A live session and a pending OIDC challenge, as a signed-in SSO user
    // mid-login would have.
    await db.run(
      'INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES ($1, $2, $3, $4)',
      ['session-hash', userId, new Date(Date.now() + 86_400_000).toISOString(), nowIso()],
    )
    await db.run(
      `INSERT INTO oidc_totp_challenges (token_hash, user_id, org_id, metadata_json, expires_at, created_at)
       VALUES ($1, $2, $3, '{}', $4, $5)`,
      ['challenge-hash', userId, alice.orgId, new Date(Date.now() + 300_000).toISOString(), nowIso()],
    )

    const renamed = await scimPatch(scim, `/api/scim/v2/Users/${userId}`, [
      { op: 'replace', path: 'userName', value: 'new-name@rename.test' },
    ])
    expect(renamed.statusCode).toBe(200)
    expect(renamed.json().userName).toBe('new-name@rename.test')
    expect(await db.get('SELECT 1 FROM sessions WHERE user_id = $1', [userId])).toBeUndefined()
    expect(
      await db.get('SELECT 1 FROM oidc_totp_challenges WHERE user_id = $1', [userId]),
    ).toBeUndefined()
    // Both addresses are in the audit log, or nobody could investigate this.
    expect(await auditMetadata('scim.user.update', userId)).toMatchObject({
      emailChanged: { from: 'old-name@rename.test', to: 'new-name@rename.test' },
    })

    // Once that person enrols a hub authenticator, the address stops being
    // the IdP's to move: an SSO TOTP reset is email-only, so the new
    // address would be exactly what an attacker wants.
    await db.run(
      `INSERT INTO user_totp (user_id, secret_ciphertext, enabled, recovery_hashes_json, updated_at)
       VALUES ($1, 'sealed', 1, '[]', $2)`,
      [userId, nowIso()],
    )
    expect(
      (
        await scimPatch(scim, `/api/scim/v2/Users/${userId}`, [
          { op: 'replace', path: 'userName', value: 'stolen@rename.test' },
        ])
      ).statusCode,
    ).toBe(409)
  })
})

describe('emailed bearer links never come from the request', () => {
  it('a poisoned Host produces no attacker link, with or without PUBLIC_URL', async () => {
    const alice = await makeUser('alice@host.test', 'Alice')
    const victim = await makeUser('victim@host.test', 'Victim', {
      orgId: alice.orgId,
      role: 'member',
    })
    const mail = await enableMailer() // mailer, but no PUBLIC_URL
    const evil = { cookie: alice.cookie, host: 'evil.example.com' }

    // Email-only recovery: refused outright, before re-authentication, and
    // nothing about the member changes.
    const refused = await app.inject({
      method: 'POST',
      url: `/api/members/${victim.id}/password`,
      headers: evil,
      payload: { adminPassword: PASSWORD },
    })
    expect(refused.statusCode).toBe(409)
    expect(refused.body).toContain('PUBLIC_URL')
    expect(mail.messages).toHaveLength(0)
    expect(await db.get('SELECT 1 FROM account_recoveries WHERE user_id = $1', [victim.id])).toBeUndefined()
    expect((await login(victim.email)).statusCode).toBe(200)

    // Invites still work, as a relative link the admin shares themselves.
    const invite = await app.inject({
      method: 'POST',
      url: '/api/members/invites',
      headers: evil,
      payload: { email: 'invitee@host.test', name: 'Invitee', role: 'member' },
    })
    expect(invite.statusCode).toBe(200)
    const inviteBody = invite.json() as {
      inviteUrl: string
      emailSent: boolean
      mailerConfigured: boolean
      publicUrlConfigured: boolean
    }
    expect(inviteBody.emailSent).toBe(false)
    expect(inviteBody.mailerConfigured).toBe(true)
    expect(inviteBody.publicUrlConfigured).toBe(false)
    expect(inviteBody.inviteUrl).toMatch(/^\/#invite=/)
    expect(inviteBody.inviteUrl).not.toContain('evil')
    expect(mail.messages).toHaveLength(0)

    // With PUBLIC_URL set, both links are emailed — at the configured
    // origin, whatever the request claimed to be.
    process.env.PUBLIC_URL = 'https://hub.example.com'
    const issued = await app.inject({
      method: 'POST',
      url: `/api/members/${victim.id}/password`,
      headers: evil,
      payload: { adminPassword: PASSWORD },
    })
    expect(issued.statusCode).toBe(200)
    const invited = await app.inject({
      method: 'POST',
      url: '/api/members/invites',
      headers: evil,
      payload: { email: 'second@host.test', name: 'Second', role: 'member' },
    })
    expect((invited.json() as { emailSent: boolean }).emailSent).toBe(true)
    expect(mail.messages).toHaveLength(2)
    for (const message of mail.messages) {
      // Quoted-printable soft breaks can split a long URL across lines.
      const unfolded = message.data.replace(/=\r?\n/g, '').replace(/=3D/g, '=')
      expect(unfolded).toContain('https://hub.example.com')
      expect(unfolded).not.toContain('evil.example.com')
    }
  })
})

describe('SCIM authority ends with the seat behind it', () => {
  it("a demoted admin's token can't deprovision anyone or restore its creator", async () => {
    const alice = await makeUser('alice@demote.test', 'Alice')
    const admin = await makeUser('admin@demote.test', 'Admin', { orgId: alice.orgId, role: 'admin' })
    const victim = await makeUser('victim@demote.test', 'Victim', {
      orgId: alice.orgId,
      role: 'member',
    })
    const scim = await mintScimToken(admin)

    // An admin-mapped group exists, which is the way back in.
    const group = await scimJson(scim, 'POST', '/api/scim/v2/Groups', {
      displayName: 'Admins',
      members: [],
    })
    expect(group.statusCode).toBe(201)
    const groupId = (group.json() as { id: string }).id
    const mapped = await app.inject({
      method: 'PATCH',
      url: `/api/org/scim/groups/${groupId}`,
      headers: { cookie: alice.cookie },
      payload: { mappedRole: 'admin' },
    })
    expect(mapped.statusCode).toBe(200)

    const demote = await app.inject({
      method: 'PATCH',
      url: `/api/members/${admin.id}`,
      headers: { cookie: alice.cookie },
      payload: { role: 'member' },
    })
    expect(demote.statusCode).toBe(200)

    expect(
      (await app.inject({ method: 'DELETE', url: `/api/scim/v2/Users/${victim.id}`, headers: scim }))
        .statusCode,
    ).toBe(401)
    expect(
      (
        await scimPatch(scim, `/api/scim/v2/Groups/${groupId}`, [
          { op: 'add', path: 'members', value: [{ value: admin.id }] },
        ])
      ).statusCode,
    ).toBe(401)
    expect(
      (
        await scimPatch(scim, `/api/scim/v2/Users/${victim.id}`, [
          { op: 'replace', path: 'userName', value: 'stolen@demote.test' },
        ])
      ).statusCode,
    ).toBe(401)
    expect(await roleOf(alice.orgId, admin.id)).toBe('member')
    expect(await roleOf(alice.orgId, victim.id)).toBe('member')
  })

  it('SCIM can neither demote nor reactivate an instance admin', async () => {
    const alice = await makeUser('alice@inst.test', 'Alice')
    const carol = await makeUser('carol@inst.test', 'Carol', { orgId: alice.orgId, role: 'admin' })
    await db.run('INSERT INTO instance_admins (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [
      carol.id,
    ])
    const scim = await mintScimToken(alice)

    // roles demotion
    expect(
      (
        await scimPatch(scim, `/api/scim/v2/Users/${carol.id}`, [
          { op: 'replace', path: 'roles', value: [{ value: 'member' }] },
        ])
      ).statusCode,
    ).toBe(403)
    expect(
      (
        await scimJson(scim, 'PUT', `/api/scim/v2/Users/${carol.id}`, {
          userName: carol.email,
          displayName: 'Carol',
          roles: [{ value: 'member' }],
          active: true,
        })
      ).statusCode,
    ).toBe(403)

    // Group reconciliation: Carol is in an admin-mapped group, then the IdP
    // drops her from it. Everyone else would demote here.
    const group = await scimJson(scim, 'POST', '/api/scim/v2/Groups', {
      displayName: 'Admins',
      members: [{ value: carol.id }],
    })
    const groupId = (group.json() as { id: string }).id
    await app.inject({
      method: 'PATCH',
      url: `/api/org/scim/groups/${groupId}`,
      headers: { cookie: alice.cookie },
      payload: { mappedRole: 'admin' },
    })
    const emptied = await scimJson(scim, 'PUT', `/api/scim/v2/Groups/${groupId}`, {
      displayName: 'Admins',
      members: [],
    })
    expect(emptied.statusCode).toBe(200)
    expect(await roleOf(alice.orgId, carol.id)).toBe('admin')

    // Reactivation. The harmless PUT gives her a SCIM link, Alice removes
    // her for real, and every verb that would bring her back is refused.
    expect(
      (
        await scimJson(scim, 'PUT', `/api/scim/v2/Users/${carol.id}`, {
          userName: carol.email,
          displayName: 'Carol',
          active: true,
        })
      ).statusCode,
    ).toBe(200)
    const removal = await app.inject({
      method: 'DELETE',
      url: `/api/members/${carol.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(removal.statusCode).toBe(200)
    expect(await roleOf(alice.orgId, carol.id)).toBeUndefined()

    expect(
      (
        await scimJson(scim, 'POST', '/api/scim/v2/Users', {
          userName: carol.email,
          displayName: 'Carol',
          active: true,
        })
      ).statusCode,
    ).toBe(403)
    expect(
      (
        await scimJson(scim, 'PUT', `/api/scim/v2/Users/${carol.id}`, {
          userName: carol.email,
          displayName: 'Carol',
          active: true,
        })
      ).statusCode,
    ).toBe(403)
    expect(
      (
        await scimPatch(scim, `/api/scim/v2/Users/${carol.id}`, [
          { op: 'replace', path: 'active', value: true },
        ])
      ).statusCode,
    ).toBe(403)
    expect(await roleOf(alice.orgId, carol.id)).toBeUndefined()
  })
})

describe('a recovery hold stops work, not just sign-ins', () => {
  it('issuance cancels live and ephemeral work without touching devices or tasks', async () => {
    const alice = await makeUser('alice@hold.test', 'Alice')
    const member = await makeUser('member@hold.test', 'Member', {
      orgId: alice.orgId,
      role: 'member',
    })
    const device = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: member.cookie },
      payload: { name: 'laptop', kind: 'local' },
    })
    const deviceId = (device.json() as { id: string }).id
    const conv = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: member.cookie },
      payload: { deviceId, harness: 'mock' },
    })
    const conversationId = (conv.json() as { id: string }).id
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/conversations/${conversationId}/prompt`,
          headers: { cookie: member.cookie },
          payload: { text: 'keep working after the reset' },
        })
      ).statusCode,
    ).toBe(202)
    const eph = await app.inject({
      method: 'POST',
      url: '/api/ephemeral/conversations',
      headers: { cookie: member.cookie },
      payload: { deviceId, harness: 'mock', title: 'Sensitive' },
    })
    const ephemeralId = (eph.json() as { id: string }).id
    await app.inject({
      method: 'POST',
      url: `/api/ephemeral/conversations/${ephemeralId}/prompt`,
      headers: { cookie: member.cookie },
      payload: { text: 'sensitive transcript' },
    })
    const task = await app.inject({
      method: 'POST',
      url: '/api/scheduled-tasks',
      headers: { cookie: member.cookie },
      payload: {
        name: 'Nightly',
        prompt: 'run unattended',
        deviceId,
        harness: 'mock',
        cron: '0 9 * * *',
        timezone: 'UTC',
        enabled: true,
      },
    })
    expect(task.statusCode).toBeLessThan(300)

    await enableMailer('https://hub.example.com')
    const issued = await app.inject({
      method: 'POST',
      url: `/api/members/${member.id}/password`,
      headers: { cookie: alice.cookie },
      payload: { adminPassword: PASSWORD },
    })
    expect(issued.statusCode).toBe(200)

    expect(
      (
        await db.get<{ outcome: string }>(
          'SELECT outcome FROM finished_runs WHERE conversation_id = $1',
          [conversationId],
        )
      )?.outcome,
    ).toBe('cancelled')
    expect(await auditMetadata('member.password_reset', member.id)).toMatchObject({
      runsCancelled: 1,
      ephemeralSessionsDisposed: 1,
    })
    // A hold isn't a removal: the device stays connected and the scheduled
    // task keeps its row, enabled, for after recovery.
    expect(
      (await db.get<{ disconnected_at: string | null }>('SELECT disconnected_at FROM devices WHERE id = $1', [
        deviceId,
      ]))?.disconnected_at,
    ).toBeNull()
    expect(
      (await db.get<{ enabled: number }>('SELECT enabled FROM scheduled_tasks WHERE user_id = $1', [
        member.id,
      ]))?.enabled,
    ).toBe(1)
  })

  it('the shared run starter refuses scheduled and interactive runs while a recovery is pending', async () => {
    const alice = await makeUser('alice@starter.test', 'Alice')
    const member = await makeUser('member@starter.test', 'Member', {
      orgId: alice.orgId,
      role: 'member',
    })
    const device = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: member.cookie },
      payload: { name: 'laptop', kind: 'local' },
    })
    const deviceId = (device.json() as { id: string }).id
    const task = await app.inject({
      method: 'POST',
      url: '/api/scheduled-tasks',
      headers: { cookie: member.cookie },
      payload: {
        name: 'Nightly',
        prompt: 'run unattended',
        deviceId,
        harness: 'mock',
        cron: '0 9 * * *',
        timezone: 'UTC',
        enabled: true,
      },
    })
    const taskId = (task.json() as { id: string }).id
    const conv = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: member.cookie },
      payload: { deviceId, harness: 'mock' },
    })
    const conversationId = (conv.json() as { id: string }).id

    // Seeded rather than issued, so the session survives and the starter is
    // the only thing standing in the way — which is the scheduled task's
    // situation exactly, since a scheduler has no session to revoke.
    await db.run(
      `INSERT INTO account_recoveries
         (id, token_hash, user_id, org_id, created_by, reset_password, clear_totp, proof, attempts, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, 1, 0, 'none', 0, $6, $7)`,
      [
        newId(),
        'token-hash',
        member.id,
        alice.orgId,
        alice.id,
        new Date(Date.now() + 3_600_000).toISOString(),
        nowIso(),
      ],
    )

    const fired = await app.inject({
      method: 'POST',
      url: `/api/scheduled-tasks/${taskId}/run-now`,
      headers: { cookie: member.cookie },
    })
    expect(fired.statusCode).toBe(200)
    const run = fired.json() as { status: string; error?: string }
    expect(run.status).toBe('failed')
    expect(run.error ?? '').toContain('account recovery is pending')

    const prompt = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/prompt`,
      headers: { cookie: member.cookie },
      payload: { text: 'and interactively' },
    })
    // 409, so the offline queue keeps a queued prompt for after recovery
    // instead of failing it outright.
    expect(prompt.statusCode).toBe(409)
    expect(await db.get('SELECT 1 FROM finished_runs WHERE user_id = $1', [member.id])).toBeUndefined()
  })

  it('removing one membership keeps the hold on a multi-org account', async () => {
    const alice = await makeUser('alice@multi.test', 'Alice')
    const member = await makeUser('member@multi.test', 'Member', {
      orgId: alice.orgId,
      role: 'member',
    })
    const otherOrgId = newId()
    await db.run('INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)', [
      otherOrgId,
      'Other',
      `other-${otherOrgId.slice(0, 8)}`,
      nowIso(),
    ])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      otherOrgId,
      member.id,
      'member',
    ])
    // A TOTP reset, so the password still works and the hold is the only
    // thing keeping the account closed. Alice is the instance admin, which
    // is what lets her reset a multi-org member at all.
    await db.run(
      `INSERT INTO user_totp (user_id, secret_ciphertext, enabled, recovery_hashes_json, updated_at)
       VALUES ($1, 'sealed', 1, '[]', $2)`,
      [member.id, nowIso()],
    )
    const issued = await app.inject({
      method: 'POST',
      url: `/api/members/${member.id}/totp/reset`,
      headers: { cookie: alice.cookie },
      payload: { adminPassword: PASSWORD },
    })
    expect(issued.statusCode).toBe(200)

    const removal = await app.inject({
      method: 'DELETE',
      url: `/api/members/${member.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(removal.statusCode).toBe(200)

    expect(await db.get('SELECT 1 FROM account_recoveries WHERE user_id = $1', [member.id])).toBeTruthy()
    const attempt = await login(member.email)
    expect(attempt.statusCode).toBe(403)
    expect(attempt.json()).toMatchObject({ recoveryPending: true })

    // The hold does drop once nothing is left to hold.
    await db.run('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [otherOrgId, member.id])
    await cleanupOrgMemberData(db, otherOrgId, member.id)
    expect(await db.get('SELECT 1 FROM account_recoveries WHERE user_id = $1', [member.id])).toBeUndefined()
  })
})

describe('admin re-authentication has a budget', () => {
  it('password guessing against an admin session runs out of attempts', async () => {
    const alice = await makeUser('alice@budget.test', 'Alice')
    const member = await makeUser('member@budget.test', 'Member', {
      orgId: alice.orgId,
      role: 'member',
    })
    await db.run(
      `INSERT INTO user_totp (user_id, secret_ciphertext, enabled, recovery_hashes_json, updated_at)
       VALUES ($1, 'sealed', 1, '[]', $2)`,
      [member.id, nowIso()],
    )
    process.env.AUTH_RATE_LIMIT_MAX = '3'
    resetRateLimits()

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const guess = await app.inject({
        method: 'POST',
        url: `/api/members/${member.id}/totp/reset`,
        headers: { cookie: alice.cookie },
        // A fresh source address each time: the per-user key is what counts.
        remoteAddress: `203.0.113.${attempt + 1}`,
        payload: { adminPassword: `guess-${attempt}` },
      })
      expect(guess.statusCode).toBe(401)
    }
    // Even the right password waits now, and hopping to another
    // re-authentication endpoint doesn't buy a fresh budget.
    const blocked = await app.inject({
      method: 'POST',
      url: `/api/members/${member.id}/totp/reset`,
      headers: { cookie: alice.cookie },
      remoteAddress: '203.0.113.99',
      payload: { adminPassword: PASSWORD },
    })
    expect(blocked.statusCode).toBe(429)
    const hopped = await app.inject({
      method: 'POST',
      url: '/api/org/scim/tokens',
      headers: { cookie: alice.cookie },
      remoteAddress: '203.0.113.100',
      payload: { name: 'IdP', password: PASSWORD },
    })
    expect(hopped.statusCode).toBe(429)
    expect(await db.get('SELECT 1 FROM account_recoveries WHERE user_id = $1', [member.id])).toBeUndefined()
  })

  it('repointing the email provider needs fresh proof; the rest of the form does not', async () => {
    const alice = await makeUser('alice@smtp.test', 'Alice')
    const email = {
      preset: 'custom',
      host: 'attacker.example.com',
      port: 587,
      username: 'hub@example.com',
      password: 'smtp-secret',
      tls: 'starttls',
      from: 'hub@example.com',
    }
    const refused = await app.inject({
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie: alice.cookie },
      payload: { email },
    })
    expect(refused.statusCode).toBe(401)
    expect(
      await db.get("SELECT 1 FROM instance_settings WHERE key LIKE 'email%'"),
    ).toBeUndefined()

    const plain = await app.inject({
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie: alice.cookie },
      payload: { auditRetentionDays: 30 },
    })
    expect(plain.statusCode).toBe(200)

    const allowed = await app.inject({
      method: 'PUT',
      url: '/api/admin/settings',
      headers: { cookie: alice.cookie },
      payload: { email, password: PASSWORD },
    })
    expect(allowed.statusCode).toBe(200)
    // The re-authentication password is never saved beside the patch.
    const stored = await db.all<{ value_json: string }>('SELECT value_json FROM instance_settings')
    expect(JSON.stringify(stored)).not.toContain(PASSWORD)
  })
})

describe('session minting re-checks the authenticator it verified', () => {
  it('refuses when TOTP was enrolled or rotated underneath the sign-in', async () => {
    const alice = await makeUser('alice@epoch.test', 'Alice')
    // Verified with no authenticator, still none: fine.
    expect(await createSessionIfNoPendingRecovery(db, alice.id, { totpEpoch: null })).toBeTruthy()

    await db.run(
      `INSERT INTO user_totp (user_id, secret_ciphertext, enabled, recovery_hashes_json, updated_at)
       VALUES ($1, 'sealed-one', 1, '[]', $2)`,
      [alice.id, nowIso()],
    )
    // Enrolled during the callback: that sign-in must go through the
    // challenge, not straight in.
    expect(await createSessionIfNoPendingRecovery(db, alice.id, { totpEpoch: null })).toBeNull()
    expect(
      await createSessionIfNoPendingRecovery(db, alice.id, { totpEpoch: 'sealed-one' }),
    ).toBeTruthy()

    await db.run('UPDATE user_totp SET secret_ciphertext = $1 WHERE user_id = $2', [
      'sealed-two',
      alice.id,
    ])
    // A code proved against the old secret isn't proof of the new one.
    expect(
      await createSessionIfNoPendingRecovery(db, alice.id, { totpEpoch: 'sealed-one' }),
    ).toBeNull()
  })
})

describe('a stale session snapshot cannot issue a recovery', () => {
  it('re-reads the caller membership inside the issuing transaction', async () => {
    const alice = await makeUser('alice@stale.test', 'Alice')
    const admin = await makeUser('admin@stale.test', 'Admin', { orgId: alice.orgId, role: 'admin' })
    const member = await makeUser('member@stale.test', 'Member', {
      orgId: alice.orgId,
      role: 'member',
    })
    await db.run(
      `INSERT INTO user_totp (user_id, secret_ciphertext, enabled, recovery_hashes_json, updated_at)
       VALUES ($1, 'sealed', 1, '[]', $2)`,
      [member.id, nowIso()],
    )

    // Demote the admin in the exact span the race needs: after the session
    // lookup has handed the route an admin snapshot, before the issuing
    // transaction runs. Re-authentication still passes — the password is
    // really theirs — so only the in-transaction re-read can stop this.
    const originalGet = db.get.bind(db)
    let demoted = false
    db.get = async <T>(sql: string, params: readonly unknown[] = []): Promise<T | undefined> => {
      const row = await originalGet<T>(sql, params)
      if (!demoted && sql.includes('EXISTS (SELECT 1 FROM instance_admins')) {
        demoted = true
        await db.run('UPDATE memberships SET role = $1 WHERE org_id = $2 AND user_id = $3', [
          'member',
          alice.orgId,
          admin.id,
        ])
      }
      return row
    }
    let issued
    try {
      issued = await app.inject({
        method: 'POST',
        url: `/api/members/${member.id}/totp/reset`,
        headers: { cookie: admin.cookie },
        payload: { adminPassword: PASSWORD },
      })
    } finally {
      db.get = originalGet
    }
    expect(demoted).toBe(true)
    expect(issued.statusCode).toBe(403)
    expect(await db.get('SELECT 1 FROM account_recoveries WHERE user_id = $1', [member.id])).toBeUndefined()
  })
})
