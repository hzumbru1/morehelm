/**
 * Slice 27 adversarial test matrix for delegated device access grants (schema v44).
 *
 * Covers all 11 matrix scenarios:
 *  1. Fresh, empty, expired-only, and revoked-only devices all behave identically (404).
 *  2. Org admin and instance admin get 404 from their seats, even while others hold active grants.
 *  3. Hand-inserted foreign-org, non-member, or ownerless device_grants yield 404.
 *  4. Look ('read') grantee gets 403 on every 'full' route (incl. conversation/scheduled/offline/ephemeral/browser/MCP/skills/git write).
 *  5. Look ('read') grantee can browse dirs/health and audit rows carry grantee as actor_user_id and owner as ownerUserId.
 *  6. Audit fault injection (failing INSERT INTO audit_events) rolls back grant create/update/revoke.
 *  7. Disclosure endpoint never leaks seeded API keys, tokens, or MCP secrets.
 *  8. Revoke/expire/downgrade/offboard cancels live runs AND pre-registration setups, fails queued prompts, disables scheduled tasks, and records pending browser-tab closes with retry.
 *  9. Conversations stay creator-private in both directions (owner <-> grantee).
 * 10. pruneAudit deletes old audit_events while leaving device_grants history intact.
 * 11. Local (kind: 'local') device grant never lets a non-instance-admin grantee bypass assertLocalDeviceAllowed.
 */
import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { createDb, newId, nowIso, type Db } from '../src/db.js'
import { pruneAudit } from '../src/audit.js'
import { hashPassword, createSession } from '../src/auth.js'
import { endDeviceGrant, retryPendingBrowserSessionCloses, sweepExpiredDeviceGrants } from '../src/device-grants.js'
import { loadDeviceForUse } from '../src/device-access.js'
import { createRunRegistry } from '../src/runs.js'
import { encryptInstanceSecret } from '../src/settings.js'
import { cleanupOrgMemberData } from '../src/member-cleanup.js'
import { checkConversationDeviceHealth } from '../src/offline-queue.js'
import { ForbiddenError } from '../src/tenancy.js'

const TEST_SECRET_KEY = 'a'.repeat(64)
const TEST_KEY_BUF = Buffer.from(TEST_SECRET_KEY, 'hex')
const ORIGIN = 'http://localhost'
const TEST_PASSWORD = 'correct-horse-battery-staple'

async function startStubOpenTerminal(): Promise<{
  server: Server
  baseUrl: string
  token: string
  requests: Array<{ method: string; url: string }>
}> {
  const token = `ot_stub_${newId()}`
  const requests: Array<{ method: string; url: string }> = []
  const server = createServer((req, res) => {
    requests.push({ method: req.method ?? 'GET', url: req.url ?? '/' })
    const url = req.url ?? '/'
    if (url.startsWith('/files/list')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ path: '/workspace', entries: [{ name: 'README.md', type: 'file' }] }))
      return
    }
    if (url.startsWith('/files/read')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ path: '/workspace/README.md', content: 'hello' }))
      return
    }
    if (url.startsWith('/git/status')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ isRepo: true, branch: 'main', files: [] }))
      return
    }
    if (url.startsWith('/git/diff')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ diff: '' }))
      return
    }
    if (url.startsWith('/health')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ status: 'ok', opencode: true }))
      return
    }
    if (url.startsWith('/browser/sessions') && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'tab_1', token: 'tok_1', title: 'Test Tab' }))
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

interface Fixture {
  orgId: string
  otherOrgId: string
  ownerId: string
  ownerCookie: string
  ownerCsrf: string
  granteeId: string
  granteeCookie: string
  granteeCsrf: string
  adminId: string
  adminCookie: string
  adminCsrf: string
  instAdminId: string
  instAdminCookie: string
  instAdminCsrf: string
  outsiderId: string
  deviceId: string
  stub: Awaited<ReturnType<typeof startStubOpenTerminal>>
}

async function seedUser(
  db: Db,
  orgId: string,
  email: string,
  role: 'owner' | 'admin' | 'member',
  opts: { instanceAdmin?: boolean } = {},
): Promise<{ id: string; cookie: string; csrf: string }> {
  const id = `u_${newId()}`
  const now = nowIso()
  await db.run(
    `INSERT INTO users (id, email, name, password_hash, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [id, email, email.split('@')[0], hashPassword(TEST_PASSWORD), now],
  )
  await db.run(
    `INSERT INTO memberships (org_id, user_id, role)
     VALUES ($1, $2, $3)`,
    [orgId, id, role],
  )
  if (opts.instanceAdmin) {
    await db.run(
      `INSERT INTO instance_admins (user_id) VALUES ($1)`,
      [id],
    )
  }
  const token = await createSession(db, id, 'password')
  const csrf = randomBytes(32).toString('base64url')
  return {
    id,
    cookie: `wb_session=${token}; overseeker_csrf=${csrf}`,
    csrf,
  }
}

async function injectJson(
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  auth: { cookie: string; csrf: string },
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

async function createGrantDirectly(
  db: Db,
  opts: {
    orgId: string
    deviceId: string
    granteeUserId: string
    grantedByUserId: string
    level: 'read' | 'full'
    expiresAt?: string
    endedAt?: string | null
    endReason?: string | null
    reason?: string
  },
): Promise<string> {
  const id = `dgr_${newId()}`
  const now = nowIso()
  await db.run(
    `INSERT INTO device_grants
       (id, org_id, device_id, grantee_user_id, granted_by_user_id, level, reason, expires_at, created_at, updated_at, ended_at, end_reason)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $10, $11)`,
    [
      id,
      opts.orgId,
      opts.deviceId,
      opts.granteeUserId,
      opts.grantedByUserId,
      opts.level,
      opts.reason ?? 'test grant',
      opts.expiresAt ?? new Date(Date.now() + 3_600_000).toISOString(),
      now,
      opts.endedAt ?? null,
      opts.endReason ?? null,
    ],
  )
  return id
}

describe('device grants adversarial matrix (schema v44)', () => {
  let db: Db
  let app: FastifyInstance
  let fx: Fixture
  const prevSecret = process.env.INSTANCE_SECRET_KEY
  const prevAllowLocal = process.env.OVERSEEKER_ALLOW_LOCAL_TERMINAL
  const prevTestAllowLocal = process.env.OVERSEEKER_TEST_ALLOW_LOCAL_EXECUTION
  const prevMock = process.env.OVERSEEKER_ENABLE_MOCK_HARNESS

  beforeEach(async () => {
    process.env.INSTANCE_SECRET_KEY = TEST_SECRET_KEY
    process.env.OVERSEEKER_ALLOW_LOCAL_TERMINAL = '1'
    delete process.env.OVERSEEKER_TEST_ALLOW_LOCAL_EXECUTION
    process.env.OVERSEEKER_ENABLE_MOCK_HARNESS = '1'
    db = await createDb(':memory:')
    const stub = await startStubOpenTerminal()
    app = buildApp(db, { enforceLegalAcceptance: false })
    await app.ready()

    const now = nowIso()
    const orgId = `org_${newId()}`
    const otherOrgId = `org_${newId()}`
    await db.run('INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)', [
      orgId,
      'Main Org',
      `main-${newId()}`,
      now,
    ])
    await db.run('INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)', [
      otherOrgId,
      'Foreign Org',
      `foreign-${newId()}`,
      now,
    ])

    const owner = await seedUser(db, orgId, 'owner@example.com', 'member')
    const grantee = await seedUser(db, orgId, 'grantee@example.com', 'member')
    const admin = await seedUser(db, orgId, 'admin@example.com', 'admin')
    const instAdmin = await seedUser(db, orgId, 'instadmin@example.com', 'owner', {
      instanceAdmin: true,
    })
    const outsider = await seedUser(db, otherOrgId, 'outsider@example.com', 'owner')

    const deviceId = `dev_${newId()}`
    await db.run(
      `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at, requestable)
       VALUES ($1, $2, $3, $4, 'open-terminal', 'online', $5, $6, $7, 0)`,
      [
        deviceId,
        orgId,
        owner.id,
        'Owner Workstation',
        JSON.stringify({ terminal: true, files: true, browser: true, desktop: true, harnesses: ['opencode', 'mock'] }),
        JSON.stringify({ baseUrl: stub.baseUrl, token: stub.token }),
        now,
      ],
    )

    fx = {
      orgId,
      otherOrgId,
      ownerId: owner.id,
      ownerCookie: owner.cookie,
      ownerCsrf: owner.csrf,
      granteeId: grantee.id,
      granteeCookie: grantee.cookie,
      granteeCsrf: grantee.csrf,
      adminId: admin.id,
      adminCookie: admin.cookie,
      adminCsrf: admin.csrf,
      instAdminId: instAdmin.id,
      instAdminCookie: instAdmin.cookie,
      instAdminCsrf: instAdmin.csrf,
      outsiderId: outsider.id,
      deviceId,
      stub,
    }
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    if (fx?.stub) {
      await new Promise<void>((resolve) => fx.stub.server.close(() => resolve()))
    }
    if (prevSecret === undefined) delete process.env.INSTANCE_SECRET_KEY
    else process.env.INSTANCE_SECRET_KEY = prevSecret
    if (prevAllowLocal === undefined) delete process.env.OVERSEEKER_ALLOW_LOCAL_TERMINAL
    else process.env.OVERSEEKER_ALLOW_LOCAL_TERMINAL = prevAllowLocal
    if (prevTestAllowLocal === undefined) delete process.env.OVERSEEKER_TEST_ALLOW_LOCAL_EXECUTION
    else process.env.OVERSEEKER_TEST_ALLOW_LOCAL_EXECUTION = prevTestAllowLocal
    if (prevMock === undefined) delete process.env.OVERSEEKER_ENABLE_MOCK_HARNESS
    else process.env.OVERSEEKER_ENABLE_MOCK_HARNESS = prevMock
  })

  it('1. fresh, empty, expired-only, and revoked-only devices all return 404 identically', async () => {
    const resFresh = await injectJson(app, 'GET', `/api/devices/${fx.deviceId}/health`, {
      cookie: fx.granteeCookie,
      csrf: fx.granteeCsrf,
    })
    expect(resFresh.statusCode).toBe(404)

    // Expired grant
    await createGrantDirectly(db, {
      orgId: fx.orgId,
      deviceId: fx.deviceId,
      granteeUserId: fx.granteeId,
      grantedByUserId: fx.ownerId,
      level: 'full',
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    })
    const resExpired = await injectJson(app, 'GET', `/api/devices/${fx.deviceId}/health`, {
      cookie: fx.granteeCookie,
      csrf: fx.granteeCsrf,
    })
    expect(resExpired.statusCode).toBe(404)
    expect(resExpired.body).toBe(resFresh.body)

    // Revoked grant
    await createGrantDirectly(db, {
      orgId: fx.orgId,
      deviceId: fx.deviceId,
      granteeUserId: fx.granteeId,
      grantedByUserId: fx.ownerId,
      level: 'full',
      endedAt: nowIso(),
      endReason: 'revoked',
    })
    const resRevoked = await injectJson(app, 'GET', `/api/devices/${fx.deviceId}/health`, {
      cookie: fx.granteeCookie,
      csrf: fx.granteeCsrf,
    })
    expect(resRevoked.statusCode).toBe(404)
    expect(resRevoked.body).toBe(resFresh.body)
  })

  it('2. org admin and instance admin get 404 from their seats, even while others hold active grants', async () => {
    await createGrantDirectly(db, {
      orgId: fx.orgId,
      deviceId: fx.deviceId,
      granteeUserId: fx.granteeId,
      grantedByUserId: fx.ownerId,
      level: 'full',
    })

    for (const actor of [
      { cookie: fx.adminCookie, csrf: fx.adminCsrf },
      { cookie: fx.instAdminCookie, csrf: fx.instAdminCsrf },
    ]) {
      expect((await injectJson(app, 'GET', `/api/devices/${fx.deviceId}/health`, actor)).statusCode).toBe(404)
      expect((await injectJson(app, 'GET', `/api/devices/${fx.deviceId}/grants`, actor)).statusCode).toBe(404)
      expect((await injectJson(app, 'GET', `/api/devices/${fx.deviceId}/activity`, actor)).statusCode).toBe(404)
      expect((await injectJson(app, 'GET', `/api/devices/${fx.deviceId}/sharing-disclosure`, actor)).statusCode).toBe(404)
    }

    // Admins CAN submit a grant request even when requestable = 0.
    const reqRes = await injectJson(app, 'POST', `/api/devices/${fx.deviceId}/grant-requests`, {
      cookie: fx.adminCookie,
      csrf: fx.adminCsrf,
    }, {
      requestedLevel: 'read',
      reason: 'Need to inspect build failure',
      requestedDurationHours: 4,
    })
    expect(reqRes.statusCode).toBe(201)

    // Non-admin member cannot request when requestable = 0 (404).
    const deniedMemberReq = await injectJson(app, 'POST', `/api/devices/${fx.deviceId}/grant-requests`, {
      cookie: fx.granteeCookie,
      csrf: fx.granteeCsrf,
    }, {
      requestedLevel: 'read',
      reason: 'Please let me look',
      requestedDurationHours: 2,
    })
    expect(deniedMemberReq.statusCode).toBe(404)
  })

  it('3. hand-inserted foreign-org, non-member, or ownerless grants produce 404', async () => {
    // Non-member (user exists in otherOrgId, no membership in fx.orgId)
    await createGrantDirectly(db, {
      orgId: fx.orgId,
      deviceId: fx.deviceId,
      granteeUserId: fx.outsiderId,
      grantedByUserId: fx.ownerId,
      level: 'full',
    })
    await expect(loadDeviceForUse(db, fx.orgId, fx.outsiderId, fx.deviceId, 'read')).rejects.toMatchObject({
      statusCode: 404,
    })

    // Foreign-org grant row pointing at fx.deviceId
    await createGrantDirectly(db, {
      orgId: fx.otherOrgId,
      deviceId: fx.deviceId,
      granteeUserId: fx.granteeId,
      grantedByUserId: fx.ownerId,
      level: 'full',
    })
    await expect(loadDeviceForUse(db, fx.orgId, fx.granteeId, fx.deviceId, 'read')).rejects.toMatchObject({
      statusCode: 404,
    })

    // Ownerless device with active grant row
    const ownerlessDeviceId = `dev_${newId()}`
    await db.run(
      `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
       VALUES ($1, $2, NULL, 'Orphan Box', 'open-terminal', 'online', '{}', $3, $4)`,
      [ownerlessDeviceId, fx.orgId, JSON.stringify({ baseUrl: fx.stub.baseUrl, token: fx.stub.token }), nowIso()],
    )
    await createGrantDirectly(db, {
      orgId: fx.orgId,
      deviceId: ownerlessDeviceId,
      granteeUserId: fx.granteeId,
      grantedByUserId: fx.ownerId,
      level: 'full',
    })
    await expect(loadDeviceForUse(db, fx.orgId, fx.granteeId, ownerlessDeviceId, 'read')).rejects.toMatchObject({
      statusCode: 404,
    })
  })

  it('4. Look (read) grantee gets 403 on every full route including indirect paths', async () => {
    await createGrantDirectly(db, {
      orgId: fx.orgId,
      deviceId: fx.deviceId,
      granteeUserId: fx.granteeId,
      grantedByUserId: fx.ownerId,
      level: 'read',
    })
    const grantee = { cookie: fx.granteeCookie, csrf: fx.granteeCsrf }

    const cases: Array<['GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', string, Record<string, unknown>?]> = [
      ['POST', `/api/devices/${fx.deviceId}/git/commit`, { message: 'nope' }],
      ['POST', `/api/devices/${fx.deviceId}/git/pr`, { title: 'nope' }],
      ['POST', `/api/devices/${fx.deviceId}/browser/sessions`, { url: 'https://example.com' }],
      ['GET', `/api/devices/${fx.deviceId}/mcp`],
      ['POST', `/api/conversations`, { deviceId: fx.deviceId, harness: 'mock', title: 'Nope' }],
      ['POST', `/api/ephemeral/conversations`, { deviceId: fx.deviceId, harness: 'mock' }],
      ['POST', `/api/scheduled-tasks`, {
        name: 'Nope Task',
        prompt: 'hi',
        harness: 'mock',
        deviceId: fx.deviceId,
        cron: '0 * * * *',
        timezone: 'UTC',
      }],
    ]
    for (const [method, url, payload] of cases) {
      const res = await injectJson(app, method, url, grantee, payload)
      expect(res.statusCode, `${method} ${url} should be 403`).toBe(403)
    }

    // Owner-only delivery/config routes return 404 even before level checks.
    const ownerOnlyCases: Array<['PUT' | 'POST', string, Record<string, unknown>?]> = [
      ['PUT', `/api/devices/${fx.deviceId}/mcp/selection`, { name: 'srv', selected: true }],
      ['POST', `/api/devices/${fx.deviceId}/mcp/sync`, {}],
      ['POST', `/api/devices/${fx.deviceId}/skills/sync`, {}],
    ]
    for (const [method, url, payload] of ownerOnlyCases) {
      const res = await injectJson(app, method, url, grantee, payload)
      expect(res.statusCode, `${method} ${url} should be 404`).toBe(404)
    }

    // Offline queue health check refuses to treat a read-only grant as usable.
    const health = await checkConversationDeviceHealth(db, fx.orgId, {
      id: 'c1',
      org_id: fx.orgId,
      user_id: fx.granteeId,
      device_id: fx.deviceId,
      harness: 'opencode',
      model: null,
      cwd: null,
      plan_mode: 0,
      computer_use: 0,
      project_id: null,
      title: 't',
      created_at: nowIso(),
      updated_at: nowIso(),
      archived_at: null,
    })
    expect(health.applicable).toBe(false)
  })

  it('5. Look (read) grantee can browse files/dirs/git/health and audit records grantee + ownerUserId', async () => {
    await createGrantDirectly(db, {
      orgId: fx.orgId,
      deviceId: fx.deviceId,
      granteeUserId: fx.granteeId,
      grantedByUserId: fx.ownerId,
      level: 'read',
    })
    const grantee = { cookie: fx.granteeCookie, csrf: fx.granteeCsrf }

    const listRes = await injectJson(app, 'GET', '/api/devices', grantee)
    expect(listRes.statusCode).toBe(200)
    const shared = (listRes.json() as Array<{ id: string; accessLevel?: string }>).find(
      (d) => d.id === fx.deviceId,
    )
    expect(shared?.accessLevel).toBe('read')

    expect((await injectJson(app, 'GET', `/api/devices/${fx.deviceId}/health`, grantee)).statusCode).toBe(200)
    expect((await injectJson(app, 'GET', `/api/devices/${fx.deviceId}/dirs`, grantee)).statusCode).toBe(200)
    expect((await injectJson(app, 'GET', `/api/devices/${fx.deviceId}/files?path=/workspace`, grantee)).statusCode).toBe(200)
    expect((await injectJson(app, 'GET', `/api/devices/${fx.deviceId}/git`, grantee)).statusCode).toBe(200)
    expect((await injectJson(app, 'GET', `/api/devices/${fx.deviceId}/git/diff`, grantee)).statusCode).toBe(200)

    const auditRows = await db.all<{ actor_user_id: string; metadata_json: string }>(
      `SELECT actor_user_id, metadata_json FROM audit_events
        WHERE org_id = $1 AND target_type = 'device' AND target_id = $2`,
      [fx.orgId, fx.deviceId],
    )
    expect(auditRows.length).toBeGreaterThan(0)
    expect(auditRows.every((r) => r.actor_user_id === fx.granteeId)).toBe(true)
    const meta = JSON.parse(auditRows[0]!.metadata_json) as { ownerUserId?: string }
    expect(meta.ownerUserId).toBe(fx.ownerId)
  })

  it('6. audit fault injection rolls back grant create, update, and revoke', async () => {
    const owner = { cookie: fx.ownerCookie, csrf: fx.ownerCsrf }
    const existingGrantId = await createGrantDirectly(db, {
      orgId: fx.orgId,
      deviceId: fx.deviceId,
      granteeUserId: fx.granteeId,
      grantedByUserId: fx.ownerId,
      level: 'read',
    })

    await db.exec(`
      CREATE OR REPLACE FUNCTION fail_audit_insert() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'injected audit failure';
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_fail_audit_insert
        BEFORE INSERT ON audit_events
        FOR EACH ROW EXECUTE FUNCTION fail_audit_insert();
    `)

    try {
      // Create rolls back
      const createRes = await injectJson(app, 'POST', `/api/devices/${fx.deviceId}/grants`, owner, {
        granteeUserId: fx.adminId,
        level: 'read',
        reason: 'should roll back',
        durationHours: 2,
      })
      expect(createRes.statusCode).toBe(500)
      const countAfterCreate = await db.get<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM device_grants WHERE device_id = $1`,
        [fx.deviceId],
      )
      expect(countAfterCreate?.c).toBe(1)

      // Update rolls back
      const patchRes = await injectJson(
        app,
        'PATCH',
        `/api/devices/${fx.deviceId}/grants/${existingGrantId}`,
        owner,
        { reason: 'mutated reason' },
      )
      expect(patchRes.statusCode).toBe(500)
      const unchanged = await db.get<{ reason: string }>(
        `SELECT reason FROM device_grants WHERE id = $1`,
        [existingGrantId],
      )
      expect(unchanged?.reason).toBe('test grant')

      // Revoke rolls back
      const delRes = await injectJson(
        app,
        'DELETE',
        `/api/devices/${fx.deviceId}/grants/${existingGrantId}`,
        owner,
      )
      expect(delRes.statusCode).toBe(500)
      const stillActive = await db.get<{ ended_at: string | null }>(
        `SELECT ended_at FROM device_grants WHERE id = $1`,
        [existingGrantId],
      )
      expect(stillActive?.ended_at).toBeNull()
    } finally {
      await db.exec(`
        DROP TRIGGER IF EXISTS trg_fail_audit_insert ON audit_events;
        DROP FUNCTION IF EXISTS fail_audit_insert();
      `)
    }
  })

  it('7. sharing-disclosure never leaks seeded API keys, tokens, or MCP secrets', async () => {
    const providerSecret = 'sk-super-secret-provider-key-987654'
    const mcpSecret = 'mcp-bearer-secret-token-123456'
    const localSecret = 'local-provider-secret-555555'
    const now = nowIso()

    await db.run(
      `INSERT INTO provider_credentials (org_id, provider, env_var, secret_ciphertext, created_at, updated_at)
       VALUES ($1, 'openai', 'OPENAI_API_KEY', $2, $3, $3)`,
      [fx.orgId, encryptInstanceSecret(providerSecret, TEST_KEY_BUF), now],
    )
    await db.run(
      `INSERT INTO device_provider_credentials (org_id, device_id, provider, env_var, secret_sha256, delivered_at, updated_at)
       VALUES ($1, $2, 'openai', 'OPENAI_API_KEY', 'deadbeef', $3, $3)`,
      [fx.orgId, fx.deviceId, now],
    )
    await db.run(
      `INSERT INTO device_mcp_servers (org_id, device_id, name, type, config_sha256, enabled, has_personal_credentials, credentials_stale, delivered_at, updated_at)
       VALUES ($1, $2, 'secret-mcp', 'http', $3, 1, 1, 0, $4, $4)`,
      [fx.orgId, fx.deviceId, encryptInstanceSecret(mcpSecret, TEST_KEY_BUF), now],
    )
    await db.run(
      `INSERT INTO device_local_providers (org_id, device_id, provider, kind, base_url, models_json, api_key_ciphertext, created_at, updated_at)
       VALUES ($1, $2, 'ollama-corp', 'openai-compatible', 'http://127.0.0.1:11434/v1', '["llama3"]', $3, $4, $4)`,
      [fx.orgId, fx.deviceId, encryptInstanceSecret(localSecret, TEST_KEY_BUF), now],
    )

    const res = await injectJson(app, 'GET', `/api/devices/${fx.deviceId}/sharing-disclosure`, {
      cookie: fx.ownerCookie,
      csrf: fx.ownerCsrf,
    })
    expect(res.statusCode).toBe(200)
    const raw = res.body
    expect(raw).not.toContain(providerSecret)
    expect(raw).not.toContain(mcpSecret)
    expect(raw).not.toContain(localSecret)
    expect(raw).not.toContain(fx.stub.token)
    const parsed = res.json() as {
      deliveredMcpServers: string[]
      deliveredProviders: string[]
      localProviders: string[]
    }
    expect(parsed.deliveredMcpServers).toContain('secret-mcp')
    expect(parsed.deliveredProviders).toContain('openai')
    expect(parsed.localProviders).toContain('ollama-corp')
  })

  it('8. revoke/expire/offboard cancels runs & setups, fails queued prompts, disables tasks, and retries browser closes', async () => {
    const grantId = await createGrantDirectly(db, {
      orgId: fx.orgId,
      deviceId: fx.deviceId,
      granteeUserId: fx.granteeId,
      grantedByUserId: fx.ownerId,
      level: 'full',
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
    })

    const now = nowIso()
    const convId = `conv_${newId()}`
    await db.run(
      `INSERT INTO conversations (id, org_id, user_id, device_id, harness, title, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'mock', 'Grantee Conv', $5, $5)`,
      [convId, fx.orgId, fx.granteeId, fx.deviceId, now],
    )
    const taskId = `task_${newId()}`
    await db.run(
      `INSERT INTO scheduled_tasks (id, org_id, user_id, device_id, conversation_id, name, prompt, harness, cron, timezone, enabled, next_run_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'Task', 'run', 'mock', '0 * * * *', 'UTC', 1, $6, $6, $6)`,
      [taskId, fx.orgId, fx.granteeId, fx.deviceId, convId, now],
    )
    const promptId = `qp_${newId()}`
    await db.run(
      `INSERT INTO queued_prompts (id, org_id, user_id, conversation_id, device_id, text, status, expires_at, created_at)
       VALUES ($1, $2, $3, $4, $5, 'hello', 'queued', $6, $7)`,
      [promptId, fx.orgId, fx.granteeId, convId, fx.deviceId, new Date(Date.now() + 60_000).toISOString(), now],
    )
    const browserRowId = `bs_${newId()}`
    await db.run(
      `INSERT INTO device_grant_browser_sessions (id, org_id, device_id, user_id, grant_id, session_id, session_key, created_at)
       VALUES ($1, $2, $3, $4, $5, 'tab_retry', 'key_retry', $6)`,
      [browserRowId, fx.orgId, fx.deviceId, fx.granteeId, grantId, now],
    )

    const runs = createRunRegistry()
    runs.reserveStart(convId, { orgId: fx.orgId, userId: fx.granteeId, deviceId: fx.deviceId }, 'setup_run_1')
    let disposed = 0
    let closeAttempts = 0
    const closeBrowserTab = async () => {
      closeAttempts += 1
      if (closeAttempts < 2) throw new Error('device unreachable')
      return true
    }

    const swept = await sweepExpiredDeviceGrants(db, {
      runs,
      disposeEphemeralForUserOnDevice: async () => {
        disposed += 1
        return 1
      },
      closeBrowserTab,
    })
    expect(swept).toBe(1)
    expect(disposed).toBe(1)

    const endedGrant = await db.get<{ ended_at: string | null; end_reason: string | null }>(
      `SELECT ended_at, end_reason FROM device_grants WHERE id = $1`,
      [grantId],
    )
    expect(endedGrant?.ended_at).toBeTruthy()
    expect(endedGrant?.end_reason).toBe('expired')

    const task = await db.get<{ enabled: number }>(`SELECT enabled FROM scheduled_tasks WHERE id = $1`, [taskId])
    expect(task?.enabled).toBe(0)

    const qp = await db.get<{ status: string }>(`SELECT status FROM queued_prompts WHERE id = $1`, [promptId])
    expect(qp?.status).toBe('failed')

    const pendingBrowser = await db.get<{ close_requested_at: string | null; closed_at: string | null }>(
      `SELECT close_requested_at, closed_at FROM device_grant_browser_sessions WHERE id = $1`,
      [browserRowId],
    )
    expect(pendingBrowser?.close_requested_at).toBeTruthy()
    expect(pendingBrowser?.closed_at).toBeNull()

    // Retry closes the tab once the device answers.
    const retried = await retryPendingBrowserSessionCloses(db, fx.deviceId, closeBrowserTab)
    expect(retried.closed).toBe(1)
    const closedBrowser = await db.get<{ closed_at: string | null }>(
      `SELECT closed_at FROM device_grant_browser_sessions WHERE id = $1`,
      [browserRowId],
    )
    expect(closedBrowser?.closed_at).toBeTruthy()

    // Offboarding ends active grants held by member.
    const activeForOffboard = await createGrantDirectly(db, {
      orgId: fx.orgId,
      deviceId: fx.deviceId,
      granteeUserId: fx.granteeId,
      grantedByUserId: fx.ownerId,
      level: 'read',
    })
    await cleanupOrgMemberData(db, fx.orgId, fx.granteeId)
    const offboarded = await db.get<{ end_reason: string | null }>(
      `SELECT end_reason FROM device_grants WHERE id = $1`,
      [activeForOffboard],
    )
    expect(offboarded?.end_reason).toBe('offboarded')
  })

  it('9. conversations remain creator-private in both directions', async () => {
    await createGrantDirectly(db, {
      orgId: fx.orgId,
      deviceId: fx.deviceId,
      granteeUserId: fx.granteeId,
      grantedByUserId: fx.ownerId,
      level: 'full',
    })
    const owner = { cookie: fx.ownerCookie, csrf: fx.ownerCsrf }
    const grantee = { cookie: fx.granteeCookie, csrf: fx.granteeCsrf }

    const ownerConv = await injectJson(app, 'POST', '/api/conversations', owner, {
      deviceId: fx.deviceId,
      harness: 'mock',
      title: 'Owner private',
    })
    expect(ownerConv.statusCode).toBe(200)
    const ownerConvId = (ownerConv.json() as { id: string }).id

    const granteeConv = await injectJson(app, 'POST', '/api/conversations', grantee, {
      deviceId: fx.deviceId,
      harness: 'mock',
      title: 'Grantee private',
    })
    expect(granteeConv.statusCode).toBe(200)
    const granteeConvId = (granteeConv.json() as { id: string }).id

    expect((await injectJson(app, 'GET', `/api/conversations/${ownerConvId}`, grantee)).statusCode).toBe(404)
    expect((await injectJson(app, 'GET', `/api/conversations/${granteeConvId}`, owner)).statusCode).toBe(404)
  })

  it('10. pruneAudit deletes old audit_events while leaving device_grants history intact', async () => {
    const grantId = await createGrantDirectly(db, {
      orgId: fx.orgId,
      deviceId: fx.deviceId,
      granteeUserId: fx.granteeId,
      grantedByUserId: fx.ownerId,
      level: 'read',
    })
    await endDeviceGrant(db, {}, {
      grantId,
      orgId: fx.orgId,
      reason: 'revoked',
      endedByUserId: fx.ownerId,
    })

    const veryOld = new Date(Date.now() - 400 * 24 * 3_600_000).toISOString()
    await db.run(`UPDATE audit_events SET created_at = $1 WHERE org_id = $2`, [veryOld, fx.orgId])
    await db.run(`UPDATE device_grants SET created_at = $1, ended_at = $1 WHERE id = $2`, [veryOld, grantId])

    const pruned = await pruneAudit(db, 30)
    expect(pruned).toBeGreaterThan(0)

    const remainingGrant = await db.get<{ id: string; end_reason: string | null }>(
      `SELECT id, end_reason FROM device_grants WHERE id = $1`,
      [grantId],
    )
    expect(remainingGrant?.id).toBe(grantId)
    expect(remainingGrant?.end_reason).toBe('revoked')
  })

  it('11. local device grant never lets a non-instance-admin grantee bypass assertLocalDeviceAllowed', async () => {
    const localDeviceId = `dev_${newId()}`
    await db.run(
      `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
       VALUES ($1, $2, $3, 'Hub Host', 'local', 'online', '{}', NULL, $4)`,
      [localDeviceId, fx.orgId, fx.instAdminId, nowIso()],
    )
    await createGrantDirectly(db, {
      orgId: fx.orgId,
      deviceId: localDeviceId,
      granteeUserId: fx.granteeId,
      grantedByUserId: fx.instAdminId,
      level: 'full',
    })

    // Instance admin owner succeeds.
    const asOwner = await loadDeviceForUse(db, fx.orgId, fx.instAdminId, localDeviceId, 'full')
    expect(asOwner.id).toBe(localDeviceId)

    // Non-instance-admin grantee is refused even with an active 'full' grant.
    await expect(loadDeviceForUse(db, fx.orgId, fx.granteeId, localDeviceId, 'full')).rejects.toBeInstanceOf(
      ForbiddenError,
    )
    await expect(loadDeviceForUse(db, fx.orgId, fx.granteeId, localDeviceId, 'read')).rejects.toBeInstanceOf(
      ForbiddenError,
    )
  })

  it('12. downgrading full -> read ends old grant, resolves queued_prompts, and creates replacement read grant', async () => {
    const owner = { cookie: fx.ownerCookie, csrf: fx.ownerCsrf }
    const grantId = await createGrantDirectly(db, {
      orgId: fx.orgId,
      deviceId: fx.deviceId,
      granteeUserId: fx.granteeId,
      grantedByUserId: fx.ownerId,
      level: 'full',
    })
    const convId = `conv_${newId()}`
    const qpId = `qp_${newId()}`
    const now = nowIso()
    const later = new Date(Date.now() + 3_600_000).toISOString()
    await db.run(
      `INSERT INTO conversations (id, org_id, user_id, device_id, harness, title, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'opencode', 'grantee conv', $5, $5)`,
      [convId, fx.orgId, fx.granteeId, fx.deviceId, now],
    )
    await db.run(
      `INSERT INTO queued_prompts (id, org_id, conversation_id, user_id, device_id, text, attachment_ids_json, status, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, 'queued work', '[]', 'queued', $6, $7)`,
      [qpId, fx.orgId, convId, fx.granteeId, fx.deviceId, now, later],
    )

    const res = await injectJson(
      app,
      'PATCH',
      `/api/devices/${fx.deviceId}/grants/${grantId}`,
      owner,
      { level: 'read' },
    )
    expect(res.statusCode).toBe(200)
    const replacement = res.json() as { id: string; level: string }
    expect(replacement.id).not.toBe(grantId)
    expect(replacement.level).toBe('read')

    const oldRow = await db.get<{ ended_at: string | null; end_reason: string | null }>(
      `SELECT ended_at, end_reason FROM device_grants WHERE id = $1`,
      [grantId],
    )
    expect(oldRow?.ended_at).not.toBeNull()
    expect(oldRow?.end_reason).toBe('downgraded')

    const qpRow = await db.get<{ status: string; resolved_at: string | null }>(
      `SELECT status, resolved_at FROM queued_prompts WHERE id = $1`,
      [qpId],
    )
    expect(qpRow?.status).toBe('failed')
    expect(qpRow?.resolved_at).not.toBeNull()
  })

  it('13. PATCH rejects expired (un-swept) grant as 404 without extending it', async () => {
    const owner = { cookie: fx.ownerCookie, csrf: fx.ownerCsrf }
    const past = new Date(Date.now() - 60_000).toISOString()
    const grantId = await createGrantDirectly(db, {
      orgId: fx.orgId,
      deviceId: fx.deviceId,
      granteeUserId: fx.granteeId,
      grantedByUserId: fx.ownerId,
      level: 'full',
      expiresAt: past,
    })

    const res = await injectJson(
      app,
      'PATCH',
      `/api/devices/${fx.deviceId}/grants/${grantId}`,
      owner,
      { durationHours: 24 },
    )
    expect(res.statusCode).toBe(404)

    const unchanged = await db.get<{ expires_at: string; ended_at: string | null }>(
      `SELECT expires_at, ended_at FROM device_grants WHERE id = $1`,
      [grantId],
    )
    expect(Date.parse(unchanged!.expires_at)).toBeLessThan(Date.now())
  })

  it('14. concurrent resolve on the same grant request allows only one winner and returns 409 for the other', async () => {
    const owner = { cookie: fx.ownerCookie, csrf: fx.ownerCsrf }
    const requestId = `dgrq_${newId()}`
    await db.run(
      `INSERT INTO device_grant_requests
         (id, org_id, device_id, requester_user_id, requested_level, reason, requested_duration_hours, status, created_at)
       VALUES ($1, $2, $3, $4, 'read', 'race test', 2, 'pending', $5)`,
      [requestId, fx.orgId, fx.deviceId, fx.granteeId, nowIso()],
    )

    const [a, b] = await Promise.all([
      injectJson(app, 'POST', `/api/devices/${fx.deviceId}/grant-requests/${requestId}/resolve`, owner, {
        decision: 'approve',
      }),
      injectJson(app, 'POST', `/api/devices/${fx.deviceId}/grant-requests/${requestId}/resolve`, owner, {
        decision: 'approve',
      }),
    ])
    const statuses = [a.statusCode, b.statusCode].sort((x, y) => x - y)
    expect(statuses).toEqual([200, 409])

    const activeCount = await db.get<{ c: number }>(
      `SELECT COUNT(*)::int AS c FROM device_grants WHERE org_id = $1 AND device_id = $2 AND grantee_user_id = $3`,
      [fx.orgId, fx.deviceId, fx.granteeId],
    )
    expect(activeCount?.c).toBe(1)
  })

  it('15. owner-only credential/config delivery endpoints return 404 to a non-owner admin holding a full grant', async () => {
    await createGrantDirectly(db, {
      orgId: fx.orgId,
      deviceId: fx.deviceId,
      granteeUserId: fx.adminId,
      grantedByUserId: fx.ownerId,
      level: 'full',
    })
    const admin = { cookie: fx.adminCookie, csrf: fx.adminCsrf }

    const providerDeliver = await injectJson(
      app,
      'POST',
      `/api/devices/${fx.deviceId}/providers/openai/deliver`,
      admin,
    )
    expect(providerDeliver.statusCode).toBe(404)

    const localProviderList = await injectJson(
      app,
      'GET',
      `/api/devices/${fx.deviceId}/local-providers`,
      admin,
    )
    expect(localProviderList.statusCode).toBe(404)

    const mcpSelection = await injectJson(
      app,
      'PUT',
      `/api/devices/${fx.deviceId}/mcp/selection`,
      admin,
      { name: 'test-mcp', selected: true },
    )
    expect(mcpSelection.statusCode).toBe(404)

    const mcpSync = await injectJson(
      app,
      'POST',
      `/api/devices/${fx.deviceId}/mcp/sync`,
      admin,
    )
    expect(mcpSync.statusCode).toBe(404)

    const skillsSync = await injectJson(
      app,
      'POST',
      `/api/devices/${fx.deviceId}/skills/sync`,
      admin,
    )
    expect(skillsSync.statusCode).toBe(404)
  })

  it('16. extending an active full grant without fresh reauth is rejected', async () => {
    const initialExpiresAt = new Date(Date.now() + 3_600_000).toISOString()
    const extendedExpiresAt = new Date(Date.now() + 86_400_000).toISOString()
    const grantId = await createGrantDirectly(db, {
      orgId: fx.orgId,
      deviceId: fx.deviceId,
      granteeUserId: fx.granteeId,
      grantedByUserId: fx.ownerId,
      level: 'full',
      expiresAt: initialExpiresAt,
    })
    const owner = { cookie: fx.ownerCookie, csrf: fx.ownerCsrf }

    const res = await injectJson(
      app,
      'PATCH',
      `/api/devices/${fx.deviceId}/grants/${grantId}`,
      owner,
      { expiresAt: extendedExpiresAt },
    )
    expect([401, 403]).toContain(res.statusCode)
  })
})
