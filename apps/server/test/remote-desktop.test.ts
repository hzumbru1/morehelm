/**
 * Remote-desktop workspace links tests (slice 5).
 *
 * Runs on an isolated in-memory PGlite Postgres (see helpers/db.ts) and wires
 * the auth, workspace-registry and device routes directly, so the suite does
 * not depend on the HTTP integration in app.ts.
 *
 * Covered:
 *  - POST /api/workspaces accepts an optional `deviceId` for the
 *    `remote-desktop` kind (returned on the row) and rejects it for every
 *    other kind with 400;
 *  - a `deviceId` naming an unknown device or a device from another org is a
 *    404 and never confirms the device exists;
 *  - deleting the device clears `device_id` on the link (the row is kept) so
 *    the panel falls back to the stored URL.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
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

interface WorkspaceBody {
  id?: string
  name?: string
  kind?: string
  url?: string
  deviceId?: string | null
  error?: string
}

let db: Db
let app: FastifyInstance

async function buildApp(): Promise<FastifyInstance> {
  const next = Fastify()
  await next.register(cookie)
  registerAuthRoutes(next, db)
  registerWorkspaceRoutes(next, db)
  registerDeviceRoutes(next, db)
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

async function insertDevice(owner: TestUser, name: string): Promise<string> {
  const id = newId()
  await db.run(
    `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
     VALUES ($1, $2, $3, $4, 'open-terminal', 'unknown', $5, NULL, $6)`,
    [
      id,
      owner.orgId,
      owner.id,
      name,
      JSON.stringify({ terminal: true, files: true, browser: true, desktop: true, harnesses: [] }),
      nowIso(),
    ],
  )
  return id
}

async function createWorkspace(
  caller: TestUser,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: WorkspaceBody }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/workspaces',
    headers: { cookie: caller.cookie },
    payload,
  })
  return { status: res.statusCode, body: res.json() as WorkspaceBody }
}

beforeEach(async () => {
  db = await createTestDb()
  app = await buildApp()
  resetRateLimits()
})

afterEach(async () => {
  await app.close()
})

describe('remote-desktop workspace links', () => {
  it('accepts a deviceId for remote-desktop and returns it on the row', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')
    const deviceId = await insertDevice(owner, 'Mini')

    const { status, body } = await createWorkspace(owner, {
      name: 'Mini desktop',
      kind: 'remote-desktop',
      url: 'https://mini.example.com/',
      scope: 'org',
      deviceId,
    })
    expect(status).toBe(200)
    expect(body.kind).toBe('remote-desktop')
    expect(body.deviceId).toBe(deviceId)

    const rows = await db.all<{ device_id: string | null }>(
      'SELECT device_id FROM workspaces WHERE id = $1',
      [body.id],
    )
    expect(rows[0].device_id).toBe(deviceId)
  })

  it('remote-desktop without a device is a plain link (deviceId null)', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')
    const { status, body } = await createWorkspace(owner, {
      name: 'Plain desktop',
      kind: 'remote-desktop',
      url: 'https://desktop.example.com/',
      scope: 'org',
    })
    expect(status).toBe(200)
    expect(body.deviceId).toBeNull()
  })

  it('a deviceId on any other kind is a 400', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')
    const deviceId = await insertDevice(owner, 'Mini')

    for (const kind of ['openchamber', 'open-terminal']) {
      const { status } = await createWorkspace(owner, {
        name: 'Wrong kind',
        kind,
        url: 'https://example.com/',
        scope: 'org',
        deviceId,
      })
      expect(status).toBe(400)
    }
  })

  it('an unknown or foreign device is a 404', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')
    const other = await registerUser('other@example.com', 'Other')
    const foreignDeviceId = await insertDevice(other, 'Foreign')

    const unknown = await createWorkspace(owner, {
      name: 'Ghost',
      kind: 'remote-desktop',
      url: 'https://example.com/',
      scope: 'org',
      deviceId: 'no-such-device',
    })
    expect(unknown.status).toBe(404)

    const foreign = await createWorkspace(owner, {
      name: 'Foreign',
      kind: 'remote-desktop',
      url: 'https://example.com/',
      scope: 'org',
      deviceId: foreignDeviceId,
    })
    expect(foreign.status).toBe(404)
    expect(foreign.body.error).toBe(unknown.body.error)
  })

  it('deleting the device clears device_id and keeps the link', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')
    const deviceId = await insertDevice(owner, 'Mini')
    const { body } = await createWorkspace(owner, {
      name: 'Mini desktop',
      kind: 'remote-desktop',
      url: 'https://mini.example.com/',
      scope: 'org',
      deviceId,
    })
    expect(body.deviceId).toBe(deviceId)

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/devices/${deviceId}`,
      headers: { cookie: owner.cookie },
    })
    expect(deleted.statusCode).toBe(200)

    const rows = await db.all<{ device_id: string | null; url: string }>(
      'SELECT device_id, url FROM workspaces WHERE id = $1',
      [body.id],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0].device_id).toBeNull()
    expect(rows[0].url).toBe('https://mini.example.com/')

    // The list route still returns the row, now as a plain link.
    const list = await app.inject({
      method: 'GET',
      url: '/api/workspaces',
      headers: { cookie: owner.cookie },
    })
    const workspaces = (list.json() as { workspaces: Workspace[] }).workspaces
    expect(workspaces).toHaveLength(1)
    expect(workspaces[0].deviceId).toBeNull()
  })

  it('members cannot create workspace links', async () => {
    const owner = await registerUser('owner@example.com', 'Owner')
    const member = await registerUser('member@example.com', 'Member')
    await joinOrg(member, owner.orgId, 'member')
    const { status } = await createWorkspace(member, {
      name: 'Nope',
      kind: 'remote-desktop',
      url: 'https://example.com/',
      scope: 'org',
    })
    expect(status).toBe(403)
  })
})
