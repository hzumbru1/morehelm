/**
 * Reusable enrollment keys (#161): a longer-lived, limited-use alternative to
 * the single-use pairing code, claimed through the same public route.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { type Db, withTransaction } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { cleanupOrgMemberData } from '../src/member-cleanup.js'
import { insertRecovery } from '../src/account-recovery.js'
import { saveDeviceRegistrationSettings } from '../src/org-device-settings.js'
import { exportBackup } from '../src/backup.js'

const PASSWORD = 'password1234'
const DIRECT = { name: 'Studio PC', baseUrl: 'http://100.64.0.2:18080', token: 'ot-secret-value' }

let db: Db
let app: FastifyInstance
let savedEnv: Record<string, string | undefined>

beforeEach(async () => {
  savedEnv = {
    [INSTANCE_SECRET_KEY_ENV]: process.env[INSTANCE_SECRET_KEY_ENV],
    [ALLOW_REGISTRATION_ENV]: process.env[ALLOW_REGISTRATION_ENV],
  }
  process.env[INSTANCE_SECRET_KEY_ENV] = '42'.repeat(32)
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  resetRateLimits()
  db = await createTestDb()
  app = buildApp(db)
  await app.ready()
})

afterEach(async () => {
  await app.close()
  await db.close()
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

interface Actor {
  cookie: string
  csrf: string
  userId: string
  orgId: string
}

async function register(email: string): Promise<Actor> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: PASSWORD, name: 'Alice', acceptLegal: true },
  })
  expect(res.statusCode).toBe(200)
  const cookies = res.cookies as { name: string; value: string }[]
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return {
    cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; '),
    csrf: cookies.find((c) => c.name.includes('csrf'))?.value ?? '',
    userId: body.user.id,
    orgId: body.org.id,
  }
}

async function call(actor: Actor, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) {
  return app.inject({
    method,
    url,
    headers: { cookie: actor.cookie, 'x-csrf-token': actor.csrf },
    ...(payload ? { payload } : {}),
  })
}

interface Minted {
  id: string
  key: string
  expiresAt: string
  maxUses: number
}

async function mint(actor: Actor, extra: object = {}): Promise<Minted> {
  const res = await call(actor, 'POST', '/api/devices/enrollment-keys', {
    name: 'Office PCs',
    password: PASSWORD,
    ...extra,
  })
  expect(res.statusCode, res.body).toBe(200)
  return res.json() as Minted
}

async function claim(payload: object) {
  const res = await app.inject({ method: 'POST', url: '/api/pair/claim', payload })
  return { status: res.statusCode, body: res.json() as { deviceId?: string; tunnelToken?: string; error?: string } }
}

describe('enrollment keys', () => {
  it('needs a fresh password, stores only a hash, and defaults to 24 hours and 5 uses', async () => {
    const owner = await register('alice@example.com')
    const refused = await call(owner, 'POST', '/api/devices/enrollment-keys', { name: 'x', password: 'wrong' })
    expect(refused.statusCode).toBe(401)

    const minted = await mint(owner)
    expect(minted.key).toMatch(/^mhe_[A-Za-z0-9_-]{43}$/)
    expect(minted.maxUses).toBe(5)
    const hours = (Date.parse(minted.expiresAt) - Date.now()) / 3_600_000
    expect(hours).toBeGreaterThan(23.9)
    expect(hours).toBeLessThanOrEqual(24)

    const stored = JSON.stringify(await db.all('SELECT * FROM enrollment_keys'))
    expect(stored).not.toContain(minted.key)
    const audit = JSON.stringify(await db.all('SELECT * FROM audit_events'))
    expect(audit).not.toContain(minted.key)
    const list = await call(owner, 'GET', '/api/devices/enrollment-keys')
    expect(list.body).not.toContain(minted.key)
    expect(list.body).not.toContain('keyHash')
  })

  it('refuses limits beyond 7 days or 50 uses', async () => {
    const owner = await register('alice@example.com')
    for (const bad of [{ expiresInHours: 169 }, { expiresInHours: 0 }, { maxUses: 51 }, { maxUses: 0 }, { maxUses: 1.5 }]) {
      const res = await call(owner, 'POST', '/api/devices/enrollment-keys', { name: 'x', password: PASSWORD, ...bad })
      expect(res.statusCode, JSON.stringify(bad)).toBe(400)
    }
  })

  it('joins direct and tunnel computers up to the limit, owned by the creator and labelled', async () => {
    const owner = await register('alice@example.com')
    const minted = await mint(owner, { maxUses: 2 })

    const direct = await claim({ ...DIRECT, enrollmentKey: minted.key })
    expect(direct.status).toBe(200)
    const tunnel = await claim({ name: 'Laptop', transport: 'tunnel', enrollmentKey: minted.key })
    expect(tunnel.status).toBe(200)
    expect(tunnel.body.tunnelToken).toBeTruthy()

    const third = await claim({ ...DIRECT, enrollmentKey: minted.key })
    expect(third.status).toBe(400)

    const rows = await db.all<{ owner_user_id: string; enrollment_key_id: string }>(
      'SELECT owner_user_id, enrollment_key_id FROM devices WHERE enrollment_key_id IS NOT NULL',
    )
    expect(rows).toHaveLength(2)
    expect(rows.every((r) => r.owner_user_id === owner.userId && r.enrollment_key_id === minted.id)).toBe(true)
    const devices = (await call(owner, 'GET', '/api/devices')).json() as { enrollmentKeyId?: string }[]
    expect(devices.filter((d) => d.enrollmentKeyId === minted.id)).toHaveLength(2)
    const notes = await db.all('SELECT * FROM notifications WHERE user_id = $1', [owner.userId])
    expect(notes).toHaveLength(2)
  })

  it('does not spend a use on a refused address', async () => {
    const owner = await register('alice@example.com')
    const minted = await mint(owner, { maxUses: 1 })
    const blocked = await claim({ ...DIRECT, baseUrl: 'http://169.254.169.254', enrollmentKey: minted.key })
    expect(blocked.status).toBe(400)
    expect((await claim({ ...DIRECT, enrollmentKey: minted.key })).status).toBe(200)
  })

  it('answers unknown, expired and revoked keys identically', async () => {
    const owner = await register('alice@example.com')
    const expired = await mint(owner)
    await db.run('UPDATE enrollment_keys SET expires_at = $1 WHERE id = $2', [new Date(0).toISOString(), expired.id])
    const revoked = await mint(owner)
    expect((await call(owner, 'DELETE', `/api/devices/enrollment-keys/${revoked.id}`)).statusCode).toBe(200)

    const answers = []
    for (const key of ['mhe_unknown', expired.key, revoked.key]) {
      answers.push(await claim({ ...DIRECT, enrollmentKey: key }))
    }
    expect(answers.map((a) => a.status)).toEqual([400, 400, 400])
    expect(new Set(answers.map((a) => a.body.error)).size).toBe(1)
  })

  it('stops working when the creator loses the right to add devices', async () => {
    const owner = await register('alice@example.com')
    const other = await register('bob@example.com')
    await db.run('DELETE FROM memberships WHERE user_id = $1', [other.userId])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [owner.orgId, other.userId, 'member'])
    const minted = await mint(other)
    await saveDeviceRegistrationSettings(db, owner.orgId, ['owner'])
    expect((await claim({ ...DIRECT, enrollmentKey: minted.key })).status).toBe(403)
  })

  it('is invisible and unrevocable to another workspace', async () => {
    const owner = await register('alice@example.com')
    const stranger = await register('bob@example.com')
    const minted = await mint(owner)
    const list = (await call(stranger, 'GET', '/api/devices/enrollment-keys')).json() as { keys: unknown[] }
    expect(list.keys).toHaveLength(0)
    expect((await call(stranger, 'DELETE', `/api/devices/enrollment-keys/${minted.id}`)).statusCode).toBe(404)
  })

  it('is revoked when its creator is removed', async () => {
    const owner = await register('alice@example.com')
    const minted = await mint(owner)
    await withTransaction(db, (tx) => cleanupOrgMemberData(tx, owner.orgId, owner.userId))
    const row = await db.get<{ revoked_at: string | null }>('SELECT revoked_at FROM enrollment_keys WHERE id = $1', [minted.id])
    expect(row?.revoked_at).toBeTruthy()
  })

  it('is revoked by account recovery', async () => {
    const owner = await register('alice@example.com')
    const minted = await mint(owner)
    await withTransaction(db, (tx) =>
      insertRecovery(tx, {
        userId: owner.userId,
        orgId: owner.orgId,
        createdBy: owner.userId,
        plan: { resetPassword: true, clearTotp: false, proof: 'none' } as never,
      }),
    )
    expect((await claim({ ...DIRECT, enrollmentKey: minted.key })).status).toBe(400)
  })

  it('never travels in a backup', async () => {
    const owner = await register('alice@example.com')
    await mint(owner)
    const archive = await exportBackup(db)
    expect(archive.tables.enrollment_keys ?? []).toHaveLength(0)
  })
})
