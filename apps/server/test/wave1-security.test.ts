/**
 * Wave 1 regression tests for GitHub issues #78, #79, #80, #85, and #86.
 */
import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { createDb, newId, nowIso, type Db } from '../src/db.js'
import { createSession, hashPassword } from '../src/auth.js'
import { retryPendingBrowserSessionCloses } from '../src/device-grants.js'
import { resolveHarnessOptions } from '../src/routes/chat.js'
import { ConflictError } from '../src/tenancy.js'
import { encryptInstanceSecret } from '../src/settings.js'

const TEST_SECRET_KEY = 'b'.repeat(64)
const ORIGIN = 'http://localhost'
const TEST_PASSWORD = 'correct-horse-battery-staple'

async function startStubDevice(): Promise<{
  server: Server
  baseUrl: string
  token: string
  requests: Array<{ method: string; url: string }>
}> {
  const token = `ot_w1_${newId()}`
  const requests: Array<{ method: string; url: string }> = []
  const server = createServer((req, res) => {
    const url = req.url ?? '/'
    requests.push({ method: req.method ?? 'GET', url })
    if (url.startsWith('/browser/sessions') && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'tab_w1', token: 'tok_w1', title: 'Wave1 Tab' }))
      return
    }
    if (url.startsWith('/browser/sessions') && req.method === 'DELETE') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return { server, baseUrl: `http://127.0.0.1:${port}`, token, requests }
}

async function seedUser(db: Db, orgId: string, role: 'owner' | 'admin' | 'member', name: string) {
  const userId = `u_${newId()}`
  const email = `${name.toLowerCase().replace(/\s+/g, '.')}-${userId.slice(-4)}@example.test`
  const now = nowIso()
  await db.run(
    `INSERT INTO users (id, email, name, password_hash, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [userId, email, name, hashPassword(TEST_PASSWORD), now],
  )
  await db.run(
    `INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)`,
    [orgId, userId, role],
  )
  const token = await createSession(db, userId, 'password')
  const csrf = randomBytes(32).toString('base64url')
  return {
    userId,
    email,
    cookie: `wb_session=${token}; overseeker_csrf=${csrf}`,
    csrf,
  }
}

function req(
  app: FastifyInstance,
  auth: { cookie: string; csrf: string },
  method: 'GET' | 'POST' | 'DELETE',
  url: string,
  payload?: Record<string, unknown>,
) {
  return app.inject({
    method,
    url,
    headers: {
      cookie: auth.cookie,
      origin: ORIGIN,
      ...(method === 'GET' ? {} : { 'x-csrf-token': auth.csrf }),
    },
    ...(payload !== undefined ? { payload } : {}),
  })
}

describe('Wave 1 security & bug fixes (#78, #79, #80, #85, #86)', () => {
  let db: Db
  let app: FastifyInstance
  let stub: Awaited<ReturnType<typeof startStubDevice>>
  let orgId: string
  let owner: Awaited<ReturnType<typeof seedUser>>
  let member: Awaited<ReturnType<typeof seedUser>>
  let deviceId: string
  const prevSecret = process.env.INSTANCE_SECRET_KEY

  beforeEach(async () => {
    process.env.INSTANCE_SECRET_KEY = TEST_SECRET_KEY
    stub = await startStubDevice()
    db = await createDb(':memory:')
    orgId = `org_${newId()}`
    await db.run(
      `INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, 'Wave1 Org', $2, $3)`,
      [orgId, `w1-${orgId.slice(-6)}`, nowIso()],
    )
    owner = await seedUser(db, orgId, 'owner', 'Owner One')
    member = await seedUser(db, orgId, 'member', 'Member Two')

    deviceId = `dev_${newId()}`
    const configJson = JSON.stringify({
      baseUrl: stub.baseUrl,
      tokenCiphertext: encryptInstanceSecret(stub.token, Buffer.from(TEST_SECRET_KEY, 'hex')),
    })
    await db.run(
      `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, requestable, created_at)
       VALUES ($1, $2, $3, 'Owner Box', 'open-terminal', 'online', '[]', $4, 0, $5)`,
      [deviceId, orgId, owner.userId, configJson, nowIso()],
    )

    app = buildApp(db, { enforceLegalAcceptance: false })
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    await new Promise<void>((resolve) => stub.server.close(() => resolve()))
    if (prevSecret === undefined) delete process.env.INSTANCE_SECRET_KEY
    else process.env.INSTANCE_SECRET_KEY = prevSecret
  })

  it('#78: DELETE /api/devices/:id closes open grantee browser sessions before cascade', async () => {
    const grantId = `dgr_${newId()}`
    const future = new Date(Date.now() + 3_600_000).toISOString()
    await db.run(
      `INSERT INTO device_grants (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'full', 'pair debug', $6, $7, $7)`,
      [grantId, orgId, deviceId, member.userId, owner.userId, future, nowIso()],
    )
    await db.run(
      `INSERT INTO device_grant_browser_sessions (id, org_id, device_id, user_id, grant_id, session_id, session_key, created_at)
       VALUES ($1, $2, $3, $4, $5, 'tab_open_1', 'key_open_1', $6)`,
      [newId(), orgId, deviceId, member.userId, grantId, nowIso()],
    )

    stub.requests.length = 0
    const res = await req(app, owner, 'DELETE', `/api/devices/${deviceId}`)
    expect(res.statusCode).toBe(200)
    expect(
      stub.requests.some(
        (r) => r.method === 'DELETE' && r.url.startsWith('/browser/sessions/tab_open_1'),
      ),
    ).toBe(true)
  })

  it('#78: retryPendingBrowserSessionCloses attempts close even when device is disconnected', async () => {
    const sessionRowId = newId()
    await db.run(`UPDATE devices SET disconnected_at = $1 WHERE id = $2`, [nowIso(), deviceId])
    await db.run(
      `INSERT INTO device_grant_browser_sessions
         (id, org_id, device_id, user_id, grant_id, session_id, session_key, created_at, close_requested_at)
       VALUES ($1, $2, $3, $4, NULL, 'tab_disc_1', 'key_disc_1', $5, $5)`,
      [sessionRowId, orgId, deviceId, member.userId, nowIso()],
    )

    const closedTabs: Array<{ sessionId: string; sessionKey: string }> = []
    const result = await retryPendingBrowserSessionCloses(db, deviceId, async (_cfg, input) => {
      closedTabs.push(input)
      return true
    })
    expect(result).toEqual({ attempted: 1, closed: 1, failed: 0 })
    expect(closedTabs).toEqual([{ sessionId: 'tab_disc_1', sessionKey: 'key_disc_1' }])

    const row = await db.get<{ closed_at: string | null }>(
      `SELECT closed_at FROM device_grant_browser_sessions WHERE id = $1`,
      [sessionRowId],
    )
    expect(row?.closed_at).not.toBeNull()
  })

  it('#79: grantee run never reconciles MCP credentials on owner device and refuses when stale', async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString()
    await db.run(
      `INSERT INTO device_grants (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'full', 'run task', $6, $7, $7)`,
      [`dgr_${newId()}`, orgId, deviceId, member.userId, owner.userId, future, nowIso()],
    )
    const now = nowIso()
    await db.run(
      `INSERT INTO device_mcp_servers
         (org_id, device_id, name, type, config_sha256, delivered_at, updated_at, credentials_stale, credentials_stale_reason, credentials_stale_kind)
       VALUES ($1, $2, 'github', 'remote', 'hash1', $3, $3, 1, 'token rotated', 'revoked')`,
      [orgId, deviceId, now],
    )

    const conv = {
      id: `conv_${newId()}`,
      org_id: orgId,
      user_id: member.userId,
      device_id: deviceId,
      harness: 'opencode',
      cwd: null,
    } as Parameters<typeof resolveHarnessOptions>[2]

    stub.requests.length = 0
    await expect(resolveHarnessOptions(db, orgId, conv)).rejects.toThrow(ConflictError)
    await expect(resolveHarnessOptions(db, orgId, conv)).rejects.toThrow(/device owner/i)
    // Must not send any MCP config reconciliation request to the device.
    expect(stub.requests).toEqual([])
  })

  it('#80: assistants strip private fields on write/read and hide humanNotes from non-owners', async () => {
    const createRes = await req(app, owner, 'POST', '/api/assistants', {
      name: 'Shared Bot',
      isOrgShared: true,
      instructions: 'Be helpful.',
      humanNotes: 'Owner private note: rotate key on Friday',
      mcpServers: [
        {
          name: 'github',
          type: 'remote',
          url: 'https://mcp.example.test',
          headers: { Authorization: 'Bearer secret-token' },
          env: { GH_TOKEN: 'ghp_secret' },
        },
      ],
      extra: {
        apiKey: 'sk-secret',
        nested: { tokens: { access: 'tok_secret' }, safeTag: 'keep-me' },
      },
    })
    expect(createRes.statusCode).toBe(201)
    const created = createRes.json().assistant
    expect(created.mcpServers[0].headers).toBeUndefined()
    expect(created.mcpServers[0].env).toBeUndefined()
    expect(created.extra.apiKey).toBeUndefined()
    expect(created.extra.nested.tokens).toBeUndefined()
    expect(created.extra.nested.safeTag).toBe('keep-me')
    expect(created.humanNotes).toBe('Owner private note: rotate key on Friday')

    // Inject dirty pre-existing fields directly into DB to prove read-side defense in depth.
    await db.run(`UPDATE assistants SET extra_json = $1 WHERE id = $2`, [
      JSON.stringify({ secret: 'legacy-secret', safe: 'ok' }),
      created.id,
    ])

    const memberList = await req(app, member, 'GET', '/api/assistants')
    expect(memberList.statusCode).toBe(200)
    const shared = memberList.json().assistants.find((a: { id: string }) => a.id === created.id)
    expect(shared).toBeTruthy()
    expect(shared.humanNotes).toBeNull()
    expect(shared.extra.secret).toBeUndefined()
    expect(shared.extra.safe).toBe('ok')

    const memberExport = await req(app, member, 'GET', `/api/assistants/${created.id}/export`)
    expect(memberExport.statusCode).toBe(200)
    expect(memberExport.json().bundle.humanNotes).toBeUndefined()
    expect(memberExport.json().bundle.secret).toBeUndefined()
  })

  it('#85: GET /api/devices exposes connected requestable devices to members in summary shape', async () => {
    const privateRes = await req(app, member, 'GET', '/api/devices')
    expect(privateRes.statusCode).toBe(200)
    expect(privateRes.json()).toEqual([])

    await db.run(`UPDATE devices SET requestable = 1 WHERE id = $1`, [deviceId])
    const requestableRes = await req(app, member, 'GET', '/api/devices')
    expect(requestableRes.statusCode).toBe(200)
    const rows = requestableRes.json()
    expect(rows).toHaveLength(1)
    expect(rows[0].id).toBe(deviceId)
    expect(rows[0].requestable).toBe(true)
    expect(rows[0].config).toBeUndefined()
    expect(rows[0].hasToken).toBeUndefined()

    // Disconnected requestable devices are hidden from members.
    await db.run(`UPDATE devices SET disconnected_at = $1 WHERE id = $2`, [nowIso(), deviceId])
    const discRes = await req(app, member, 'GET', '/api/devices')
    expect(discRes.statusCode).toBe(200)
    expect(discRes.json()).toEqual([])
  })

  it('#86: rejects duplicate active device grants with 409 and enforces DB unique partial index', async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString()
    const first = await req(app, owner, 'POST', `/api/devices/${deviceId}/grants`, {
      granteeUserId: member.userId,
      level: 'read',
      reason: 'inspect',
      expiresAt: future,
    })
    expect(first.statusCode).toBe(201)

    const dup = await req(app, owner, 'POST', `/api/devices/${deviceId}/grants`, {
      granteeUserId: member.userId,
      level: 'read',
      reason: 'dup',
      expiresAt: future,
    })
    expect(dup.statusCode).toBe(409)

    // Raw insert must also fail the partial unique index.
    await expect(
      db.run(
        `INSERT INTO device_grants (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'read', 'raw dup', $6, $7, $7)`,
        [`dgr_${newId()}`, orgId, deviceId, member.userId, owner.userId, future, nowIso()],
      ),
    ).rejects.toThrow()

    // Device is not requestable yet -> 404, flip requestable and retry.
    const reqRes = await req(app, member, 'POST', `/api/devices/${deviceId}/grant-requests`, {
      requestedLevel: 'read',
      reason: 'need access',
      requestedDurationHours: 2,
    })
    expect(reqRes.statusCode).toBe(404)
    await db.run(`UPDATE devices SET requestable = 1 WHERE id = $1`, [deviceId])
    const reqRes2 = await req(app, member, 'POST', `/api/devices/${deviceId}/grant-requests`, {
      requestedLevel: 'read',
      reason: 'need access',
      requestedDurationHours: 2,
    })
    expect(reqRes2.statusCode).toBe(201)
    const resolveDup = await req(
      app,
      owner,
      'POST',
      `/api/devices/${deviceId}/grant-requests/${reqRes2.json().id}/resolve`,
      { decision: 'approve' },
    )
    expect(resolveDup.statusCode).toBe(409)

    // After revoking the first grant, creating a new active grant succeeds.
    const revoke = await req(app, owner, 'DELETE', `/api/devices/${deviceId}/grants/${first.json().id}`)
    expect(revoke.statusCode).toBe(200)
    const afterRevoke = await req(app, owner, 'POST', `/api/devices/${deviceId}/grants`, {
      granteeUserId: member.userId,
      level: 'read',
      reason: 're-grant',
      expiresAt: future,
    })
    expect(afterRevoke.statusCode).toBe(201)
  })
})
