/**
 * Node pairing tests: minting (RBAC + hashed storage), the wizard's status
 * poll, and the public claim endpoint the node installer calls.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import type { Device } from '@overseeker/shared'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import { PAIRING_CLAIM_PATH, registerDeviceRoutes } from '../src/routes/devices.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'

const TEST_INSTANCE_SECRET_KEY = '42'.repeat(32)
let savedInstanceSecretKey: string | undefined
let savedAllowRegistration: string | undefined

beforeEach(() => {
  savedInstanceSecretKey = process.env[INSTANCE_SECRET_KEY_ENV]
  savedAllowRegistration = process.env[ALLOW_REGISTRATION_ENV]
  process.env[INSTANCE_SECRET_KEY_ENV] = TEST_INSTANCE_SECRET_KEY
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  resetRateLimits()
})

afterEach(() => {
  restoreEnv(INSTANCE_SECRET_KEY_ENV, savedInstanceSecretKey)
  restoreEnv(ALLOW_REGISTRATION_ENV, savedAllowRegistration)
})

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

interface SessionUserBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string; slug: string }
  role: string
}

async function buildApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify()
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  await app.ready()
  return app
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

async function registerUser(
  app: FastifyInstance,
  email: string,
  name: string,
): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password1234', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

interface MintBody {
  pairingId: string
  code: string
  expiresAt: string
}

async function mint(app: FastifyInstance, cookieHeader: string) {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices/pairing-codes',
    headers: { cookie: cookieHeader },
    payload: {},
  })
  return { status: res.statusCode, body: res.json() as MintBody }
}

async function claim(app: FastifyInstance, payload: Record<string, unknown>) {
  const res = await app.inject({ method: 'POST', url: PAIRING_CLAIM_PATH, payload })
  return { status: res.statusCode, body: res.json() as { ok?: boolean; deviceId?: string; error?: string }, raw: res.body }
}

const CLAIM = { name: 'Studio PC', baseUrl: 'http://100.64.0.2:18080', token: 'ot-secret-value' }

describe('node pairing', () => {
  it('mints a code for an owner and stores only its hash', async () => {
    const db = await createTestDb()
    const app = await buildApp(db)
    const owner = await registerUser(app, 'owner@example.com', 'Owner')

    const anon = await app.inject({ method: 'POST', url: '/api/devices/pairing-codes', payload: {} })
    expect(anon.statusCode).toBe(401)

    const { status, body } = await mint(app, owner.cookie)
    expect(status).toBe(200)
    expect(body.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/)
    expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.now())
    expect(Date.parse(body.expiresAt)).toBeLessThan(Date.now() + 11 * 60 * 1000)

    const row = await db.get<{ code_hash: string; org_id: string }>(
      'SELECT code_hash, org_id FROM pairing_codes WHERE id = $1',
      [body.pairingId],
    )
    expect(row?.org_id).toBe(owner.orgId)
    expect(row?.code_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(row?.code_hash).not.toContain(body.code.replace(/-/g, ''))

    const statusRes = await app.inject({
      method: 'GET',
      url: `/api/devices/pairing-codes/${body.pairingId}`,
      headers: { cookie: owner.cookie },
    })
    expect(statusRes.statusCode).toBe(200)
    expect(statusRes.json()).toEqual({ status: 'waiting' })
    await app.close()
  })

  it('hides pairing status from other orgs', async () => {
    const db = await createTestDb()
    const app = await buildApp(db)
    const owner = await registerUser(app, 'owner@example.com', 'Owner')
    const other = await registerUser(app, 'other@example.com', 'Other')
    const { body } = await mint(app, owner.cookie)

    const res = await app.inject({
      method: 'GET',
      url: `/api/devices/pairing-codes/${body.pairingId}`,
      headers: { cookie: other.cookie },
    })
    expect(res.statusCode).toBe(404)
    await app.close()
  })

  it('claims a code into a sealed open-terminal device, exactly once', async () => {
    const db = await createTestDb()
    const app = await buildApp(db)
    const owner = await registerUser(app, 'owner@example.com', 'Owner')
    const { body: minted } = await mint(app, owner.cookie)

    const claimed = await claim(app, { code: minted.code, ...CLAIM })
    expect(claimed.status).toBe(200)
    expect(claimed.body.ok).toBe(true)
    expect(claimed.body.deviceId).toBeTruthy()
    expect(claimed.raw).not.toContain(CLAIM.token)

    const list = await app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { cookie: owner.cookie },
    })
    expect(list.statusCode).toBe(200)
    const devices = list.json() as Device[]
    const device = devices.find((d) => d.id === claimed.body.deviceId)
    expect(device).toMatchObject({
      name: 'Studio PC',
      kind: 'open-terminal',
      config: { baseUrl: 'http://100.64.0.2:18080' },
      hasToken: true,
    })
    expect(list.body).not.toContain(CLAIM.token)

    const statusRes = await app.inject({
      method: 'GET',
      url: `/api/devices/pairing-codes/${minted.pairingId}`,
      headers: { cookie: owner.cookie },
    })
    expect(statusRes.json()).toEqual({
      status: 'claimed',
      deviceId: claimed.body.deviceId,
      deviceName: 'Studio PC',
    })

    const again = await claim(app, { code: minted.code, ...CLAIM })
    expect(again.status).toBe(409)

    const actions = await db.all<{ action: string }>(
      'SELECT action FROM audit_events WHERE org_id = $1 ORDER BY created_at ASC, ctid ASC',
      [owner.orgId],
    )
    expect(actions.map((row) => row.action)).toContain('device.pairing_mint')
    expect(actions.map((row) => row.action)).toContain('device.pairing_claim')
    await app.close()
  })

  it('does not burn the code when the device insert fails', async () => {
    const db = await createTestDb()
    const app = await buildApp(db)
    const owner = await registerUser(app, 'owner@example.com', 'Owner')
    const { body: minted } = await mint(app, owner.cookie)

    // Force the device insert to fail after the claim flip by hiding the
    // table; the claim must roll back with it, leaving the code unclaimed.
    await db.exec('ALTER TABLE devices RENAME TO devices_unavailable')
    const failed = await claim(app, { code: minted.code, ...CLAIM })
    expect(failed.status).toBe(500)
    await db.exec('ALTER TABLE devices_unavailable RENAME TO devices')

    const row = await db.get<{ claimed_at: string | null; device_id: string | null }>(
      'SELECT claimed_at, device_id FROM pairing_codes WHERE id = $1',
      [minted.pairingId],
    )
    expect(row?.claimed_at).toBeNull()
    expect(row?.device_id).toBeNull()

    const statusRes = await app.inject({
      method: 'GET',
      url: `/api/devices/pairing-codes/${minted.pairingId}`,
      headers: { cookie: owner.cookie },
    })
    expect(statusRes.json()).toEqual({ status: 'waiting' })

    // And the retry succeeds: the code was not burned by the failed claim.
    const retry = await claim(app, { code: minted.code, ...CLAIM })
    expect(retry.status).toBe(200)
    expect(retry.body.ok).toBe(true)
    expect(retry.body.deviceId).toBeTruthy()
    await app.close()
  })

  it('accepts the code without dashes and in lowercase', async () => {
    const db = await createTestDb()
    const app = await buildApp(db)
    const owner = await registerUser(app, 'owner@example.com', 'Owner')
    const { body: minted } = await mint(app, owner.cookie)
    const claimed = await claim(app, {
      code: minted.code.replace(/-/g, '').toLowerCase(),
      ...CLAIM,
    })
    expect(claimed.status).toBe(200)
    await app.close()
  })

  it('rejects unknown, expired and malformed claims', async () => {
    const db = await createTestDb()
    const app = await buildApp(db)
    const owner = await registerUser(app, 'owner@example.com', 'Owner')
    const { body: minted } = await mint(app, owner.cookie)

    expect((await claim(app, { code: 'ZZZZ-ZZZZ-ZZZZ', ...CLAIM })).status).toBe(400)
    expect((await claim(app, { code: minted.code, name: 'X', baseUrl: CLAIM.baseUrl })).status).toBe(400)
    expect(
      (await claim(app, { code: minted.code, name: 'X', baseUrl: 'notaurl', token: 't' })).status,
    ).toBe(400)

    await db.run('UPDATE pairing_codes SET expires_at = $1 WHERE id = $2', [
      new Date(Date.now() - 1000).toISOString(),
      minted.pairingId,
    ])
    expect((await claim(app, { code: minted.code, ...CLAIM })).status).toBe(400)
    const statusRes = await app.inject({
      method: 'GET',
      url: `/api/devices/pairing-codes/${minted.pairingId}`,
      headers: { cookie: owner.cookie },
    })
    expect(statusRes.json()).toEqual({ status: 'expired' })
    await app.close()
  })
})
