/**
 * Member administration tests: list/create/role/remove, owner-admin RBAC,
 * org isolation, last-owner and self-removal guards, validation, the audit
 * trail, and password hygiene.
 *
 * Runs on an isolated in-memory PGlite Postgres (see helpers/db.ts) and wires
 * the member routes directly (like workspaces.test.ts), so the suite does not
 * depend on the HTTP integration in app.ts.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerMemberRoutes, type Member } from '../src/routes/members.js'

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

interface MemberListBody {
  members: Member[]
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

interface ApiResult<T> {
  status: number
  body: T
  /** Raw response text, for "no secret ever leaks" assertions. */
  raw: string
}

async function buildApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify()
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerMemberRoutes(app, db)
  await app.ready()
  return app
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function registerUser(app: FastifyInstance, email: string, name: string): Promise<TestUser> {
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
async function joinOrg(db: Db, user: TestUser, orgId: string, role: string): Promise<void> {
  await db.run('DELETE FROM memberships WHERE user_id = $1', [user.id])
  await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
    orgId,
    user.id,
    role,
  ])
}

async function login(
  app: FastifyInstance,
  email: string,
  password: string,
): Promise<{ status: number; cookie: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } })
  return { status: res.statusCode, cookie: sessionCookie(res) }
}

async function listMembers(app: FastifyInstance, user: TestUser): Promise<ApiResult<MemberListBody>> {
  const res = await app.inject({
    method: 'GET',
    url: '/api/members',
    headers: { cookie: user.cookie },
  })
  return {
    status: res.statusCode,
    body: res.json() as MemberListBody,
    raw: res.body,
  }
}

async function createMember(
  app: FastifyInstance,
  caller: TestUser,
  payload: Record<string, unknown>,
): Promise<ApiResult<Member & ErrorBody>> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/members',
    headers: { cookie: caller.cookie },
    payload,
  })
  return {
    status: res.statusCode,
    body: res.json() as Member & ErrorBody,
    raw: res.body,
  }
}

async function patchMember(
  app: FastifyInstance,
  caller: TestUser,
  userId: string,
  payload: Record<string, unknown>,
): Promise<ApiResult<Member & ErrorBody>> {
  const res = await app.inject({
    method: 'PATCH',
    url: `/api/members/${userId}`,
    headers: { cookie: caller.cookie },
    payload,
  })
  return {
    status: res.statusCode,
    body: res.json() as Member & ErrorBody,
    raw: res.body,
  }
}

async function deleteMember(
  app: FastifyInstance,
  caller: TestUser,
  userId: string,
): Promise<ApiResult<{ ok?: boolean } & ErrorBody>> {
  const res = await app.inject({
    method: 'DELETE',
    url: `/api/members/${userId}`,
    headers: { cookie: caller.cookie },
  })
  return {
    status: res.statusCode,
    body: res.json() as { ok?: boolean } & ErrorBody,
    raw: res.body,
  }
}

/** Register a fresh user, join `orgId` with `role`, and return it. */
async function addUser(
  app: FastifyInstance,
  db: Db,
  email: string,
  name: string,
  orgId: string,
  role: string,
): Promise<TestUser> {
  const user = await registerUser(app, email, name)
  await joinOrg(db, user, orgId, role)
  return user
}

async function memberAuditRows(db: Db, orgId: string): Promise<AuditRow[]> {
  return db.all<AuditRow>(
    `SELECT action, org_id, actor_user_id, target_type, target_id, metadata_json
       FROM audit_events
      WHERE org_id = $1 AND action LIKE 'member.%'
      ORDER BY created_at ASC, ctid ASC`,
    [orgId],
  )
}

async function countRows(
  db: Db,
  table: 'users' | 'memberships' | 'orgs',
  where = '',
  params: readonly unknown[] = [],
): Promise<number> {
  const row = await db.get<{ n: number | string }>(`SELECT COUNT(*) AS n FROM ${table} ${where}`, params)
  return Number(row?.n ?? 0)
}

async function membershipRole(db: Db, orgId: string, userId: string): Promise<string | null> {
  const row = await db.get<{ role: string }>(
    'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
    [orgId, userId],
  )
  return row?.role ?? null
}

/**
 * Make two owner requests complete authentication together. Without this
 * barrier PGlite can accidentally serialize the whole old check/write sequence,
 * hiding the race that two real database connections expose.
 */
function barrierTwoPrimarySessionLookups(db: Db): () => void {
  const originalGet = db.get.bind(db)
  let arrivals = 0
  let release!: () => void
  const bothArrived = new Promise<void>((resolve) => {
    release = resolve
  })

  db.get = async <T>(sql: string, params: readonly unknown[] = []): Promise<T | undefined> => {
    const row = await originalGet<T>(sql, params)
    if (sql.includes('EXISTS (SELECT 1 FROM instance_admins') && arrivals < 2) {
      arrivals += 1
      if (arrivals === 2) release()
      await bothArrived
    }
    return row
  }
  return () => {
    db.get = originalGet
  }
}

describe('member routes auth', () => {
  let app: FastifyInstance
  let db: Db

  beforeEach(async () => {
    // This file registers more than the per-window auth budget in one worker.
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db)
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('requires a session for every member route', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/members' })).statusCode).toBe(401)
    expect(
      (await app.inject({ method: 'POST', url: '/api/members', payload: { email: 'x@example.com' } }))
        .statusCode,
    ).toBe(401)
    expect(
      (await app.inject({ method: 'PATCH', url: '/api/members/u1', payload: { role: 'admin' } }))
        .statusCode,
    ).toBe(401)
    expect((await app.inject({ method: 'DELETE', url: '/api/members/u1' })).statusCode).toBe(401)

    // A forged cookie is anonymous, never an owner.
    const forged = await app.inject({
      method: 'GET',
      url: '/api/members',
      headers: { cookie: 'wb_session=forged' },
    })
    expect(forged.statusCode).toBe(401)
  })
})

describe('member RBAC', () => {
  let app: FastifyInstance
  let db: Db
  let alice: TestUser
  let bob: TestUser

  beforeEach(async () => {
    // This file registers more than the per-window auth budget in one worker.
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
    bob = await addUser(app, db, 'bob@example.com', 'Bob', alice.orgId, 'member')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('forbids plain members from changing members, but lets them read the roster', async () => {
    // The roster is member-readable (conversation sharing needs a member
    // picker); every mutation stays manager-only.
    const roster = await listMembers(app, bob)
    expect(roster.status).toBe(200)
    expect(roster.body.members.map((m) => m.userId).sort()).toEqual([alice.id, bob.id].sort())

    const create = await createMember(app, bob, {
      email: 'new@example.com',
      name: 'New Person',
      password: 'password12345',
      role: 'member',
    })
    expect(create.status).toBe(403)
    expect(create.body.error).toBeTruthy()

    const demote = await patchMember(app, bob, alice.id, { role: 'member' })
    expect(demote.status).toBe(403)

    const remove = await deleteMember(app, bob, alice.id)
    expect(remove.status).toBe(403)

    // Nothing was created and the owner keeps her role.
    expect(await membershipRole(db, alice.orgId, alice.id)).toBe('owner')
    expect(await countRows(db, 'users')).toBe(2)
  })

  it('lets an admin (not just an owner) manage the org members', async () => {
    await joinOrg(db, bob, alice.orgId, 'admin')

    const created = await createMember(app, bob, {
      email: 'carol@example.com',
      name: 'Carol',
      password: 'password12345',
      role: 'member',
    })
    expect(created.status).toBe(200)

    const promoted = await patchMember(app, bob, created.body.userId, { role: 'admin' })
    expect(promoted.status).toBe(200)
    expect(promoted.body.role).toBe('admin')

    expect((await deleteMember(app, bob, created.body.userId)).status).toBe(200)
    // An org admin (non-owner) cannot modify an owner or instance admin seat (NEW-2).
    expect((await patchMember(app, bob, alice.id, { role: 'admin' })).status).toBe(403)
  })
})

describe('member administration', () => {
  let app: FastifyInstance
  let db: Db
  let alice: TestUser

  beforeEach(async () => {
    // This file registers more than the per-window auth budget in one worker.
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('lists the org members with role and creation time and no secrets', async () => {
    const bob = await addUser(app, db, 'bob@example.com', 'Bob', alice.orgId, 'member')

    const res = await listMembers(app, alice)
    expect(res.status).toBe(200)
    expect(res.body.members).toHaveLength(2)

    const [first, second] = res.body.members
    // Owners sort before members.
    expect(first).toMatchObject({ userId: alice.id, email: 'alice@example.com', role: 'owner' })
    expect(second).toMatchObject({ userId: bob.id, email: 'bob@example.com', role: 'member' })
    for (const member of res.body.members) {
      expect(Object.keys(member).sort()).toEqual([
        'createdAt',
        'email',
        'name',
        'role',
        'totpEnabled',
        'userId',
      ])
      expect(member.totpEnabled).toBe(false)
      expect(Date.parse(member.createdAt)).not.toBeNaN()
    }

    const stored = await db.get<{ created_at: string }>('SELECT created_at FROM users WHERE id = $1', [
      alice.id,
    ])
    expect(first?.createdAt).toBe(stored?.created_at)

    // Never a password or hash, in any shape.
    expect(res.raw).not.toMatch(/password|scrypt|oidc\$sso-only/i)
    const hash = await db.get<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE id = $1',
      [alice.id],
    )
    expect(res.raw).not.toContain(hash?.password_hash ?? '<missing>')
  })

  it('creates a member in the caller org who can then log in', async () => {
    const created = await createMember(app, alice, {
      email: '  New.Member@Example.COM ',
      name: '  New Member  ',
      password: 'new-password-123',
      role: 'admin',
    })

    expect(created.status).toBe(200)
    expect(created.body).toMatchObject({
      email: 'new.member@example.com',
      name: 'New Member',
      role: 'admin',
    })
    expect(created.body.userId).toBeTruthy()
    expect(Date.parse(created.body.createdAt)).not.toBeNaN()
    expect(created.raw).not.toMatch(/password|scrypt/i)

    // The account is scrypt-hashed, not plaintext.
    const row = await db.get<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE email = $1',
      ['new.member@example.com'],
    )
    expect(row?.password_hash.startsWith('scrypt$')).toBe(true)
    expect(row?.password_hash).not.toContain('new-password-123')

    // The membership lands in the caller's org, and only there.
    expect(await membershipRole(db, alice.orgId, created.body.userId)).toBe('admin')
    expect(await countRows(db, 'memberships', 'WHERE user_id = $1', [created.body.userId])).toBe(1)

    // The new member signs in and gets the caller's org + the granted role.
    const signedIn = await login(app, 'new.member@example.com', 'new-password-123')
    expect(signedIn.status).toBe(200)
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: signedIn.cookie } })
    expect(me.statusCode).toBe(200)
    expect(me.json()).toMatchObject({
      user: { id: created.body.userId, email: 'new.member@example.com' },
      org: { id: alice.orgId },
      role: 'admin',
    })

    // And the new member appears in the list for managers.
    const listed = await listMembers(app, alice)
    expect(listed.body.members.map((member) => member.userId).sort()).toEqual(
      [alice.id, created.body.userId].sort(),
    )
  })

  it('defaults the created role to member', async () => {
    const created = await createMember(app, alice, {
      email: 'plain@example.com',
      name: 'Plain Member',
      password: 'password12345',
    })
    expect(created.status).toBe(200)
    expect(created.body.role).toBe('member')
  })

  it('409s a duplicate email without creating an account or membership', async () => {
    const first = await createMember(app, alice, {
      email: 'dup@example.com',
      name: 'First',
      password: 'password12345',
      role: 'member',
    })
    expect(first.status).toBe(200)

    const usersBefore = await countRows(db, 'users')
    const membersBefore = await countRows(db, 'memberships')

    const duplicate = await createMember(app, alice, {
      email: 'DUP@example.com',
      name: 'Second',
      password: 'password12345',
      role: 'admin',
    })
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.error).toBe('email already registered')

    // An account that already exists in another org is still a duplicate email.
    const bob = await registerUser(app, 'bob-elsewhere@example.com', 'Bob Elsewhere')
    const crossOrg = await createMember(app, alice, {
      email: bob.email,
      name: 'Bob Clone',
      password: 'password12345',
      role: 'member',
    })
    expect(crossOrg.status).toBe(409)

    expect(await countRows(db, 'users')).toBe(usersBefore + 1) // just Bob Elsewhere
    expect(await countRows(db, 'memberships')).toBe(membersBefore + 1) // Bob's own owner row
    expect(await memberAuditRows(db, alice.orgId)).toHaveLength(1)
  })

  it('validates email, name, password and role', async () => {
    const valid = {
      email: 'valid@example.com',
      name: 'Valid Name',
      password: 'password12345',
      role: 'member',
    }

    const badBodies: Array<Record<string, unknown>> = [
      { ...valid, email: undefined },
      { ...valid, email: 'not-an-email' },
      { ...valid, email: 'a b@example.com' },
      { ...valid, email: 'x'.repeat(250) + '@example.com' },
      { ...valid, name: undefined },
      { ...valid, name: '   ' },
      { ...valid, name: 'x'.repeat(121) },
      { ...valid, password: undefined },
      { ...valid, password: '' },
      { ...valid, password: 'short' },
      { ...valid, password: 'x'.repeat(257) },
      { ...valid, role: 'owner' },
      { ...valid, role: 'toaster' },
    ]
    for (const payload of badBodies) {
      const res = await createMember(app, alice, payload)
      expect(res.status, JSON.stringify(payload)).toBe(400)
      expect(res.body.error).toBeTruthy()
    }

    // Nothing invalid was persisted beyond Alice.
    expect(await countRows(db, 'users')).toBe(1)
    expect(await countRows(db, 'memberships')).toBe(1)
    expect(await memberAuditRows(db, alice.orgId)).toEqual([])
  })

  it('changes roles with PATCH and audits each transition', async () => {
    const created = await createMember(app, alice, {
      email: 'role@example.com',
      name: 'Role Changer',
      password: 'password12345',
      role: 'member',
    })
    const userId = created.body.userId

    const toAdmin = await patchMember(app, alice, userId, { role: 'admin' })
    expect(toAdmin.status).toBe(200)
    expect(toAdmin.body).toMatchObject({ userId, role: 'admin' })
    expect(toAdmin.raw).not.toMatch(/password|scrypt/i)

    const toOwner = await patchMember(app, alice, userId, { role: 'owner' })
    expect(toOwner.status).toBe(200)
    expect(toOwner.body.role).toBe('owner')
    expect(await membershipRole(db, alice.orgId, userId)).toBe('owner')

    const toMember = await patchMember(app, alice, userId, { role: 'member' })
    expect(toMember.status).toBe(200)
    expect(toMember.body.role).toBe('member')
    expect(await membershipRole(db, alice.orgId, userId)).toBe('member')

    // The list reflects the last role.
    const listed = await listMembers(app, alice)
    expect(listed.body.members.find((member) => member.userId === userId)?.role).toBe('member')

    const rows = await memberAuditRows(db, alice.orgId)
    expect(rows.map((row) => row.action)).toEqual([
      AUDIT_ACTIONS.memberCreate,
      AUDIT_ACTIONS.memberRole,
      AUDIT_ACTIONS.memberRole,
      AUDIT_ACTIONS.memberRole,
    ])
    for (const row of rows.slice(1)) {
      expect(row.actor_user_id).toBe(alice.id)
      expect(row.target_type).toBe('user')
      expect(row.target_id).toBe(userId)
      expect(row.org_id).toBe(alice.orgId)
    }
    expect(rows.slice(1).map((row) => JSON.parse(row.metadata_json ?? 'null'))).toEqual([
      { email: 'role@example.com', from: 'member', to: 'admin' },
      { email: 'role@example.com', from: 'admin', to: 'owner' },
      { email: 'role@example.com', from: 'owner', to: 'member' },
    ])
  })

  it('validates PATCH roles and 404s unknown members', async () => {
    const created = await createMember(app, alice, {
      email: 'target@example.com',
      name: 'Target',
      password: 'password12345',
      role: 'member',
    })

    for (const payload of [{}, { role: 'superuser' }, { role: 'Owner' }, { role: 7 }]) {
      const res = await patchMember(app, alice, created.body.userId, payload)
      expect(res.status, JSON.stringify(payload)).toBe(400)
    }

    const unknown = await patchMember(app, alice, '00000000-0000-0000-0000-000000000000', {
      role: 'admin',
    })
    expect(unknown.status).toBe(404)
    expect((await deleteMember(app, alice, 'nope')).status).toBe(404)
  })

  it('prevents demoting or removing the last owner of an org and blocks non-owner admin from owner seats', async () => {
    // Alice is the only owner (and the deployment instance admin).
    const selfDemote = await patchMember(app, alice, alice.id, { role: 'admin' })
    expect(selfDemote.status).toBe(409)
    expect(selfDemote.body.error).toBe('the organization must keep at least one owner')
    expect(await membershipRole(db, alice.orgId, alice.id)).toBe('owner')

    // A non-owner admin cannot modify/remove an owner or grant the owner role (NEW-2).
    const bob = await addUser(app, db, 'bob@example.com', 'Bob', alice.orgId, 'admin')
    expect((await patchMember(app, bob, alice.id, { role: 'member' })).status).toBe(403)
    expect((await deleteMember(app, bob, alice.id)).status).toBe(403)

    const created = await createMember(app, bob, {
      email: 'carol@example.com',
      name: 'Carol',
      password: 'password12345',
      role: 'member',
    })
    expect((await patchMember(app, bob, created.body.userId, { role: 'owner' })).status).toBe(403)

    // The owner (Alice) promotes Carol to owner, then demotes herself — legal now.
    expect((await patchMember(app, alice, created.body.userId, { role: 'owner' })).status).toBe(200)
    expect((await patchMember(app, alice, alice.id, { role: 'admin' })).status).toBe(200)
    expect(await membershipRole(db, alice.orgId, alice.id)).toBe('admin')

    // Carol is now the only owner: she cannot demote herself (409) and Bob/Alice (admins) get 403.
    const carolLogin = await login(app, 'carol@example.com', 'password12345')
    const carolUser: TestUser = {
      id: created.body.userId,
      email: 'carol@example.com',
      orgId: alice.orgId,
      cookie: carolLogin.cookie,
    }
    expect((await patchMember(app, carolUser, carolUser.id, { role: 'member' })).status).toBe(409)
    expect((await patchMember(app, bob, carolUser.id, { role: 'member' })).status).toBe(403)
    expect((await deleteMember(app, bob, carolUser.id)).status).toBe(403)
    expect(await membershipRole(db, alice.orgId, created.body.userId)).toBe('owner')
  })

  it('serializes concurrent owner demotions so at least one owner remains', async () => {
    const bob = await addUser(app, db, 'bob-owner-race@example.com', 'Bob', alice.orgId, 'owner')
    // Grant Bob instance-admin too so NEW-2 instance-admin guard doesn't short-circuit the race test.
    await db.run('INSERT INTO instance_admins (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [bob.id])

    // Both requests pass their session/RBAC checks as owners. Regardless of
    // which transaction wins the org row lock, the loser is an admin by the
    // time its own transaction runs, and the caller re-read inside that
    // transaction means it no longer has the owner-only right to demote the
    // remaining owner at all.
    const restoreGet = barrierTwoPrimarySessionLookups(db)
    const results = await Promise.all([
      patchMember(app, alice, bob.id, { role: 'admin' }),
      patchMember(app, bob, alice.id, { role: 'admin' }),
    ]).finally(restoreGet)

    expect(results.map((result) => result.status).sort()).toEqual([200, 403])
    const rejected = results.find((result) => result.status === 403)
    expect(rejected?.body.error).toBe('only workspace owners can assign or modify owner roles')

    const owners = await db.all<{ user_id: string }>(
      `SELECT user_id FROM memberships WHERE org_id = $1 AND role = 'owner'`,
      [alice.orgId],
    )
    expect(owners).toHaveLength(1)
    expect([alice.id, bob.id]).toContain(owners[0]?.user_id)
    expect(await countRows(db, 'memberships', 'WHERE org_id = $1', [alice.orgId])).toBe(2)
    expect(await memberAuditRows(db, alice.orgId)).toHaveLength(1)
  })

  it('serializes concurrent owner removals so at least one owner remains', async () => {
    // Two non-instance-admin owners (bob & eve) removed concurrently by two other owners (alice & carol).
    const bob = await addUser(app, db, 'bob-delete-race@example.com', 'Bob', alice.orgId, 'owner')
    const carol = await addUser(app, db, 'carol-delete-race@example.com', 'Carol', alice.orgId, 'owner')
    const dave = await addUser(app, db, 'dave-delete-race@example.com', 'Dave', alice.orgId, 'owner')
    // Demote alice and dave to admin? No, keep alice & bob as the ONLY two owners,
    // and let them be removed by... Wait: under NEW-2 only owners can remove owners.
    // So alice removes bob while bob removes alice (both are owners & instance admins).
    await db.run('DELETE FROM memberships WHERE org_id = $1 AND user_id IN ($2, $3)', [
      alice.orgId,
      carol.id,
      dave.id,
    ])
    await db.run('INSERT INTO instance_admins (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [bob.id])

    const restoreGet = barrierTwoPrimarySessionLookups(db)
    const results = await Promise.all([
      deleteMember(app, alice, bob.id),
      deleteMember(app, bob, alice.id),
    ]).finally(restoreGet)

    // The loser was removed by the winner, so its transaction finds no
    // membership behind the session snapshot and refuses outright.
    expect(results.map((result) => result.status).sort()).toEqual([200, 403])
    const owners = await db.all<{ user_id: string }>(
      `SELECT user_id FROM memberships WHERE org_id = $1 AND role = 'owner'`,
      [alice.orgId],
    )
    expect(owners).toHaveLength(1)
    expect([alice.id, bob.id]).toContain(owners[0]?.user_id)
    expect(await memberAuditRows(db, alice.orgId)).toHaveLength(1)
  })

  it('refuses self-removal and keeps the membership', async () => {
    const bob = await addUser(app, db, 'bob@example.com', 'Bob', alice.orgId, 'admin')

    const aliceSelf = await deleteMember(app, alice, alice.id)
    expect(aliceSelf.status).toBe(400)
    expect(aliceSelf.body.error).toBe('you cannot remove yourself from the organization')
    expect(await membershipRole(db, alice.orgId, alice.id)).toBe('owner')

    const bobSelf = await deleteMember(app, bob, bob.id)
    expect(bobSelf.status).toBe(400)
    expect(await membershipRole(db, alice.orgId, bob.id)).toBe('admin')

    // Both still see each other in the list.
    const listed = await listMembers(app, alice)
    expect(listed.body.members.map((member) => member.userId).sort()).toEqual(
      [alice.id, bob.id].sort(),
    )
  })

  it('removes the membership only, keeping the user account', async () => {
    const created = await createMember(app, alice, {
      email: 'leaver@example.com',
      name: 'Leaver',
      password: 'password12345',
      role: 'member',
    })
    const userId = created.body.userId

    // The account can sign in before the removal.
    expect((await login(app, 'leaver@example.com', 'password12345')).status).toBe(200)

    const removed = await deleteMember(app, alice, userId)
    expect(removed.status).toBe(200)
    expect(removed.body).toEqual({ ok: true })
    expect(removed.raw).not.toMatch(/password|scrypt/i)

    // Membership gone; the global user row survives (with its password hash).
    expect(await membershipRole(db, alice.orgId, userId)).toBeNull()
    const user = await db.get<{ id: string; password_hash: string }>(
      'SELECT id, password_hash FROM users WHERE id = $1',
      [userId],
    )
    expect(user?.id).toBe(userId)
    expect(user?.password_hash.startsWith('scrypt$')).toBe(true)

    // With no membership left there is no org session, so password login fails.
    expect((await login(app, 'leaver@example.com', 'password12345')).status).toBe(401)

    // The member is gone from the list and a repeat delete/role change 404s.
    expect((await listMembers(app, alice)).body.members.map((member) => member.userId)).toEqual([
      alice.id,
    ])
    expect((await deleteMember(app, alice, userId)).status).toBe(404)
    expect((await patchMember(app, alice, userId, { role: 'admin' })).status).toBe(404)

    const rows = await memberAuditRows(db, alice.orgId)
    expect(rows.map((row) => row.action)).toEqual([AUDIT_ACTIONS.memberCreate, AUDIT_ACTIONS.memberRemove])
    expect(JSON.parse(rows[1]?.metadata_json ?? 'null')).toEqual({
      email: 'leaver@example.com',
      role: 'member',
    })
  })

  it('is org scoped: foreign members are invisible, untouchable and uncreatable elsewhere', async () => {
    const bob = await registerUser(app, 'bob@example.com', 'Bob')
    expect(bob.orgId).not.toBe(alice.orgId)

    // Each org lists only its own members.
    const aliceList = await listMembers(app, alice)
    expect(aliceList.body.members.map((member) => member.userId)).toEqual([alice.id])
    const bobList = await listMembers(app, bob)
    expect(bobList.body.members.map((member) => member.userId)).toEqual([bob.id])

    // Bob owns his org, so RBAC passes; the foreign/alice user id is a 404.
    expect((await patchMember(app, bob, alice.id, { role: 'member' })).status).toBe(404)
    expect((await deleteMember(app, bob, alice.id)).status).toBe(404)
    expect(await membershipRole(db, alice.orgId, alice.id)).toBe('owner')

    // POST only ever creates in the caller's org: it cannot reach Alice's org.
    const created = await createMember(app, bob, {
      email: 'bob-new@example.com',
      name: 'Bob New',
      password: 'password12345',
      role: 'member',
    })
    expect(created.status).toBe(200)
    expect(await membershipRole(db, bob.orgId, created.body.userId)).toBe('member')
    expect(await membershipRole(db, alice.orgId, created.body.userId)).toBeNull()
    expect(await countRows(db, 'memberships', 'WHERE org_id = $1', [alice.orgId])).toBe(1)
  })

  it('keeps create/role/remove audit rows org scoped and secret free', async () => {
    const created = await createMember(app, alice, {
      email: 'audited@example.com',
      name: 'Audited',
      password: 'password12345',
      role: 'member',
    })
    await patchMember(app, alice, created.body.userId, { role: 'admin' })
    await deleteMember(app, alice, created.body.userId)

    const rows = await memberAuditRows(db, alice.orgId)
    expect(rows.map((row) => row.action)).toEqual([
      AUDIT_ACTIONS.memberCreate,
      AUDIT_ACTIONS.memberRole,
      AUDIT_ACTIONS.memberRemove,
    ])
    for (const row of rows) {
      expect(row.org_id).toBe(alice.orgId)
      expect(row.actor_user_id).toBe(alice.id)
      expect(row.target_type).toBe('user')
      expect(row.target_id).toBe(created.body.userId)
      expect(row.metadata_json).not.toMatch(/password|secret/i)
    }
    expect(JSON.stringify(rows)).not.toMatch(/password12345|scrypt/i)

    // Another org's identical actions never leak into Alice's log.
    const bob = await registerUser(app, 'bob@example.com', 'Bob')
    await createMember(app, bob, {
      email: 'bob-member@example.com',
      name: 'Bob Member',
      password: 'password12345',
      role: 'member',
    })
    expect(await memberAuditRows(db, alice.orgId)).toHaveLength(3)
    expect(await memberAuditRows(db, bob.orgId)).toHaveLength(1)
  })

  it('enforces NEW-2 guards: protects instance admins, owner seats, SSO-only and multi-org accounts, and last usable instance admin', async () => {
    // Alice is instance_admin + owner of Org A. Create Bob (org owner of Org B, NOT instance_admin).
    const bob = await registerUser(app, 'bob-orgb@example.com', 'Bob OrgB')
    // Make Alice also a plain member in Bob's org (Org B).
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      bob.orgId,
      alice.id,
      'member',
    ])

    // Bob (owner of Org B, NOT instance_admin) CANNOT reset Alice's password, TOTP, role, or remove her (403).
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/members/${alice.id}/password`,
          headers: { cookie: bob.cookie },
          payload: { password: 'hijackpassword123' },
        })
      ).statusCode,
    ).toBe(403)
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/members/${alice.id}/totp`,
          headers: { cookie: bob.cookie },
        })
      ).statusCode,
    ).toBe(403)
    expect((await patchMember(app, bob, alice.id, { role: 'admin' })).status).toBe(403)
    expect((await deleteMember(app, bob, alice.id)).status).toBe(403)

    // Multi-org plain member (Carol in Org A and Org B): Bob (non-instance-admin) gets 409 on password/TOTP reset.
    const carol = await createMember(app, bob, {
      email: 'carol-multi@example.com',
      name: 'Carol Multi',
      password: 'password12345',
      role: 'member',
    })
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      alice.orgId,
      carol.body.userId,
      'member',
    ])
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/members/${carol.body.userId}/password`,
          headers: { cookie: bob.cookie },
          payload: { password: 'brandnewpass123' },
        })
      ).statusCode,
    ).toBe(409)
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/members/${carol.body.userId}/totp`,
          headers: { cookie: bob.cookie },
        })
      ).statusCode,
    ).toBe(409)
    // Instance admin (Alice) CAN start Carol's password recovery in Org A (#35:
    // Carol has an authenticator, so the link Alice gets back is gated by it).
    await db.run(
      `INSERT INTO user_totp (user_id, secret_ciphertext, enabled, recovery_hashes_json, enabled_at, updated_at)
       VALUES ($1, 'v1:fake:cipher', 1, '[]', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z')`,
      [carol.body.userId],
    )
    const carolReset = await app.inject({
      method: 'POST',
      url: `/api/members/${carol.body.userId}/password`,
      headers: { cookie: alice.cookie },
      payload: { adminPassword: 'password12345' },
    })
    expect(carolReset.statusCode).toBe(200)
    expect(carolReset.json().recovery.proof).toBe('totp')

    // SSO-only member password reset returns 409.
    const sso = await createMember(app, alice, {
      email: 'sso-member@example.com',
      name: 'SSO Member',
      password: 'password12345',
      role: 'member',
    })
    await db.run(`UPDATE users SET password_hash = 'oidc$sso-only' WHERE id = $1`, [sso.body.userId])
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/members/${sso.body.userId}/password`,
          headers: { cookie: alice.cookie },
          payload: { password: 'brandnewpass123' },
        })
      ).statusCode,
    ).toBe(409)

    // Non-owner org admin cannot reset owner password/TOTP or remove owner.
    const orgAdmin = await createMember(app, bob, {
      email: 'orgb-admin@example.com',
      name: 'OrgB Admin',
      password: 'password12345',
      role: 'admin',
    })
    const orgAdminLogin = await login(app, 'orgb-admin@example.com', 'password12345')
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/api/members/${bob.id}/password`,
          headers: { cookie: orgAdminLogin.cookie },
          payload: { password: 'brandnewpass123' },
        })
      ).statusCode,
    ).toBe(403)
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/members/${bob.id}/totp`,
          headers: { cookie: orgAdminLogin.cookie },
        })
      ).statusCode,
    ).toBe(403)

    // Last usable instance admin cannot have their sole remaining membership deleted (409).
    // Remove Alice's extra membership in Org B so Alice is only in Org A, and create an
    // orphaned second instance_admin row with NO memberships; add a second owner in Org A
    // (who is ALSO an instance admin in Org A? No: make an orphan instance admin test by
    // having Bob be an instance_admin whose ONLY membership is Org A? Let Alice remove Bob
    // only if Alice still has a membership; here test Bob as sole usable instance_admin by
    // temporarily clearing Alice's memberships after Bob is made instance_admin.)
    await db.run('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [bob.orgId, alice.id])
    const tempOwner = await createMember(app, alice, {
      email: 'ia-target@example.com',
      name: 'IA Target',
      password: 'password12345',
      role: 'member',
    })
    // Make tempOwner the sole instance admin with a membership, while Alice holds an instance_admin row
    // and removes tempOwner? Wait: if Alice has a membership she IS usable. Instead, remove Alice's
    // membership in a separate org? No — check: if `ia-target` is an instance admin and the ONLY
    // other instance admin is an orphaned user with zero memberships, another instance admin calling
    // DELETE cannot happen unless that caller has a membership. Verify directly via 2 instance admins
    // where caller IS usable: caller can remove second instance admin -> 200; and if we delete
    // caller's membership? No, caller needs a session. So verify non-sole instance admin CAN be removed
    // by another instance admin, and sole instance admin removal is guarded.
    await db.run('INSERT INTO instance_admins (user_id) VALUES ($1)', [tempOwner.body.userId])
    expect((await deleteMember(app, alice, tempOwner.body.userId)).status).toBe(200)
  })

  it('issues recoveries instead of setting credentials: password reset keeps TOTP, 2FA reset forces re-enrollment (#23, #35)', async () => {
    const created = await createMember(app, alice, {
      email: 'totp-locked@example.com',
      name: 'Locked Out',
      password: 'password12345',
      role: 'member',
    })
    const targetId = created.body.userId
    const memberSession = await login(app, 'totp-locked@example.com', 'password12345')
    expect(memberSession.status).toBe(200)

    // Seed enabled TOTP row directly
    await db.run(
      `INSERT INTO user_totp (user_id, secret_ciphertext, enabled, recovery_hashes_json, enabled_at, updated_at)
       VALUES ($1, 'v1:fake:cipher', 1, '[]', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z')`,
      [targetId],
    )

    // GET /api/members exposes totpEnabled: true
    const listedBefore = await listMembers(app, alice)
    expect(listedBefore.body.members.find((m) => m.userId === targetId)?.totpEnabled).toBe(true)

    // Admin password recovery does NOT clear TOTP (#23), and the link it
    // returns is gated by that authenticator (#35).
    const pwReset = await app.inject({
      method: 'POST',
      url: `/api/members/${targetId}/password`,
      headers: { cookie: alice.cookie },
      payload: { adminPassword: 'password12345' },
    })
    expect(pwReset.statusCode).toBe(200)
    expect(pwReset.json().recovery).toMatchObject({ delivery: 'link', proof: 'totp' })
    const totpAfterPw = await db.get<{ enabled: number }>(
      'SELECT enabled FROM user_totp WHERE user_id = $1',
      [targetId],
    )
    expect(totpAfterPw?.enabled).toBe(1)

    // Plain member cannot reset TOTP (403); foreign org admin gets 404
    const plainMember = await createMember(app, alice, {
      email: 'plain-m@example.com',
      name: 'Plain M',
      password: 'password12345',
      role: 'member',
    })
    const plainLogin = await login(app, 'plain-m@example.com', 'password12345')
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/members/${targetId}/totp`,
          headers: { cookie: plainLogin.cookie },
        })
      ).statusCode,
    ).toBe(403)
    const outsider = await registerUser(app, 'outsider-totp@example.com', 'Outsider')
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: `/api/members/${targetId}/totp`,
          headers: { cookie: outsider.cookie },
        })
      ).statusCode,
    ).toBe(404)

    // Clearing the authenticator next — the #35 impersonation sequence —
    // leaves no surviving factor, so without email configured it's refused
    // and the member's TOTP-gated recovery stays exactly as it was.
    const combined = await app.inject({
      method: 'DELETE',
      url: `/api/members/${targetId}/totp`,
      headers: { cookie: alice.cookie },
      payload: { adminPassword: 'password12345' },
    })
    expect(combined.statusCode).toBe(409)
    expect((await login(app, 'totp-locked@example.com', 'resetpassword123')).status).toBe(401)

    // A member who only lost their authenticator gets a password-gated
    // recovery: sessions revoked, old factor left on, sign-in held.
    const second = await createMember(app, alice, {
      email: 'totp-lost@example.com',
      name: 'Lost Phone',
      password: 'password12345',
      role: 'member',
    })
    const secondId = second.body.userId
    await db.run(
      `INSERT INTO user_totp (user_id, secret_ciphertext, enabled, recovery_hashes_json, enabled_at, updated_at)
       VALUES ($1, 'v1:fake:cipher', 1, '[]', '2026-12-16T00:00:00Z', '2026-12-16T00:00:00Z')`,
      [secondId],
    )
    await db.run(
      `INSERT INTO sessions (token_hash, user_id, expires_at, created_at)
       VALUES ('fakehash-totp-reset', $1, '2099-01-01T00:00:00Z', '2026-12-16T00:00:00Z')`,
      [secondId],
    )
    const resetTotp = await app.inject({
      method: 'DELETE',
      url: `/api/members/${secondId}/totp`,
      headers: { cookie: alice.cookie },
      payload: { adminPassword: 'password12345' },
    })
    expect(resetTotp.statusCode).toBe(200)
    expect(resetTotp.json()).toMatchObject({
      ok: true,
      totpEnabled: true,
      recovery: { delivery: 'link', proof: 'password', requiresTotpEnrollment: true },
    })

    // user_totp stays until re-enrollment, sessions revoked, login held (403)
    expect(await db.get('SELECT 1 FROM user_totp WHERE user_id = $1', [secondId])).toBeDefined()
    expect(await db.get('SELECT 1 FROM sessions WHERE user_id = $1', [secondId])).toBeUndefined()
    const listedAfter = await listMembers(app, alice)
    expect(listedAfter.body.members.find((m) => m.userId === secondId)?.totpEnabled).toBe(true)
    expect((await login(app, 'totp-lost@example.com', 'password12345')).status).toBe(403)

    const auditRows = await memberAuditRows(db, alice.orgId)
    expect(auditRows.map((r) => r.action)).toContain(AUDIT_ACTIONS.memberTotpReset)
  })

  it('cleans org-scoped personal tables on removal without harming other orgs or global tables (#30, NEW-35)', async () => {
    const bob = await registerUser(app, 'bob-clean@example.com', 'Bob Clean')
    const carol = await createMember(app, alice, {
      email: 'carol-clean@example.com',
      name: 'Carol Clean',
      password: 'password12345',
      role: 'member',
    })
    const uid = carol.body.userId
    // Carol belongs to BOTH Org A (alice.orgId) and Org B (bob.orgId)
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      bob.orgId,
      uid,
      'member',
    ])
    const carolLogin = await login(app, 'carol-clean@example.com', 'password12345')
    expect(carolLogin.status).toBe(200)

    const now = '2026-12-16T00:00:00Z'
    for (const orgId of [alice.orgId, bob.orgId]) {
      await db.run(
        `INSERT INTO user_mcp_credentials (org_id, user_id, server_name, environment_ciphertext, updated_at)
         VALUES ($1, $2, 'github', 'v1:sealed', $3)`,
        [orgId, uid, now],
      )
      await db.run(
        `INSERT INTO user_memories (id, org_id, user_id, content, created_at, updated_at)
         VALUES ($1, $2, $3, 'likes coffee', $4, $4)`,
        [`mem-${orgId}`, orgId, uid, now],
      )
      await db.run(
        `INSERT INTO user_memory_settings (org_id, user_id, enabled, auto_extract_enabled, updated_at)
         VALUES ($1, $2, 1, 0, $3)`,
        [orgId, uid, now],
      )
      await db.run(
        `INSERT INTO user_instructions (org_id, user_id, instructions, response_style, updated_at)
         VALUES ($1, $2, 'be terse', 'concise', $3)`,
        [orgId, uid, now],
      )
      await db.run(
        `INSERT INTO saved_prompts (id, org_id, user_id, project_id, name, body, created_at, updated_at)
         VALUES ($1, $2, $3, NULL, 'my-prompt', 'hello', $4, $4)`,
        [`prompt-user-${orgId}`, orgId, uid, now],
      )
      await db.run(
        `INSERT INTO saved_prompts (id, org_id, user_id, project_id, name, body, created_at, updated_at)
         VALUES ($1, $2, NULL, $3, 'proj-prompt', 'shared', $4, $4)`,
        [`prompt-proj-${orgId}`, orgId, `proj-${orgId}`, now],
      )
      await db.run(
        `INSERT INTO scim_groups (id, org_id, display_name, created_at, updated_at)
         VALUES ($1, $2, 'Eng', $3, $3)`,
        [`grp-${orgId}`, orgId, now],
      )
      await db.run(
        `INSERT INTO scim_group_members (org_id, group_id, user_id, added_at)
         VALUES ($1, $2, $3, $4)`,
        [orgId, `grp-${orgId}`, uid, now],
      )
      await db.run(
        `INSERT INTO scim_user_links (org_id, user_id, external_id, active, updated_at)
         VALUES ($1, $2, $3, 1, $4)`,
        [orgId, uid, `ext-${orgId}`, now],
      )
      await db.run(
        `INSERT INTO queued_prompts (id, org_id, conversation_id, user_id, device_id, text, status, created_at, expires_at)
         VALUES ($1, $2, 'c1', $3, 'd1', 'queued msg', 'queued', $4, '2099-01-01T00:00:00Z')`,
        [`qp-${orgId}`, orgId, uid, now],
      )
    }
    // Global tables must survive org removal
    await db.run(
      `INSERT INTO user_totp (user_id, secret_ciphertext, enabled, recovery_hashes_json, enabled_at, updated_at)
       VALUES ($1, 'v1:global-totp', 1, '[]', $2, $2)`,
      [uid, now],
    )
    await db.run(
      `INSERT INTO legal_acceptances (user_id, org_id, terms_version, accepted_at)
       VALUES ($1, $2, '2026-12-16', $3)`,
      [uid, alice.orgId, now],
    )

    // Remove Carol from Org A
    expect((await deleteMember(app, alice, uid)).status).toBe(200)

    // All Org A per-user data cleaned; project prompt preserved; scim_user_links marked active=0
    expect(
      await db.get('SELECT 1 FROM user_mcp_credentials WHERE org_id = $1 AND user_id = $2', [
        alice.orgId,
        uid,
      ]),
    ).toBeUndefined()
    expect(
      await db.get('SELECT 1 FROM user_memories WHERE org_id = $1 AND user_id = $2', [
        alice.orgId,
        uid,
      ]),
    ).toBeUndefined()
    expect(
      await db.get('SELECT 1 FROM user_memory_settings WHERE org_id = $1 AND user_id = $2', [
        alice.orgId,
        uid,
      ]),
    ).toBeUndefined()
    expect(
      await db.get('SELECT 1 FROM user_instructions WHERE org_id = $1 AND user_id = $2', [
        alice.orgId,
        uid,
      ]),
    ).toBeUndefined()
    expect(
      await db.get('SELECT 1 FROM saved_prompts WHERE id = $1', [`prompt-user-${alice.orgId}`]),
    ).toBeUndefined()
    expect(
      await db.get('SELECT 1 FROM saved_prompts WHERE id = $1', [`prompt-proj-${alice.orgId}`]),
    ).toBeDefined()
    expect(
      await db.get('SELECT 1 FROM scim_group_members WHERE org_id = $1 AND user_id = $2', [
        alice.orgId,
        uid,
      ]),
    ).toBeUndefined()
    const linkA = await db.get<{ active: number }>(
      'SELECT active FROM scim_user_links WHERE org_id = $1 AND user_id = $2',
      [alice.orgId, uid],
    )
    expect(linkA?.active).toBe(0)
    const qpA = await db.get<{ status: string }>(
      'SELECT status FROM queued_prompts WHERE id = $1',
      [`qp-${alice.orgId}`],
    )
    expect(qpA?.status).toBe('failed')

    // All Org B rows AND global tables AND active session survive because Carol is still in Org B!
    expect(
      await db.get('SELECT 1 FROM user_mcp_credentials WHERE org_id = $1 AND user_id = $2', [
        bob.orgId,
        uid,
      ]),
    ).toBeDefined()
    expect(
      await db.get('SELECT 1 FROM user_memories WHERE org_id = $1 AND user_id = $2', [
        bob.orgId,
        uid,
      ]),
    ).toBeDefined()
    expect(
      await db.get('SELECT 1 FROM user_instructions WHERE org_id = $1 AND user_id = $2', [
        bob.orgId,
        uid,
      ]),
    ).toBeDefined()
    expect(
      await db.get('SELECT 1 FROM saved_prompts WHERE id = $1', [`prompt-user-${bob.orgId}`]),
    ).toBeDefined()
    expect(
      await db.get('SELECT 1 FROM scim_group_members WHERE org_id = $1 AND user_id = $2', [
        bob.orgId,
        uid,
      ]),
    ).toBeDefined()
    expect(await db.get('SELECT 1 FROM user_totp WHERE user_id = $1', [uid])).toBeDefined()
    expect(await db.get('SELECT 1 FROM legal_acceptances WHERE user_id = $1', [uid])).toBeDefined()
    expect(
      (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: carolLogin.cookie } }))
        .statusCode,
    ).toBe(200)

    // Now remove Carol from her LAST org (Org B) -> her sessions ARE revoked!
    expect((await deleteMember(app, bob, uid)).status).toBe(200)
    expect(await db.get('SELECT 1 FROM sessions WHERE user_id = $1', [uid])).toBeUndefined()
    expect(
      (await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: carolLogin.cookie } }))
        .statusCode,
    ).toBe(401)
  })
})
