/**
 * Device tests: org-scoped device registry + two-user isolation over Fastify inject.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import type { Device } from '@overseeker/shared'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerConversationRoutes } from '../src/routes/conversations.js'
import { ALLOW_LOCAL_TERMINAL_ENV } from '../src/device/local.js'
import { ALLOW_MOCK_HARNESS_ENV } from '../src/harness.js'
import { resolveHarnessOptions } from '../src/routes/chat.js'
import type { ConversationRow } from '../src/routes/conversations.js'
import { parseOpenTerminalConfig } from '../src/device/open-terminal.js'
import {
  decryptInstanceSecret,
  INSTANCE_SECRET_KEY_ENV,
  resolveInstanceSecretKey,
} from '../src/settings.js'

const TEST_INSTANCE_SECRET_KEY = '42'.repeat(32)
let savedInstanceSecretKey: string | undefined
let savedAllowRegistration: string | undefined
let savedNodeEnv: string | undefined
let savedAllowLocalTerminal: string | undefined
let savedAllowMockHarness: string | undefined

beforeEach(() => {
  savedInstanceSecretKey = process.env[INSTANCE_SECRET_KEY_ENV]
  savedAllowRegistration = process.env[ALLOW_REGISTRATION_ENV]
  savedNodeEnv = process.env.NODE_ENV
  savedAllowLocalTerminal = process.env[ALLOW_LOCAL_TERMINAL_ENV]
  savedAllowMockHarness = process.env[ALLOW_MOCK_HARNESS_ENV]
  process.env[INSTANCE_SECRET_KEY_ENV] = TEST_INSTANCE_SECRET_KEY
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  delete process.env[ALLOW_LOCAL_TERMINAL_ENV]
  delete process.env[ALLOW_MOCK_HARNESS_ENV]
})

afterEach(() => {
  restoreEnv(INSTANCE_SECRET_KEY_ENV, savedInstanceSecretKey)
  restoreEnv(ALLOW_REGISTRATION_ENV, savedAllowRegistration)
  restoreEnv('NODE_ENV', savedNodeEnv)
  restoreEnv(ALLOW_LOCAL_TERMINAL_ENV, savedAllowLocalTerminal)
  restoreEnv(ALLOW_MOCK_HARNESS_ENV, savedAllowMockHarness)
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
  registerConversationRoutes(app, db)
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

async function listDevices(app: FastifyInstance, cookieHeader: string): Promise<Device[]> {
  const res = await app.inject({ method: 'GET', url: '/api/devices', headers: { cookie: cookieHeader } })
  expect(res.statusCode).toBe(200)
  return res.json() as Device[]
}

async function addDevice(
  app: FastifyInstance,
  cookieHeader: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: Device; raw: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/devices', headers: { cookie: cookieHeader }, payload })
  return { status: res.statusCode, body: res.json() as Device, raw: res.body }
}

interface DeviceMutationResult<T> {
  status: number
  body: T
  /** Raw response text, for "no secret ever leaks" assertions. */
  raw: string
}

async function patchDevice(
  app: FastifyInstance,
  cookieHeader: string,
  id: string,
  payload: Record<string, unknown>,
): Promise<DeviceMutationResult<Device & { error?: string }>> {
  const res = await app.inject({
    method: 'PATCH',
    url: `/api/devices/${id}`,
    headers: { cookie: cookieHeader },
    payload,
  })
  return { status: res.statusCode, body: res.json() as Device & { error?: string }, raw: res.body }
}

async function deleteDevice(
  app: FastifyInstance,
  cookieHeader: string,
  id: string,
): Promise<DeviceMutationResult<{ ok?: boolean; error?: string }>> {
  const res = await app.inject({
    method: 'DELETE',
    url: `/api/devices/${id}`,
    headers: { cookie: cookieHeader },
  })
  return {
    status: res.statusCode,
    body: res.json() as { ok?: boolean; error?: string },
    raw: res.body,
  }
}

/** Replace a user's memberships with one membership of `orgId` as `role`. */
async function joinOrg(db: Db, user: TestUser, orgId: string, role: string): Promise<void> {
  await db.run('DELETE FROM memberships WHERE user_id = $1', [user.id])
  await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
    orgId,
    user.id,
    role,
  ])
}

/** Stored server-side connection settings (never exposed by the API). */
async function storedConfig(db: Db, deviceId: string): Promise<Record<string, unknown> | null> {
  const raw = await storedConfigJson(db, deviceId)
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : null
}

async function storedConfigJson(db: Db, deviceId: string): Promise<string | null> {
  const row = await db.get<{ config_json: string | null }>(
    'SELECT config_json FROM devices WHERE id = $1',
    [deviceId],
  )
  return row?.config_json ?? null
}

function decryptStoredToken(config: Record<string, unknown> | null): string {
  expect(config).not.toBeNull()
  expect(config).not.toHaveProperty('token')
  expect(config?.tokenCiphertext).toMatch(/^v1\./)
  const key = resolveInstanceSecretKey()
  expect(key).not.toBeNull()
  return decryptInstanceSecret(String(config?.tokenCiphertext), key as Buffer)
}

interface DeviceAuditRow {
  action: string
  target_type: string | null
  target_id: string | null
  metadata_json: string | null
}

async function deviceAuditRows(db: Db, orgId: string): Promise<DeviceAuditRow[]> {
  return db.all<DeviceAuditRow>(
    `SELECT action, target_type, target_id, metadata_json
       FROM audit_events
      WHERE org_id = $1 AND action LIKE 'device.%'
      ORDER BY created_at ASC, ctid ASC`,
    [orgId],
  )
}

function parseAuditMetadata(row: DeviceAuditRow): Record<string, unknown> {
  return JSON.parse(row.metadata_json ?? '{}') as Record<string, unknown>
}

describe('device routes auth', () => {
  let app: FastifyInstance
  let db: Db

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db)
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('requires a session for GET and POST /api/devices', async () => {
    const list = await app.inject({ method: 'GET', url: '/api/devices' })
    expect(list.statusCode).toBe(401)

    const create = await app.inject({ method: 'POST', url: '/api/devices', payload: { name: 'laptop' } })
    expect(create.statusCode).toBe(401)

    const forged = await app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { cookie: 'wb_session=forged' },
    })
    expect(forged.statusCode).toBe(401)
  })

  it('validates device input', async () => {
    const { cookie: cookieHeader } = await registerUser(app, 'val@example.com', 'Val')

    const noName = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: cookieHeader },
      payload: { kind: 'local' },
    })
    expect(noName.statusCode).toBe(400)

    const badKind = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: cookieHeader },
      payload: { name: 'laptop', kind: 'toaster' },
    })
    expect(badKind.statusCode).toBe(400)

    const emptyBody = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: cookieHeader },
      payload: {},
    })
    expect(emptyBody.statusCode).toBe(400)
  })
})

describe('device registry', () => {
  let app: FastifyInstance
  let db: Db
  let alice: TestUser

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('creates a local device with terminal capability after the exact opt-in', async () => {
    process.env[ALLOW_LOCAL_TERMINAL_ENV] = '1'
    const { status, body } = await addDevice(app, alice.cookie, { name: 'MacBook', kind: 'local' })

    expect(status).toBe(200)
    expect(body.id).toBeTruthy()
    expect(body.name).toBe('MacBook')
    expect(body.kind).toBe('local')
    expect(body.status).toBe('online')
    expect(body.orgId).toBe(alice.orgId)
    expect(body.capabilities).toEqual({
      terminal: true,
      files: true,
      browser: false,
      desktop: false,
      harnesses: ['mock', 'opencode'],
    })
    expect(Date.parse(body.createdAt)).not.toBeNaN()
  })

  it('fails closed for local devices and local terminals in production unless opted in as an instance admin (NEW-1)', async () => {
    process.env.NODE_ENV = 'production'
    // Default production denies creating kind:'local' even for the instance admin
    const blockedCreate = await addDevice(app, alice.cookie, { name: 'hub', kind: 'local' })
    expect(blockedCreate.status).toBe(403)

    // Pre-existing legacy local rows still report terminal: false when disabled
    await db.run(
      `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
       VALUES ('legacy-local', $1, $2, 'legacy hub', 'local', 'online', $3, NULL, $4)`,
      [
        alice.orgId,
        alice.id,
        JSON.stringify({
          terminal: true,
          files: true,
          browser: false,
          desktop: false,
          harnesses: ['mock', 'opencode'],
        }),
        new Date().toISOString(),
      ],
    )

    for (const value of [undefined, 'true', '01', ' 1']) {
      if (value === undefined) delete process.env[ALLOW_LOCAL_TERMINAL_ENV]
      else process.env[ALLOW_LOCAL_TERMINAL_ENV] = value
      const devices = await listDevices(app, alice.cookie)
      expect(devices).toHaveLength(1)
      expect(devices.every((device) => device.capabilities.terminal === false)).toBe(true)
      expect(devices.every((device) => device.capabilities.files === true)).toBe(true)
      expect(devices.every((device) => device.capabilities.harnesses.join(',') === 'opencode')).toBe(
        true,
      )
    }

    // Hub-local opencode execution is also blocked when OVERSEEKER_ALLOW_LOCAL_TERMINAL is not '1'
    const fakeConv: ConversationRow = {
      id: 'conv-local-1',
      org_id: alice.orgId,
      user_id: alice.id,
      device_id: 'legacy-local',
      harness: 'opencode',
      model: null,
      cwd: null,
      plan_mode: 0,
      computer_use: 0,
      project_id: null,
      title: 'Local Run',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      archived_at: null,
    }
    delete process.env[ALLOW_LOCAL_TERMINAL_ENV]
    await expect(resolveHarnessOptions(db, alice.orgId, fakeConv)).rejects.toMatchObject({
      statusCode: 403,
    })

    // With OVERSEEKER_ALLOW_LOCAL_TERMINAL=1: instance admin (Alice) succeeds,
    // while non-instance-admin (Bob) is STILL blocked with 403.
    process.env[ALLOW_LOCAL_TERMINAL_ENV] = '1'
    const enabled = await addDevice(app, alice.cookie, { name: 'trusted hub', kind: 'local' })
    expect(enabled.status).toBe(200)
    expect(enabled.body.capabilities.terminal).toBe(true)
    const devices = await listDevices(app, alice.cookie)
    expect(devices).toHaveLength(2)
    expect(devices.every((device) => device.capabilities.terminal === true)).toBe(true)

    const bob = await registerUser(app, 'bob-local-gate@example.com', 'Bob')
    const bobBlocked = await addDevice(app, bob.cookie, { name: 'bob local', kind: 'local' })
    expect(bobBlocked.status).toBe(403)

    // And hub-local opencode execution succeeds for instance admin Alice with opt-in
    const resolved = await resolveHarnessOptions(db, alice.orgId, fakeConv)
    expect(resolved.remote).toBeUndefined()
  })

  it('rejects mock conversation creation in production even with the development opt-in', async () => {
    const device = await addDevice(app, alice.cookie, { name: 'hub', kind: 'local' })
    expect(device.status).toBe(200)
    process.env.NODE_ENV = 'production'
    // Alice is the instance admin; with the operator flag on the hub-host
    // gate (#49) lets her local device through, so the mock check is the
    // only thing left to refuse these.
    process.env[ALLOW_LOCAL_TERMINAL_ENV] = '1'

    for (const value of [undefined, '1']) {
      if (value === undefined) delete process.env[ALLOW_MOCK_HARNESS_ENV]
      else process.env[ALLOW_MOCK_HARNESS_ENV] = value
      const response = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: alice.cookie },
        payload: { deviceId: device.body.id, harness: 'mock' },
      })
      expect(response.statusCode).toBe(400)
      expect(response.body).toContain('mock harness is unavailable')
    }

    const opencode = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: device.body.id, harness: 'opencode' },
    })
    expect(opencode.statusCode).toBe(200)
    expect(await db.query('SELECT harness FROM conversations')).toEqual([{ harness: 'opencode' }])
  })

  it('defaults kind to local and trims the name', async () => {
    const { status, body } = await addDevice(app, alice.cookie, { name: '  Studio  ' })
    expect(status).toBe(200)
    expect(body.kind).toBe('local')
    expect(body.name).toBe('Studio')
  })

  it('lists only the org’s devices', async () => {
    const laptop = await addDevice(app, alice.cookie, { name: 'laptop', kind: 'local' })
    const desktop = await addDevice(app, alice.cookie, { name: 'desktop', kind: 'local' })

    const devices = await listDevices(app, alice.cookie)
    expect(devices.map((d) => d.id).sort()).toEqual([laptop.body.id, desktop.body.id].sort())
    expect(devices.every((d) => d.orgId === alice.orgId)).toBe(true)
  })

  it('proves two users cannot see each other’s devices', async () => {
    const bob = await registerUser(app, 'bob@example.com', 'Bob')
    expect(bob.orgId).not.toBe(alice.orgId)

    const aliceDevice = await addDevice(app, alice.cookie, { name: 'alice-mac', kind: 'local' })
    expect(aliceDevice.status).toBe(200)

    // Bob's view starts empty and never contains Alice's device.
    expect(await listDevices(app, bob.cookie)).toEqual([])

    const bobDevice = await addDevice(app, bob.cookie, { name: 'bob-pc', kind: 'local' })
    expect(bobDevice.body.orgId).toBe(bob.orgId)
    expect(bobDevice.body.orgId).not.toBe(alice.orgId)

    const bobDevices = await listDevices(app, bob.cookie)
    expect(bobDevices.map((d) => d.id)).toEqual([bobDevice.body.id])
    expect(bobDevices.some((d) => d.id === aliceDevice.body.id)).toBe(false)

    // Alice's view still only has her device.
    const aliceDevices = await listDevices(app, alice.cookie)
    expect(aliceDevices.map((d) => d.id)).toEqual([aliceDevice.body.id])
    expect(aliceDevices.some((d) => d.id === bobDevice.body.id)).toBe(false)
  })

  it('rejects a device row in the db for a different org at the query level', async () => {
    // Belt and braces: an org filter is applied even if another org's row exists.
    const bob = await registerUser(app, 'bob2@example.com', 'Bob Two')
    const bobDevice = await addDevice(app, bob.cookie, { name: 'bob2-pc', kind: 'local' })
    expect(bobDevice.status).toBe(200)

    const orgFiltered = await db.query<{ id: string }>('SELECT id FROM devices WHERE org_id = $1', [
      alice.orgId,
    ])
    expect(orgFiltered).toEqual([])
    expect((await listDevices(app, alice.cookie)).length).toBe(0)
  })

  it('returns 503 before create writes when a token has no valid instance key', async () => {
    for (const key of [undefined, 'not-a-32-byte-key']) {
      if (key === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
      else process.env[INSTANCE_SECRET_KEY_ENV] = key
      const secret = key === undefined ? 'missing-key-token' : 'invalid-key-token'
      const created = await addDevice(app, alice.cookie, {
        name: 'sealed remote',
        kind: 'open-terminal',
        baseUrl: 'https://remote.example.com',
        token: secret,
      })
      expect(created.status).toBe(503)
      expect(created.raw).toContain(INSTANCE_SECRET_KEY_ENV)
      expect(created.raw).not.toContain(secret)
    }

    expect(await db.query('SELECT id FROM devices')).toEqual([])
    expect(await deviceAuditRows(db, alice.orgId)).toEqual([])
  })
})

describe('device updates and deletion', () => {
  let app: FastifyInstance
  let db: Db
  let alice: TestUser

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('scopes registry mutations to the device owner, and hides foreign devices', async () => {
    // Anonymous requests are a 401 for both mutations.
    expect(
      (await app.inject({ method: 'PATCH', url: '/api/devices/whatever', payload: { name: 'x' } }))
        .statusCode,
    ).toBe(401)
    expect(
      (await app.inject({ method: 'DELETE', url: '/api/devices/whatever' })).statusCode,
    ).toBe(401)

    const device = await addDevice(app, alice.cookie, { name: 'laptop', kind: 'local' })
    expect(device.status).toBe(200)
    expect(device.body.ownerUserId).toBe(alice.id)

    // Another org's owner sees a 404, never the device.
    const bob = await registerUser(app, 'bob@example.com', 'Bob')
    expect((await patchDevice(app, bob.cookie, device.body.id, { name: 'stolen' })).status).toBe(404)
    expect((await deleteDevice(app, bob.cookie, device.body.id)).status).toBe(404)

    // Unknown ids are the same 404.
    expect((await patchDevice(app, alice.cookie, 'no-such-device', { name: 'x' })).status).toBe(404)
    expect((await deleteDevice(app, alice.cookie, 'no-such-device')).status).toBe(404)

    // Any member may register their OWN device (per-user isolation made
    // registration safe: the device belongs to its creator alone).
    const carol = await registerUser(app, 'carol@example.com', 'Carol')
    await joinOrg(db, carol, alice.orgId, 'member')
    const memberCreate = await addDevice(app, carol.cookie, {
      name: 'member-controlled-target',
      kind: 'open-terminal',
      baseUrl: 'http://127.0.0.1:18080',
      token: 'member-secret',
    })
    expect(memberCreate.status).toBe(200)
    expect(memberCreate.body.ownerUserId).toBe(carol.id)
    expect(memberCreate.raw).not.toContain('member-secret')

    // But a plain member cannot edit or delete ALICE's device: not a 403
    // that confirms it exists — the same 404 as an unknown id.
    expect((await patchDevice(app, carol.cookie, device.body.id, { name: 'x' })).status).toBe(404)
    expect((await deleteDevice(app, carol.cookie, device.body.id)).status).toBe(404)
    expect((await patchDevice(app, carol.cookie, 'no-such-device', { name: 'x' })).status).toBe(404)
    expect((await deleteDevice(app, carol.cookie, 'no-such-device')).status).toBe(404)

    // Alice's list shows her own device in full; as org owner she also
    // sees carol's device, but only in the limited summary shape (no
    // connection settings). Carol's list contains only her own device.
    const aliceList = await listDevices(app, alice.cookie)
    expect(aliceList.find((d) => d.id === device.body.id)?.name).toBe('laptop')
    const carolsInAliceList = aliceList.find((d) => d.id === memberCreate.body.id)
    expect(carolsInAliceList?.name).toBe('member-controlled-target')
    expect(carolsInAliceList).not.toHaveProperty('config')
    expect(carolsInAliceList).not.toHaveProperty('hasToken')
    expect((await listDevices(app, carol.cookie)).map((d) => d.name)).toEqual([
      'member-controlled-target',
    ])
    // Both creates were audited, one per device.
    const creates = (await deviceAuditRows(db, alice.orgId)).filter(
      (row) => row.action === 'device.create',
    )
    expect(creates.map((row) => row.target_id).sort()).toEqual(
      [device.body.id, memberCreate.body.id].sort(),
    )

    // An admin cannot edit or delete alice's device either (404). The
    // one power an admin holds over it is disconnect — and only the
    // device's owner can reconnect it.
    const dave = await registerUser(app, 'dave@example.com', 'Dave')
    await joinOrg(db, dave, alice.orgId, 'admin')
    expect((await patchDevice(app, dave.cookie, device.body.id, { name: 'x' })).status).toBe(404)
    expect((await deleteDevice(app, dave.cookie, device.body.id)).status).toBe(404)
    const disconnected = await app.inject({
      method: 'POST',
      url: `/api/devices/${device.body.id}/disconnect`,
      headers: { cookie: dave.cookie },
    })
    expect(disconnected.statusCode).toBe(200)
    expect((disconnected.json() as { disconnectedAt?: string }).disconnectedAt).toBeTruthy()
    const adminReconnect = await app.inject({
      method: 'POST',
      url: `/api/devices/${device.body.id}/reconnect`,
      headers: { cookie: dave.cookie },
    })
    expect(adminReconnect.statusCode).toBe(404)
    const ownerReconnect = await app.inject({
      method: 'POST',
      url: `/api/devices/${device.body.id}/reconnect`,
      headers: { cookie: alice.cookie },
    })
    expect(ownerReconnect.statusCode).toBe(200)
    expect(
      (ownerReconnect.json() as { disconnectedAt?: string }).disconnectedAt,
    ).toBeUndefined()
    expect((await addDevice(app, dave.cookie, { name: 'admin-created' })).status).toBe(200)
  })

  it('renames a local device and rejects connection/kind changes', async () => {
    process.env[ALLOW_LOCAL_TERMINAL_ENV] = '1'
    const created = await addDevice(app, alice.cookie, { name: '  MacBook  ', kind: 'local' })
    expect(created.status).toBe(200)
    expect(created.body.name).toBe('MacBook')

    const renamed = await patchDevice(app, alice.cookie, created.body.id, { name: '  Studio  ' })
    expect(renamed.status).toBe(200)
    expect(renamed.body.name).toBe('Studio')
    expect(renamed.body.kind).toBe('local')
    expect(renamed.body.capabilities).toEqual({
      terminal: true,
      files: true,
      browser: false,
      desktop: false,
      harnesses: ['mock', 'opencode'],
    })
    expect(renamed.body).not.toHaveProperty('token')
    expect(renamed.raw).not.toContain('"token"')

    // A local device only has a name; everything else is a 400.
    for (const payload of [
      { baseUrl: 'http://127.0.0.1:18080' },
      { token: 'secret' },
      { kind: 'open-terminal' },
      {},
      { name: '' },
      { name: 'x'.repeat(121) },
    ]) {
      expect((await patchDevice(app, alice.cookie, created.body.id, payload)).status).toBe(400)
    }

    // Nothing leaked through a rejected request.
    const devices = await listDevices(app, alice.cookie)
    expect(devices.map((d) => d.name)).toEqual(['Studio'])
    expect(devices[0]?.kind).toBe('local')

    // One name change is audited as device.update with no secret in metadata.
    const updates = (await deviceAuditRows(db, alice.orgId)).filter(
      (row) => row.action === 'device.update',
    )
    expect(updates).toHaveLength(1)
    expect(updates[0]?.target_type).toBe('device')
    expect(updates[0]?.target_id).toBe(created.body.id)
    expect(parseAuditMetadata(updates[0] as DeviceAuditRow)).toEqual({
      name: 'Studio',
      kind: 'local',
      changed: ['name'],
    })
  })

  it('edits an open-terminal device, keeping or replacing the stored token', async () => {
    const created = await addDevice(app, alice.cookie, {
      name: 'Studio remote',
      kind: 'open-terminal',
      baseUrl: 'http://127.0.0.1:18080/',
      token: 'secret-old',
    })
    expect(created.status).toBe(200)
    expect(created.body.kind).toBe('open-terminal')
    expect(created.body.config).toEqual({ baseUrl: 'http://127.0.0.1:18080' })
    expect(created.body.hasToken).toBe(true)
    expect(created.body.capabilities).toEqual({
      terminal: true,
      files: true,
      browser: true,
      desktop: true,
      harnesses: [],
    })
    expect(created.raw).not.toContain('secret-old')
    const initiallyStored = await storedConfig(db, created.body.id)
    const initialRaw = await storedConfigJson(db, created.body.id)
    expect(initialRaw).not.toContain('secret-old')
    expect(decryptStoredToken(initiallyStored)).toBe('secret-old')
    // The raw JSON necessarily contains the ciphertext; the API must not.
    expect(created.raw).not.toContain(String(initiallyStored?.tokenCiphertext))

    // Renaming alone keeps the token and the full capabilities.
    const renamed = await patchDevice(app, alice.cookie, created.body.id, { name: 'Studio 2' })
    expect(renamed.status).toBe(200)
    expect(renamed.body.name).toBe('Studio 2')
    expect(renamed.body.hasToken).toBe(true)
    expect(renamed.body.config).toEqual({ baseUrl: 'http://127.0.0.1:18080' })
    expect(renamed.body.capabilities.browser).toBe(true)
    expect(renamed.body).not.toHaveProperty('token')
    expect(renamed.raw).not.toContain('secret-old')
    expect(renamed.raw).not.toContain(String(initiallyStored?.tokenCiphertext))
    expect(await storedConfigJson(db, created.body.id)).toBe(initialRaw)

    // A new baseUrl without a token keeps the token too.
    const moved = await patchDevice(app, alice.cookie, created.body.id, {
      baseUrl: 'https://remote.example:9443/',
    })
    expect(moved.status).toBe(200)
    expect(moved.body.config).toEqual({ baseUrl: 'https://remote.example:9443' })
    expect(moved.body.hasToken).toBe(true)
    const movedConfig = await storedConfig(db, created.body.id)
    expect(movedConfig?.baseUrl).toBe('https://remote.example:9443')
    expect(decryptStoredToken(movedConfig)).toBe('secret-old')
    expect(await storedConfigJson(db, created.body.id)).not.toContain('secret-old')
    expect(moved.raw).not.toContain(String(movedConfig?.tokenCiphertext))

    // A supplied token is trimmed and replaces the stored one.
    const retokened = await patchDevice(app, alice.cookie, created.body.id, {
      token: '  secret-new  ',
    })
    expect(retokened.status).toBe(200)
    expect(retokened.body.hasToken).toBe(true)
    expect(retokened.body.capabilities.browser).toBe(true)
    expect(retokened.raw).not.toContain('secret-new')
    const retokenedConfig = await storedConfig(db, created.body.id)
    expect(retokenedConfig?.baseUrl).toBe('https://remote.example:9443')
    expect(decryptStoredToken(retokenedConfig)).toBe('secret-new')
    expect(await storedConfigJson(db, created.body.id)).not.toContain('secret-new')
    expect(retokened.raw).not.toContain(String(retokenedConfig?.tokenCiphertext))

    const updates = (await deviceAuditRows(db, alice.orgId)).filter(
      (row) => row.action === 'device.update',
    )
    expect(updates.map((row) => parseAuditMetadata(row).changed)).toEqual([
      ['name'],
      ['baseUrl'],
      ['token'],
    ])
    expect(updates.every((row) => row.target_id === created.body.id)).toBe(true)
    const lastMetadata = parseAuditMetadata(updates[2] as DeviceAuditRow)
    expect(lastMetadata).toEqual({ name: 'Studio 2', kind: 'open-terminal', changed: ['token'] })
    for (const row of await deviceAuditRows(db, alice.orgId)) {
      expect(row.metadata_json).not.toContain('secret-old')
      expect(row.metadata_json).not.toContain('secret-new')
      expect(row.metadata_json).not.toContain(String(initiallyStored?.tokenCiphertext))
      expect(row.metadata_json).not.toContain(String(movedConfig?.tokenCiphertext))
      expect(row.metadata_json).not.toContain(String(retokenedConfig?.tokenCiphertext))
    }
  })

  it('recomputes open-terminal capabilities and rejects unusable values', async () => {
    // An unconfigured remote device starts as non-local.
    const unconfigured = await addDevice(app, alice.cookie, {
      name: 'Remote box',
      kind: 'open-terminal',
    })
    expect(unconfigured.status).toBe(200)
    expect(unconfigured.body.hasToken).toBe(false)
    expect(unconfigured.body.capabilities).toEqual({
      terminal: false,
      files: false,
      browser: false,
      desktop: false,
      harnesses: [],
    })

    // baseUrl without a token: reachable but not usable yet.
    const configured = await patchDevice(app, alice.cookie, unconfigured.body.id, {
      baseUrl: 'http://10.0.0.5:8080/',
    })
    expect(configured.status).toBe(200)
    expect(configured.body.config).toEqual({ baseUrl: 'http://10.0.0.5:8080' })
    expect(configured.body.hasToken).toBe(false)
    expect(configured.body.capabilities).toEqual({
      terminal: false,
      files: false,
      browser: false,
      desktop: false,
      harnesses: [],
    })

    // A later rename keeps the stored baseUrl and the non-local capabilities.
    const renamed = await patchDevice(app, alice.cookie, unconfigured.body.id, {
      name: 'Remote box 2',
    })
    expect(renamed.status).toBe(200)
    expect(renamed.body.config).toEqual({ baseUrl: 'http://10.0.0.5:8080' })
    expect(renamed.body.capabilities.browser).toBe(false)

    // Blank or unusable baseUrls and blank tokens are rejected.
    for (const payload of [
      { baseUrl: '' },
      { baseUrl: '   ' },
      { baseUrl: 'not a url' },
      { baseUrl: 'ftp://host:21' },
      { baseUrl: 'https://user:password@example.com' },
      { baseUrl: 'https://example.com/?token=query-secret' },
      { baseUrl: 'https://example.com/#fragment-secret' },
      { baseUrl: 'https://example.com/not-an-origin' },
      { token: '' },
      { token: '   ' },
      { kind: 'local' },
      {},
    ]) {
      expect((await patchDevice(app, alice.cookie, unconfigured.body.id, payload)).status).toBe(400)
    }

    // A token cannot be stored without a baseUrl to send it to.
    const fresh = await addDevice(app, alice.cookie, { name: 'Fresh remote', kind: 'open-terminal' })
    expect((await patchDevice(app, alice.cookie, fresh.body.id, { token: 'key' })).status).toBe(400)
    expect(await storedConfig(db, fresh.body.id)).toBeNull()

    // Rejected requests changed nothing.
    expect(await storedConfig(db, unconfigured.body.id)).toEqual({
      baseUrl: 'http://10.0.0.5:8080',
    })
    const listed = (await listDevices(app, alice.cookie)).find(
      (device) => device.id === unconfigured.body.id,
    )
    expect(listed?.name).toBe('Remote box 2')
  })

  it('fails closed without writes when an encrypted token key is missing, invalid, or wrong', async () => {
    const created = await addDevice(app, alice.cookie, {
      name: 'sealed remote',
      kind: 'open-terminal',
      baseUrl: 'https://remote.example.com',
      token: 'original-device-secret',
    })
    expect(created.status).toBe(200)
    const originalRaw = await storedConfigJson(db, created.body.id)
    const ciphertext = String((await storedConfig(db, created.body.id))?.tokenCiphertext)

    for (const key of [undefined, 'invalid', '24'.repeat(32)]) {
      if (key === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
      else process.env[INSTANCE_SECRET_KEY_ENV] = key

      const moved = await patchDevice(app, alice.cookie, created.body.id, {
        baseUrl: 'https://other.example.com',
      })
      expect(moved.status).toBe(503)
      expect(moved.raw).not.toContain('original-device-secret')
      expect(moved.raw).not.toContain(ciphertext)

      if (key !== '24'.repeat(32)) {
        const replaced = await patchDevice(app, alice.cookie, created.body.id, {
          token: 'replacement-device-secret',
        })
        expect(replaced.status).toBe(503)
        expect(replaced.raw).not.toContain('replacement-device-secret')
        expect(replaced.raw).not.toContain(ciphertext)
      }

      expect(await storedConfigJson(db, created.body.id)).toBe(originalRaw)
      const listed = await app.inject({
        method: 'GET',
        url: '/api/devices',
        headers: { cookie: alice.cookie },
      })
      expect(listed.statusCode).toBe(200)
      expect(listed.body).not.toContain('original-device-secret')
      expect(listed.body).not.toContain(ciphertext)
      expect(listed.json()[0]).toMatchObject({
        config: { baseUrl: 'https://remote.example.com' },
        hasToken: true,
      })
      expect(parseOpenTerminalConfig(originalRaw)).toBeNull()
    }

    expect((await deviceAuditRows(db, alice.orgId)).map((row) => row.action)).toEqual([
      'device.create',
    ])
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_INSTANCE_SECRET_KEY
    expect(parseOpenTerminalConfig(originalRaw)?.token).toBe('original-device-secret')
  })

  it('reads legacy plaintext config and migrates it on token or baseUrl updates', async () => {
    async function insertLegacy(id: string, token: string): Promise<string> {
      const raw = JSON.stringify({ baseUrl: 'https://legacy.example.com', token })
      await db.run(
        `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
         VALUES ($1, $2, $3, $4, 'open-terminal', 'unknown', $5, $6, $7)`,
        [
          id,
          alice.orgId,
          alice.id,
          id,
          JSON.stringify({
            terminal: true,
            files: true,
            browser: true,
            desktop: true,
            harnesses: [],
          }),
          raw,
          new Date().toISOString(),
        ],
      )
      return raw
    }

    const firstRaw = await insertLegacy('legacy-base-url', 'legacy-base-secret')
    const secondRaw = await insertLegacy('legacy-token', 'legacy-token-secret')

    // Legacy reads and name-only edits do not require the new encryption key.
    delete process.env[INSTANCE_SECRET_KEY_ENV]
    expect(parseOpenTerminalConfig(firstRaw)).toEqual({
      baseUrl: 'https://legacy.example.com',
      token: 'legacy-base-secret',
    })
    const legacyDevices = await listDevices(app, alice.cookie)
    expect(legacyDevices.find((device) => device.id === 'legacy-base-url')).toMatchObject({
      config: { baseUrl: 'https://legacy.example.com' },
      hasToken: true,
    })
    const renamed = await patchDevice(app, alice.cookie, 'legacy-base-url', { name: 'legacy rename' })
    expect(renamed.status).toBe(200)
    expect(renamed.raw).not.toContain('legacy-base-secret')
    expect(await storedConfigJson(db, 'legacy-base-url')).toBe(firstRaw)

    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_INSTANCE_SECRET_KEY
    const moved = await patchDevice(app, alice.cookie, 'legacy-base-url', {
      baseUrl: 'https://migrated.example.com/',
    })
    expect(moved.status).toBe(200)
    const movedConfig = await storedConfig(db, 'legacy-base-url')
    expect(movedConfig?.baseUrl).toBe('https://migrated.example.com')
    expect(decryptStoredToken(movedConfig)).toBe('legacy-base-secret')
    expect(await storedConfigJson(db, 'legacy-base-url')).not.toContain('legacy-base-secret')
    expect(moved.raw).not.toContain(String(movedConfig?.tokenCiphertext))
    expect(await storedConfigJson(db, 'legacy-token')).toBe(secondRaw)

    const retokened = await patchDevice(app, alice.cookie, 'legacy-token', {
      token: 'new-legacy-secret',
    })
    expect(retokened.status).toBe(200)
    const retokenedConfig = await storedConfig(db, 'legacy-token')
    expect(decryptStoredToken(retokenedConfig)).toBe('new-legacy-secret')
    expect(await storedConfigJson(db, 'legacy-token')).not.toContain('legacy-token-secret')
    expect(await storedConfigJson(db, 'legacy-token')).not.toContain('new-legacy-secret')

    for (const row of await deviceAuditRows(db, alice.orgId)) {
      expect(row.metadata_json).not.toContain('legacy-base-secret')
      expect(row.metadata_json).not.toContain('legacy-token-secret')
      expect(row.metadata_json).not.toContain('new-legacy-secret')
      expect(row.metadata_json).not.toContain(String(movedConfig?.tokenCiphertext))
      expect(row.metadata_json).not.toContain(String(retokenedConfig?.tokenCiphertext))
    }
  })

  it('deletes a device and audits it without secrets', async () => {
    const created = await addDevice(app, alice.cookie, {
      name: 'secret-box',
      kind: 'open-terminal',
      baseUrl: 'http://127.0.0.1:19090',
      token: 'tok-abc',
    })
    expect(created.status).toBe(200)
    const sealed = await storedConfig(db, created.body.id)
    expect(decryptStoredToken(sealed)).toBe('tok-abc')

    const deleted = await deleteDevice(app, alice.cookie, created.body.id)
    expect(deleted.status).toBe(200)
    expect(deleted.body).toEqual({ ok: true })
    expect(deleted.raw).not.toContain('tok-abc')
    expect(deleted.raw).not.toContain(String(sealed?.tokenCiphertext))

    expect(await listDevices(app, alice.cookie)).toEqual([])
    expect(
      await db.get('SELECT id FROM devices WHERE id = $1', [created.body.id]),
    ).toBeUndefined()

    // Deleting it again is an unknown id.
    expect((await deleteDevice(app, alice.cookie, created.body.id)).status).toBe(404)

    const deletes = (await deviceAuditRows(db, alice.orgId)).filter(
      (row) => row.action === 'device.delete',
    )
    expect(deletes).toHaveLength(1)
    expect(deletes[0]?.target_type).toBe('device')
    expect(deletes[0]?.target_id).toBe(created.body.id)
    expect(parseAuditMetadata(deletes[0] as DeviceAuditRow)).toEqual({
      name: 'secret-box',
      kind: 'open-terminal',
    })
    expect(deletes[0]?.metadata_json).not.toContain('tok-abc')
    expect(deletes[0]?.metadata_json).not.toContain(String(sealed?.tokenCiphertext))

    // A local device deletes just as cleanly.
    const local = await addDevice(app, alice.cookie, { name: 'spare-laptop', kind: 'local' })
    expect((await deleteDevice(app, alice.cookie, local.body.id)).status).toBe(200)
    expect((await listDevices(app, alice.cookie))).toEqual([])
  })

  it('connects installer-configured hub Open Terminal for instance admins only without leaking token', async () => {
    const prevUrl = process.env.OVERSEEKER_HUB_OPEN_TERMINAL_URL
    const prevTok = process.env.OVERSEEKER_HUB_OPEN_TERMINAL_TOKEN
    const prevName = process.env.OVERSEEKER_HUB_OPEN_TERMINAL_NAME
    const prevReg = process.env.ALLOW_REGISTRATION
    try {
      process.env.ALLOW_REGISTRATION = 'true'
      process.env.OVERSEEKER_HUB_OPEN_TERMINAL_URL = 'http://127.0.0.1:18080'
      process.env.OVERSEEKER_HUB_OPEN_TERMINAL_TOKEN = 'hub-secret-ot-token-xyz'
      process.env.OVERSEEKER_HUB_OPEN_TERMINAL_NAME = 'Hub Box'

      // Instance admin sees configured=true, connected=false, never the token
      const statusBefore = await app.inject({
        method: 'GET',
        url: '/api/devices/hub-terminal',
        headers: { cookie: alice.cookie },
      })
      expect(statusBefore.statusCode).toBe(200)
      expect(statusBefore.body).not.toContain('hub-secret-ot-token-xyz')
      expect(statusBefore.json()).toEqual({
        configured: true,
        connected: false,
        name: 'Hub Box',
        baseUrl: 'http://127.0.0.1:18080',
      })

      // Non-instance-admin sees configured=false and gets 403 on connect
      const bob = await registerUser(app, 'bob-hub-ot@example.com', 'Bob')
      const bobStatus = await app.inject({
        method: 'GET',
        url: '/api/devices/hub-terminal',
        headers: { cookie: bob.cookie },
      })
      expect(bobStatus.statusCode).toBe(200)
      expect(bobStatus.json()).toEqual({ configured: false, connected: false })
      const bobConnect = await app.inject({
        method: 'POST',
        url: '/api/devices/hub-terminal/connect',
        headers: { cookie: bob.cookie },
        payload: {},
      })
      expect(bobConnect.statusCode).toBe(403)

      // Instance admin connects in 1 click; second call is idempotent
      const first = await app.inject({
        method: 'POST',
        url: '/api/devices/hub-terminal/connect',
        headers: { cookie: alice.cookie },
        payload: {},
      })
      expect(first.statusCode).toBe(200)
      expect(first.body).not.toContain('hub-secret-ot-token-xyz')
      const firstDevice = first.json() as { id: string; name: string; kind: string; hasToken: boolean }
      expect(firstDevice.name).toBe('Hub Box')
      expect(firstDevice.kind).toBe('open-terminal')
      expect(firstDevice.hasToken).toBe(true)

      const second = await app.inject({
        method: 'POST',
        url: '/api/devices/hub-terminal/connect',
        headers: { cookie: alice.cookie },
        payload: {},
      })
      expect(second.statusCode).toBe(200)
      expect((second.json() as { id: string }).id).toBe(firstDevice.id)

      const statusAfter = await app.inject({
        method: 'GET',
        url: '/api/devices/hub-terminal',
        headers: { cookie: alice.cookie },
      })
      expect(statusAfter.json()).toEqual({
        configured: true,
        connected: true,
        name: 'Hub Box',
        baseUrl: 'http://127.0.0.1:18080',
        deviceId: firstDevice.id,
      })
    } finally {
      if (prevUrl === undefined) delete process.env.OVERSEEKER_HUB_OPEN_TERMINAL_URL
      else process.env.OVERSEEKER_HUB_OPEN_TERMINAL_URL = prevUrl
      if (prevTok === undefined) delete process.env.OVERSEEKER_HUB_OPEN_TERMINAL_TOKEN
      else process.env.OVERSEEKER_HUB_OPEN_TERMINAL_TOKEN = prevTok
      if (prevName === undefined) delete process.env.OVERSEEKER_HUB_OPEN_TERMINAL_NAME
      else process.env.OVERSEEKER_HUB_OPEN_TERMINAL_NAME = prevName
      if (prevReg === undefined) delete process.env.ALLOW_REGISTRATION
      else process.env.ALLOW_REGISTRATION = prevReg
    }
  })
})
