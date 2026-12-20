/**
 * Workspace registry tests: CRUD, RBAC, member visibility, org isolation,
 * URL/name/kind validation and the audit trail.
 *
 * Runs on an isolated in-memory PGlite Postgres (see helpers/db.ts) and wires
 * the routes directly (like devices.test.ts), so the suite does not depend on
 * the HTTP integration in app.ts.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import { createTestDb } from './helpers/db.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerWorkspaceRoutes, type Workspace } from '../src/routes/workspaces.js'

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

interface WorkspaceListBody {
  workspaces: Workspace[]
}

interface AuditRow {
  action: string
  org_id: string
  actor_user_id: string | null
  target_type: string | null
  target_id: string | null
  metadata_json: string | null
}

async function buildApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify()
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerWorkspaceRoutes(app, db)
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

async function createWorkspace(
  app: FastifyInstance,
  user: TestUser,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: Workspace }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/workspaces',
    headers: { cookie: user.cookie },
    payload,
  })
  return { status: res.statusCode, body: res.json() as Workspace }
}

async function listWorkspaces(
  app: FastifyInstance,
  user: TestUser,
): Promise<{ status: number; body: WorkspaceListBody }> {
  const res = await app.inject({
    method: 'GET',
    url: '/api/workspaces',
    headers: { cookie: user.cookie },
  })
  return { status: res.statusCode, body: res.json() as WorkspaceListBody }
}

async function putWorkspace(
  app: FastifyInstance,
  user: TestUser,
  id: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: Workspace }> {
  const res = await app.inject({
    method: 'PUT',
    url: `/api/workspaces/${id}`,
    headers: { cookie: user.cookie },
    payload,
  })
  return { status: res.statusCode, body: res.json() as Workspace }
}

async function deleteWorkspace(
  app: FastifyInstance,
  user: TestUser,
  id: string,
): Promise<{ status: number; body: { ok?: boolean; error?: string } }> {
  const res = await app.inject({
    method: 'DELETE',
    url: `/api/workspaces/${id}`,
    headers: { cookie: user.cookie },
  })
  return { status: res.statusCode, body: res.json() as { ok?: boolean; error?: string } }
}

/** Insert a workspace row directly (used to create rows owned by a member). */
async function seedWorkspace(
  db: Db,
  input: {
    orgId: string
    ownerUserId: string | null
    createdBy: string
    name?: string
    kind?: 'openchamber' | 'open-terminal'
    url?: string
  },
): Promise<string> {
  const id = newId()
  await db.run(
    `INSERT INTO workspaces
       (id, org_id, owner_user_id, name, kind, url, created_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      id,
      input.orgId,
      input.ownerUserId,
      input.name ?? 'Seeded workspace',
      input.kind ?? 'openchamber',
      input.url ?? 'https://seeded.example.com',
      input.createdBy,
      nowIso(),
    ],
  )
  return id
}

function workspaceAuditRows(db: Db, orgId: string): Promise<AuditRow[]> {
  return db.all<AuditRow>(
    `SELECT action, org_id, actor_user_id, target_type, target_id, metadata_json
       FROM audit_events
      WHERE org_id = $1 AND action LIKE 'workspace.%'
      ORDER BY created_at ASC`,
    [orgId],
  )
}

describe('workspace routes auth', () => {
  let app: FastifyInstance
  let db: Db

  beforeEach(async () => {
    db = await createTestDb()
    app = await buildApp(db)
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('requires a session for every workspace route', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/workspaces' })).statusCode).toBe(401)
    expect(
      (await app.inject({ method: 'POST', url: '/api/workspaces', payload: { name: 'x' } }))
        .statusCode,
    ).toBe(401)
    expect(
      (await app.inject({ method: 'PUT', url: '/api/workspaces/abc', payload: { name: 'x' } }))
        .statusCode,
    ).toBe(401)
    expect((await app.inject({ method: 'DELETE', url: '/api/workspaces/abc' })).statusCode).toBe(401)

    // A forged cookie is treated as anonymous, never as an owner.
    const forged = await app.inject({
      method: 'GET',
      url: '/api/workspaces',
      headers: { cookie: 'wb_session=forged' },
    })
    expect(forged.statusCode).toBe(401)
  })
})

describe('workspace registry', () => {
  let app: FastifyInstance
  let db: Db
  let alice: TestUser

  beforeEach(async () => {
    db = await createTestDb()
    app = await buildApp(db)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('creates an org-shared workspace and lists it', async () => {
    const { status, body } = await createWorkspace(app, alice, {
      name: '  Team OpenChamber  ',
      kind: 'openchamber',
      url: 'https://openchamber.example.com/ui',
      scope: 'org',
    })

    expect(status).toBe(200)
    expect(body.id).toBeTruthy()
    expect(body.orgId).toBe(alice.orgId)
    expect(body.name).toBe('Team OpenChamber')
    expect(body.kind).toBe('openchamber')
    expect(body.url).toBe('https://openchamber.example.com/ui')
    expect(body.ownerUserId).toBeNull()
    expect(body.createdBy).toBe(alice.id)
    expect(Date.parse(body.createdAt)).not.toBeNaN()

    const listed = await listWorkspaces(app, alice)
    expect(listed.status).toBe(200)
    expect(listed.body.workspaces).toEqual([body])
  })

  it('creates a user-scoped workspace owned by the creator and defaults scope to org', async () => {
    const mine = await createWorkspace(app, alice, {
      name: 'My Open Terminal',
      kind: 'open-terminal',
      url: 'http://127.0.0.1:18080',
      scope: 'user',
    })
    expect(mine.status).toBe(200)
    expect(mine.body.ownerUserId).toBe(alice.id)

    const shared = await createWorkspace(app, alice, {
      name: 'Shared',
      kind: 'open-terminal',
      url: 'http://127.0.0.1:18081',
    })
    expect(shared.status).toBe(200)
    expect(shared.body.ownerUserId).toBeNull()
  })

  it('updates name and url, keeping the untouched field', async () => {
    const created = await createWorkspace(app, alice, {
      name: 'Original',
      kind: 'openchamber',
      url: 'https://original.example.com',
      scope: 'org',
    })

    const renamed = await putWorkspace(app, alice, created.body.id, { name: 'Renamed' })
    expect(renamed.status).toBe(200)
    expect(renamed.body.name).toBe('Renamed')
    expect(renamed.body.url).toBe('https://original.example.com')
    expect(renamed.body.id).toBe(created.body.id)

    const reurl = await putWorkspace(app, alice, created.body.id, {
      url: 'https://new.example.com/app',
    })
    expect(reurl.status).toBe(200)
    expect(reurl.body.name).toBe('Renamed')
    expect(reurl.body.url).toBe('https://new.example.com/app')

    const listed = await listWorkspaces(app, alice)
    expect(listed.body.workspaces).toHaveLength(1)
    expect(listed.body.workspaces[0]).toMatchObject({
      name: 'Renamed',
      url: 'https://new.example.com/app',
    })

    const empty = await putWorkspace(app, alice, created.body.id, {})
    expect(empty.status).toBe(400)
  })

  it('deletes a workspace and 404s afterwards', async () => {
    const created = await createWorkspace(app, alice, {
      name: 'Doomed',
      kind: 'openchamber',
      url: 'https://doomed.example.com',
      scope: 'org',
    })

    const deleted = await deleteWorkspace(app, alice, created.body.id)
    expect(deleted.status).toBe(200)
    expect(deleted.body).toEqual({ ok: true })

    expect((await listWorkspaces(app, alice)).body.workspaces).toEqual([])
    expect((await putWorkspace(app, alice, created.body.id, { name: 'x' })).status).toBe(404)
    expect((await deleteWorkspace(app, alice, created.body.id)).status).toBe(404)
  })

  it('rejects invalid names, kinds, scopes and URLs', async () => {
    const base = { name: 'ok', kind: 'openchamber', url: 'https://example.com', scope: 'org' }

    // name
    expect((await createWorkspace(app, alice, { ...base, name: undefined })).status).toBe(400)
    expect((await createWorkspace(app, alice, { ...base, name: '   ' })).status).toBe(400)
    expect((await createWorkspace(app, alice, { ...base, name: 'x'.repeat(121) })).status).toBe(400)

    // kind
    expect((await createWorkspace(app, alice, { ...base, kind: undefined })).status).toBe(400)
    expect((await createWorkspace(app, alice, { ...base, kind: 'toaster' })).status).toBe(400)
    expect((await createWorkspace(app, alice, { ...base, kind: 'OpenChamber' })).status).toBe(400)

    // scope
    expect((await createWorkspace(app, alice, { ...base, scope: 'team' })).status).toBe(400)

    // url
    for (const url of [
      undefined,
      '',
      'not a url',
      '/relative/path',
      'ftp://example.com',
      'javascript:alert(1)',
      // embedded credentials, in the authority or in the query string
      'https://user:secret@example.com',
      'https://example.com/?token=abc',
      'https://example.com/?api_key=abc',
    ]) {
      const res = await createWorkspace(app, alice, { ...base, url })
      expect(res.status, String(url)).toBe(400)
    }

    // Nothing invalid was persisted.
    expect((await listWorkspaces(app, alice)).body.workspaces).toEqual([])
  })

  it('accepts both kinds and http(s) URLs without changing the URL text', async () => {
    const http = await createWorkspace(app, alice, {
      name: 'Terminal',
      kind: 'open-terminal',
      url: 'http://127.0.0.1:18080/',
      scope: 'org',
    })
    expect(http.status).toBe(200)
    expect(http.body.url).toBe('http://127.0.0.1:18080/')

    const https = await createWorkspace(app, alice, {
      name: 'Chamber',
      kind: 'openchamber',
      url: 'https://hub.example.ts.net:8443/',
      scope: 'org',
    })
    expect(https.status).toBe(200)
    expect(https.body.kind).toBe('openchamber')
  })

  it('is org scoped: another org can neither see nor change these workspaces', async () => {
    const bob = await registerUser(app, 'bob@example.com', 'Bob')
    expect(bob.orgId).not.toBe(alice.orgId)

    const aliceWorkspace = await createWorkspace(app, alice, {
      name: 'Alice only',
      kind: 'openchamber',
      url: 'https://alice.example.com',
      scope: 'org',
    })
    expect(aliceWorkspace.status).toBe(200)

    expect((await listWorkspaces(app, bob)).body.workspaces).toEqual([])

    // Foreign ids are indistinguishable from missing ones and are never changed.
    expect((await putWorkspace(app, bob, aliceWorkspace.body.id, { name: 'hijack' })).status).toBe(404)
    expect((await deleteWorkspace(app, bob, aliceWorkspace.body.id)).status).toBe(404)

    const rows = await db.all<{ id: string; name: string }>(
      'SELECT id, name FROM workspaces WHERE org_id = $1',
      [alice.orgId],
    )
    expect(rows).toEqual([{ id: aliceWorkspace.body.id, name: 'Alice only' }])
    expect(
      await db.get('SELECT 1 AS x FROM workspaces WHERE org_id = $1', [bob.orgId]),
    ).toBeUndefined()
  })

  it('shows members org-shared rows plus their own, and all rows to owners/admins', async () => {
    const bob = await registerUser(app, 'bob2@example.com', 'Bob Two')
    await joinOrg(db, bob, alice.orgId, 'member')

    const sharedId = await seedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
      name: 'Org shared',
    })
    const aliceOnlyId = await seedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: alice.id,
      createdBy: alice.id,
      name: 'Alice private',
    })
    const bobOnlyId = await seedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: bob.id,
      createdBy: bob.id,
      name: 'Bob private',
    })

    const asMember = await listWorkspaces(app, bob)
    expect(asMember.status).toBe(200)
    expect(asMember.body.workspaces.map((workspace) => workspace.id).sort()).toEqual(
      [sharedId, bobOnlyId].sort(),
    )

    // The owner sees every row in the org.
    const asOwner = await listWorkspaces(app, alice)
    expect(asOwner.body.workspaces.map((workspace) => workspace.id).sort()).toEqual(
      [sharedId, aliceOnlyId, bobOnlyId].sort(),
    )

    // An admin likewise sees every row in the org.
    await db.run('UPDATE memberships SET role = $1 WHERE org_id = $2 AND user_id = $3', [
      'admin',
      alice.orgId,
      bob.id,
    ])
    const asAdmin = await listWorkspaces(app, bob)
    expect(asAdmin.body.workspaces.map((workspace) => workspace.id).sort()).toEqual(
      [sharedId, aliceOnlyId, bobOnlyId].sort(),
    )
  })

  it('only owners/admins create workspaces; a member may edit and delete its own row', async () => {
    const bob = await registerUser(app, 'bob3@example.com', 'Bob Three')
    await joinOrg(db, bob, alice.orgId, 'member')

    const forbiddenCreate = await createWorkspace(app, bob, {
      name: 'Nope',
      kind: 'openchamber',
      url: 'https://nope.example.com',
      scope: 'org',
    })
    expect(forbiddenCreate.status).toBe(403)

    const sharedId = await seedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: null,
      createdBy: alice.id,
      name: 'Org shared',
    })
    const aliceOwnId = await seedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: alice.id,
      createdBy: alice.id,
      name: 'Alice own',
    })
    const bobOwnId = await seedWorkspace(db, {
      orgId: alice.orgId,
      ownerUserId: bob.id,
      createdBy: bob.id,
      name: 'Bob own',
    })

    // A member cannot touch org-shared or someone else's row...
    expect((await putWorkspace(app, bob, sharedId, { name: 'x' })).status).toBe(403)
    expect((await deleteWorkspace(app, bob, sharedId)).status).toBe(403)
    expect((await putWorkspace(app, bob, aliceOwnId, { name: 'x' })).status).toBe(403)

    // ...but owns (and can edit/delete) its own user-scoped row.
    const ownUpdate = await putWorkspace(app, bob, bobOwnId, { name: 'Bob renamed' })
    expect(ownUpdate.status).toBe(200)
    expect(ownUpdate.body.ownerUserId).toBe(bob.id)
    expect(ownUpdate.body.name).toBe('Bob renamed')
    expect((await deleteWorkspace(app, bob, bobOwnId)).status).toBe(200)

    // An admin can change any row in the org, including another user's.
    await db.run('UPDATE memberships SET role = $1 WHERE org_id = $2 AND user_id = $3', [
      'admin',
      alice.orgId,
      bob.id,
    ])
    expect((await putWorkspace(app, bob, aliceOwnId, { name: 'Admin renamed' })).status).toBe(200)
    expect((await deleteWorkspace(app, bob, sharedId)).status).toBe(200)

    // A member cannot regain create rights by switching scope.
    await db.run('UPDATE memberships SET role = $1 WHERE org_id = $2 AND user_id = $3', [
      'member',
      alice.orgId,
      bob.id,
    ])
    expect(
      (
        await createWorkspace(app, bob, {
          name: 'Still nope',
          kind: 'open-terminal',
          url: 'https://nope.example.com',
          scope: 'user',
        })
      ).status,
    ).toBe(403)
  })

  it('audits create, update and delete with the workspace as target', async () => {
    const created = await createWorkspace(app, alice, {
      name: 'Audited',
      kind: 'openchamber',
      url: 'https://audited.example.com',
      scope: 'org',
    })
    expect(created.status).toBe(200)

    const updated = await putWorkspace(app, alice, created.body.id, {
      name: 'Audited v2',
      url: 'https://audited.example.com/v2',
    })
    expect(updated.status).toBe(200)

    expect((await deleteWorkspace(app, alice, created.body.id)).status).toBe(200)

    const rows = await workspaceAuditRows(db, alice.orgId)
    expect(rows.map((row) => row.action)).toEqual([
      AUDIT_ACTIONS.workspaceCreate,
      AUDIT_ACTIONS.workspaceUpdate,
      AUDIT_ACTIONS.workspaceDelete,
    ])

    for (const row of rows) {
      expect(row.org_id).toBe(alice.orgId)
      expect(row.actor_user_id).toBe(alice.id)
      expect(row.target_type).toBe('workspace')
      expect(row.target_id).toBe(created.body.id)
    }

    expect(JSON.parse(rows[0]?.metadata_json ?? 'null')).toEqual({
      name: 'Audited',
      kind: 'openchamber',
      scope: 'org',
    })
    expect(JSON.parse(rows[1]?.metadata_json ?? 'null')).toEqual({
      name: 'Audited v2',
      url: 'https://audited.example.com/v2',
    })
    expect(JSON.parse(rows[2]?.metadata_json ?? 'null')).toEqual({
      name: 'Audited v2',
      kind: 'openchamber',
    })

    // No credential ever reaches the audit log.
    expect(JSON.stringify(rows)).not.toMatch(/password|secret/i)
  })

  it('keeps workspace audit rows scoped to their org', async () => {
    const bob = await registerUser(app, 'audit-org-b@example.com', 'Bob Audit')
    await createWorkspace(app, alice, {
      name: 'A',
      kind: 'openchamber',
      url: 'https://a.example.com',
      scope: 'org',
    })
    await createWorkspace(app, bob, {
      name: 'B',
      kind: 'openchamber',
      url: 'https://b.example.com',
      scope: 'org',
    })

    const aliceAudit = await workspaceAuditRows(db, alice.orgId)
    const bobAudit = await workspaceAuditRows(db, bob.orgId)
    expect(aliceAudit).toHaveLength(1)
    expect(bobAudit).toHaveLength(1)
    expect(aliceAudit[0]?.actor_user_id).toBe(alice.id)
    expect(bobAudit[0]?.actor_user_id).toBe(bob.id)
  })

  it('enforces the kind CHECK constraint at the database level', async () => {
    await expect(
      db.run(
        `INSERT INTO workspaces
           (id, org_id, owner_user_id, name, kind, url, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [newId(), alice.orgId, null, 'bad', 'toaster', 'https://x.example.com', alice.id, nowIso()],
      ),
    ).rejects.toThrow()
  })
})
