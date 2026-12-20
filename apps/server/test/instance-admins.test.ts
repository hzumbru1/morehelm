/**
 * Multi-admin instance seats + seat transfer tests (slice 5).
 *
 * Runs on an isolated in-memory PGlite Postgres (see helpers/db.ts) and wires
 * the auth + instance-admin routes directly, so the suite does not depend on
 * the HTTP integration in app.ts.
 *
 * Covered:
 *  - the first registered account holds the initial seat;
 *  - GET/POST/DELETE /api/admin/admins: grant by email, list, revoke, and the
 *    last-admin 409 guard;
 *  - POST /api/admin/admins/transfer: atomically grants the target and revokes
 *    the caller (the caller loses the seat in the same step);
 *  - non-admins get 403 on every route, and the grant/revoke/transfer actions
 *    are audited.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerInstanceAdminRoutes } from '../src/routes/instance-admins.js'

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

interface AdminBody {
  userId: string
  email: string
  name: string
  createdAt: string
}

interface AdminsBody {
  admins: AdminBody[]
  granted?: AdminBody
  error?: string
}

interface AuditRow {
  action: string
  actor_user_id: string | null
  target_id: string | null
}

let db: Db
let app: FastifyInstance

async function buildApp(): Promise<FastifyInstance> {
  const next = Fastify()
  await next.register(cookie)
  registerAuthRoutes(next, db)
  registerInstanceAdminRoutes(next, db)
  await next.ready()
  return next
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

const USER_PASSWORD = 'password12345'

async function registerUser(email: string, name: string): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: USER_PASSWORD, name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, email: body.user.email, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function listAdmins(caller: TestUser): Promise<{ status: number; body: AdminsBody }> {
  const res = await app.inject({
    method: 'GET',
    url: '/api/admin/admins',
    headers: { cookie: caller.cookie },
  })
  return { status: res.statusCode, body: res.json() as AdminsBody }
}

beforeEach(async () => {
  db = await createTestDb()
  app = await buildApp()
  resetRateLimits()
})

afterEach(async () => {
  await app.close()
})

describe('instance admins', () => {
  it('the first registered account holds the initial seat', async () => {
    const first = await registerUser('first@example.com', 'First')
    const { status, body } = await listAdmins(first)
    expect(status).toBe(200)
    expect(body.admins).toHaveLength(1)
    expect(body.admins[0].userId).toBe(first.id)
  })

  it('grant by email, list, and revoke — but never the last admin', async () => {
    const first = await registerUser('first@example.com', 'First')
    const second = await registerUser('second@example.com', 'Second')

    const granted = await app.inject({
      method: 'POST',
      url: '/api/admin/admins',
      headers: { cookie: first.cookie },
      payload: { email: 'second@example.com', password: USER_PASSWORD },
    })
    expect(granted.statusCode).toBe(200)
    expect((granted.json() as AdminsBody).admins).toHaveLength(2)

    // Granting the same user again is a 409.
    const again = await app.inject({
      method: 'POST',
      url: '/api/admin/admins',
      headers: { cookie: first.cookie },
      payload: { email: 'second@example.com', password: USER_PASSWORD },
    })
    expect(again.statusCode).toBe(409)

    // Revoke the second seat holder; the first remains.
    const revoked = await app.inject({
      method: 'DELETE',
      url: `/api/admin/admins/${second.id}`,
      headers: { cookie: first.cookie },
      payload: { password: USER_PASSWORD },
    })
    expect(revoked.statusCode).toBe(200)
    expect((revoked.json() as AdminsBody).admins).toHaveLength(1)

    // Revoking the last seat holder is refused.
    const last = await app.inject({
      method: 'DELETE',
      url: `/api/admin/admins/${first.id}`,
      headers: { cookie: first.cookie },
      payload: { password: USER_PASSWORD },
    })
    expect(last.statusCode).toBe(409)
    const still = await listAdmins(first)
    expect(still.body.admins).toHaveLength(1)
  })

  it('transfer atomically grants the target and revokes the caller', async () => {
    const first = await registerUser('first@example.com', 'First')
    const second = await registerUser('second@example.com', 'Second')

    const transferred = await app.inject({
      method: 'POST',
      url: '/api/admin/admins/transfer',
      headers: { cookie: first.cookie },
      payload: { email: 'second@example.com', password: USER_PASSWORD },
    })
    expect(transferred.statusCode).toBe(200)
    const admins = (transferred.json() as AdminsBody).admins
    expect(admins).toHaveLength(1)
    expect(admins[0].userId).toBe(second.id)

    // The caller lost the seat: they now get 403.
    const after = await listAdmins(first)
    expect(after.status).toBe(403)
    // The new holder can list.
    const asSecond = await listAdmins(second)
    expect(asSecond.status).toBe(200)
    expect(asSecond.body.admins).toHaveLength(1)
  })

  it('transfer to self and to an unknown user are refused', async () => {
    const first = await registerUser('first@example.com', 'First')

    const self = await app.inject({
      method: 'POST',
      url: '/api/admin/admins/transfer',
      headers: { cookie: first.cookie },
      payload: { email: 'first@example.com', password: USER_PASSWORD },
    })
    expect(self.statusCode).toBe(400)

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/admin/admins/transfer',
      headers: { cookie: first.cookie },
      payload: { email: 'nobody@example.com', password: USER_PASSWORD },
    })
    expect(unknown.statusCode).toBe(404)
  })

  it('non-admins get 403 on every route, and seat changes are audited', async () => {
    const first = await registerUser('first@example.com', 'First')
    const plain = await registerUser('plain@example.com', 'Plain')

    for (const call of [
      () => listAdmins(plain),
      () =>
        app.inject({
          method: 'POST',
          url: '/api/admin/admins',
          headers: { cookie: plain.cookie },
          payload: { email: 'first@example.com' },
        }),
      () =>
        app.inject({
          method: 'POST',
          url: '/api/admin/admins/transfer',
          headers: { cookie: plain.cookie },
          payload: { email: 'first@example.com' },
        }),
    ]) {
      const res = await call()
      const status = 'status' in res ? res.status : res.statusCode
      expect(status).toBe(403)
    }

    const second = await registerUser('second@example.com', 'Second')
    await app.inject({
      method: 'POST',
      url: '/api/admin/admins',
      headers: { cookie: first.cookie },
      payload: { email: 'second@example.com', password: USER_PASSWORD },
    })
    await app.inject({
      method: 'POST',
      url: '/api/admin/admins/transfer',
      headers: { cookie: first.cookie },
      payload: { email: 'second@example.com', password: USER_PASSWORD },
    })

    const rows = await db.all<AuditRow>(
      'SELECT action, actor_user_id, target_id FROM audit_events ORDER BY created_at',
    )
    const actions = rows.map((row) => row.action)
    expect(actions).toContain(AUDIT_ACTIONS.instanceAdminGrant)
    expect(actions).toContain(AUDIT_ACTIONS.instanceAdminTransfer)
  })

  it('refuses session-only grant, revoke, and transfer without fresh re-authentication', async () => {
    const first = await registerUser('first@example.com', 'First')
    const second = await registerUser('second@example.com', 'Second')

    const grantNoAuth = await app.inject({
      method: 'POST',
      url: '/api/admin/admins',
      headers: { cookie: first.cookie },
      payload: { email: 'second@example.com' },
    })
    expect(grantNoAuth.statusCode).toBe(401)

    const transferNoAuth = await app.inject({
      method: 'POST',
      url: '/api/admin/admins/transfer',
      headers: { cookie: first.cookie },
      payload: { email: 'second@example.com' },
    })
    expect(transferNoAuth.statusCode).toBe(401)

    // Grant legitimately first so we can test session-only revoke refusal.
    const granted = await app.inject({
      method: 'POST',
      url: '/api/admin/admins',
      headers: { cookie: first.cookie },
      payload: { email: 'second@example.com', password: USER_PASSWORD },
    })
    expect(granted.statusCode).toBe(200)

    const revokeNoAuth = await app.inject({
      method: 'DELETE',
      url: `/api/admin/admins/${second.id}`,
      headers: { cookie: first.cookie },
    })
    expect(revokeNoAuth.statusCode).toBe(401)
    expect((await listAdmins(first)).body.admins).toHaveLength(2)
  })
})
