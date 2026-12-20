import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import {
  createComputerUseRegistry,
  revokeComputerUseGrantsForOrg,
  revokeComputerUseGrantsForUser,
} from '../src/computer-use.js'
import { resolveHubOrigin } from '../src/routes/chat.js'
import type { Db } from '../src/db.js'

/** A real conversation row: the MCP endpoint re-checks live toggles per call (#69). */
async function seedConversation(
  db: Db,
  id: string,
  orgId: string,
  userId: string,
  deviceId: string,
): Promise<void> {
  const now = new Date().toISOString()
  await db.run(
    `INSERT INTO conversations (id, org_id, user_id, device_id, harness, computer_use, plan_mode, title, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'mock', 1, 0, $5, $6, $6)
     ON CONFLICT (id) DO NOTHING`,
    [id, orgId, userId, deviceId, id, now],
  )
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function signupUser(
  app: FastifyInstance,
  input: { email: string; name: string; orgName: string },
): Promise<{ user: { id: string }; org: { id: string }; headers: { cookie: string } }> {
  resetRateLimits()
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: {
      email: input.email,
      name: input.name,
      password: 'Password123!',
      orgName: input.orgName,
    },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { user: body.user, org: body.org, headers: { cookie: sessionCookie(res) } }
}

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)

interface FakeDesktopServer {
  baseUrl: string
  actions: unknown[]
  screenshots: number
  close(): Promise<void>
}

async function startFakeDesktopServer(expectedToken: string): Promise<FakeDesktopServer> {
  const actions: unknown[] = []
  let screenshots = 0
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }
    if (req.method === 'GET' && req.url === '/desktop') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ width: 1280, height: 800, platform: 'linux', transport: 'x11', available: true }))
      return
    }
    if (req.method === 'GET' && req.url === '/desktop/screenshot') {
      screenshots += 1
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(PNG_1X1)
      return
    }
    if (req.method === 'POST' && req.url === '/desktop/action') {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        actions.push(body)
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(PNG_1X1)
      })
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    actions,
    get screenshots() {
      return screenshots
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('agent computer use from chat (#8)', () => {
  let fakeDesktop: FakeDesktopServer
  const prevSecret = process.env.INSTANCE_SECRET_KEY

  beforeAll(async () => {
    process.env.INSTANCE_SECRET_KEY = 'a'.repeat(64)
    fakeDesktop = await startFakeDesktopServer('desk-secret-token')
  })

  afterAll(async () => {
    await fakeDesktop.close()
    if (prevSecret === undefined) delete process.env.INSTANCE_SECRET_KEY
    else process.env.INSTANCE_SECRET_KEY = prevSecret
  })

  it('allows enabling computerUse on open-terminal conversations and rejects local devices', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const alice = await signupUser(app, {
        email: 'cu-toggle@example.com',
        name: 'Alice',
        orgName: 'CU Org',
      })
      const localRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: alice.headers,
        payload: { name: 'Local Mac', kind: 'local' },
      })
      const localDevice = localRes.json() as { id: string }

      const remoteRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: alice.headers,
        payload: {
          name: 'Remote Linux',
          kind: 'open-terminal',
          baseUrl: fakeDesktop.baseUrl,
          token: 'desk-secret-token',
        },
      })
      const remoteDevice = remoteRes.json() as { id: string }

      // Local device refuses computerUse
      const badCreate = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: alice.headers,
        payload: {
          deviceId: localDevice.id,
          harness: 'mock',
          title: 'Bad Local CU',
          computerUse: true,
        },
      })
      expect(badCreate.statusCode).toBe(400)

      // Open-terminal device allows computerUse on create and PATCH
      const okCreate = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: alice.headers,
        payload: {
          deviceId: remoteDevice.id,
          harness: 'mock',
          title: 'GUI Task',
          computerUse: true,
        },
      })
      expect(okCreate.statusCode).toBe(200)
      const conv = okCreate.json() as { id: string; computerUse?: boolean }
      expect(conv.computerUse).toBe(true)

      const patchOff = await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conv.id}`,
        headers: alice.headers,
        payload: { computerUse: false },
      })
      expect(patchOff.statusCode).toBe(200)
      expect(patchOff.json().computerUse).toBeUndefined()

      const patchOn = await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conv.id}`,
        headers: alice.headers,
        payload: { computerUse: true },
      })
      expect(patchOn.statusCode).toBe(200)
      expect(patchOn.json().computerUse).toBe(true)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('serves desktop MCP tools under a run-scoped grant, respects planMode, audits without leaking text, and revokes cleanly', async () => {
    const db = await createTestDb()
    const computerUse = createComputerUseRegistry()
    const app = buildApp(db, { computerUse })
    await app.ready()
    try {
      const alice = await signupUser(app, {
        email: 'cu-mcp@example.com',
        name: 'Alice',
        orgName: 'MCP Org',
      })
      const remoteRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: alice.headers,
        payload: {
          name: 'Remote GUI',
          kind: 'open-terminal',
          baseUrl: fakeDesktop.baseUrl,
          token: 'desk-secret-token',
        },
      })
      const remoteDevice = remoteRes.json() as { id: string }
      for (const id of ['conv-test-1', 'conv-plan']) {
        await seedConversation(db, id, alice.org.id, alice.user.id, remoteDevice.id)
      }

      // Missing token -> 401
      const noAuth = await app.inject({
        method: 'POST',
        url: '/api/computer-use/mcp',
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      })
      expect(noAuth.statusCode).toBe(401)

      const grant = computerUse.issueGrant({
        runId: 'run-test',
        orgId: alice.org.id,
        userId: alice.user.id,
        deviceId: remoteDevice.id,
        conversationId: 'conv-test-1',
        planMode: false,
      })

      // Acting fails closed without a run stream to ask through, so this
      // suite stubs the host the chat routes would bind and allows the run
      // the moment the card appears. The gate's own behaviour — denial,
      // timeout, cancel, toggles — lives in computer-use-approvals.test.ts.
      grant.bindHost({
        onRequest: (event) => {
          computerUse.answerApproval({
            orgId: alice.org.id,
            conversationId: 'conv-test-1',
            runId: 'run-test',
            requestId: event.id,
            optionId: 'allow-run',
          })
        },
        onResolve: () => {},
      })

      const authHeaders = { authorization: `Bearer ${grant.token}` }

      const initRes = await app.inject({
        method: 'POST',
        url: '/api/computer-use/mcp',
        headers: authHeaders,
        payload: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      })
      expect(initRes.statusCode).toBe(200)
      expect(initRes.json().result.serverInfo.name).toBe('overseeker-desktop')

      const listRes = await app.inject({
        method: 'POST',
        url: '/api/computer-use/mcp',
        headers: authHeaders,
        payload: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      })
      expect(listRes.statusCode).toBe(200)
      const toolNames = (listRes.json().result.tools as Array<{ name: string }>).map((t) => t.name)
      expect(toolNames).toEqual(
        expect.arrayContaining([
          'desktop_status',
          'desktop_screenshot',
          'desktop_click',
          'desktop_type',
          'desktop_key',
          'desktop_scroll',
        ]),
      )

      // Screenshot call
      const shotRes = await app.inject({
        method: 'POST',
        url: '/api/computer-use/mcp',
        headers: authHeaders,
        payload: {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'desktop_screenshot', arguments: {} },
        },
      })
      expect(shotRes.statusCode).toBe(200)
      const shotContent = shotRes.json().result.content as Array<{ type: string; mimeType?: string; data?: string }>
      expect(shotContent.some((c) => c.type === 'image' && c.mimeType === 'image/png' && c.data === PNG_1X1.toString('base64'))).toBe(true)

      // Click + Type calls
      const clickRes = await app.inject({
        method: 'POST',
        url: '/api/computer-use/mcp',
        headers: authHeaders,
        payload: {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'desktop_click', arguments: { x: 200, y: 150, double: true } },
        },
      })
      expect(clickRes.statusCode).toBe(200)
      expect(clickRes.json().result.isError).toBeUndefined()

      const secretPhrase = 'SUPER_SECRET_PASSWORD_123'
      const typeRes = await app.inject({
        method: 'POST',
        url: '/api/computer-use/mcp',
        headers: authHeaders,
        payload: {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'desktop_type', arguments: { text: secretPhrase } },
        },
      })
      expect(typeRes.statusCode).toBe(200)
      expect(fakeDesktop.actions).toEqual(
        expect.arrayContaining([
          { actions: [{ action: 'double_click', x: 200, y: 150 }] },
          { actions: [{ action: 'type', text: secretPhrase }] },
        ]),
      )

      // Audit logs record desktop_access without leaking typed text
      const auditRows = await db.all<{ action: string; metadata_json: string }>(
        `SELECT action, metadata_json FROM audit_events WHERE org_id = $1 AND action = 'device.desktop_access'`,
        [alice.org.id],
      )
      expect(auditRows.length).toBeGreaterThanOrEqual(3)
      expect(auditRows.every((r) => !r.metadata_json.includes(secretPhrase))).toBe(true)

      // Plan mode blocks mutating tools but allows screenshots
      const planGrant = computerUse.issueGrant({
        runId: 'run-test',
        orgId: alice.org.id,
        userId: alice.user.id,
        deviceId: remoteDevice.id,
        conversationId: 'conv-plan',
        planMode: true,
      })
      const planClick = await app.inject({
        method: 'POST',
        url: '/api/computer-use/mcp',
        headers: { authorization: `Bearer ${planGrant.token}` },
        payload: {
          jsonrpc: '2.0',
          id: 6,
          method: 'tools/call',
          params: { name: 'desktop_click', arguments: { x: 10, y: 10 } },
        },
      })
      expect(planClick.statusCode).toBe(200)
      expect(planClick.json().result.isError).toBe(true)
      planGrant.revoke()

      // Revoking immediately rejects further calls
      grant.revoke()
      const afterRevoke = await app.inject({
        method: 'POST',
        url: '/api/computer-use/mcp',
        headers: authHeaders,
        payload: { jsonrpc: '2.0', id: 7, method: 'tools/list' },
      })
      expect(afterRevoke.statusCode).toBe(401)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('enforces live membership/governance checks, authenticates DELETE revocation, and revokes on device disconnect/delete (NEW-6)', async () => {
    const db = await createTestDb()
    const computerUse = createComputerUseRegistry()
    const app = buildApp(db, { computerUse })
    await app.ready()
    try {
      const alice = await signupUser(app, {
        email: 'cu-live@example.com',
        name: 'Alice',
        orgName: 'Live Org',
      })
      const remoteRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: alice.headers,
        payload: {
          name: 'Remote GUI 2',
          kind: 'open-terminal',
          baseUrl: fakeDesktop.baseUrl,
          token: 'desk-secret-token',
        },
      })
      const remoteDevice = remoteRes.json() as { id: string }
      for (const id of ['conv-del', 'conv-disc', 'conv-gov', 'conv-mem', 'conv-u', 'conv-o']) {
        await seedConversation(db, id, alice.org.id, alice.user.id, remoteDevice.id)
      }

      // DELETE /api/computer-use/mcp requires valid Bearer token and revokes the grant
      const unauthDel = await app.inject({ method: 'DELETE', url: '/api/computer-use/mcp' })
      expect(unauthDel.statusCode).toBe(401)

      const delGrant = computerUse.issueGrant({
        runId: 'run-test',
        orgId: alice.org.id,
        userId: alice.user.id,
        deviceId: remoteDevice.id,
        conversationId: 'conv-del',
        planMode: false,
      })
      const authDel = await app.inject({
        method: 'DELETE',
        url: '/api/computer-use/mcp',
        headers: { authorization: `Bearer ${delGrant.token}` },
      })
      expect(authDel.statusCode).toBe(204)
      expect(computerUse.resolveGrant(delGrant.token)).toBeNull()

      // Device disconnect revokes grants targeting that device
      const discGrant = computerUse.issueGrant({
        runId: 'run-test',
        orgId: alice.org.id,
        userId: alice.user.id,
        deviceId: remoteDevice.id,
        conversationId: 'conv-disc',
        planMode: false,
      })
      const discRes = await app.inject({
        method: 'POST',
        url: `/api/devices/${remoteDevice.id}/disconnect`,
        headers: alice.headers,
      })
      expect(discRes.statusCode).toBe(200)
      expect(computerUse.resolveGrant(discGrant.token)).toBeNull()

      // Reconnect device for governance & membership live checks
      await app.inject({
        method: 'POST',
        url: `/api/devices/${remoteDevice.id}/reconnect`,
        headers: alice.headers,
      })

      // Live governance check inside tools/call revokes grant when policy flipped directly in DB
      const govGrant = computerUse.issueGrant({
        runId: 'run-test',
        orgId: alice.org.id,
        userId: alice.user.id,
        deviceId: remoteDevice.id,
        conversationId: 'conv-gov',
        planMode: false,
      })
      await db.run(
        `INSERT INTO org_governance_policies (org_id, allow_computer_use, updated_at)
         VALUES ($1, 0, $2)
         ON CONFLICT (org_id) DO UPDATE SET allow_computer_use = 0`,
        [alice.org.id, new Date().toISOString()],
      )
      const blockedByGov = await app.inject({
        method: 'POST',
        url: '/api/computer-use/mcp',
        headers: { authorization: `Bearer ${govGrant.token}` },
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'desktop_status', arguments: {} },
        },
      })
      expect(blockedByGov.statusCode).toBe(200)
      expect(blockedByGov.json().result.isError).toBe(true)
      expect(computerUse.resolveGrant(govGrant.token)).toBeNull()

      // Restore governance & test live membership check on tools/call
      await db.run(
        `UPDATE org_governance_policies SET allow_computer_use = 1 WHERE org_id = $1`,
        [alice.org.id],
      )
      const memberGrant = computerUse.issueGrant({
        runId: 'run-test',
        orgId: alice.org.id,
        userId: alice.user.id,
        deviceId: remoteDevice.id,
        conversationId: 'conv-mem',
        planMode: false,
      })
      await db.run('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [
        alice.org.id,
        alice.user.id,
      ])
      const blockedByMembership = await app.inject({
        method: 'POST',
        url: '/api/computer-use/mcp',
        headers: { authorization: `Bearer ${memberGrant.token}` },
        payload: {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'desktop_status', arguments: {} },
        },
      })
      expect(blockedByMembership.statusCode).toBe(200)
      expect(blockedByMembership.json().result.isError).toBe(true)
      expect(computerUse.resolveGrant(memberGrant.token)).toBeNull()

      // Module-level revocation helpers revoke across live registries
      const uGrant = computerUse.issueGrant({
        runId: 'run-test',
        orgId: alice.org.id,
        userId: alice.user.id,
        deviceId: remoteDevice.id,
        conversationId: 'conv-u',
        planMode: false,
      })
      expect(revokeComputerUseGrantsForUser(alice.org.id, alice.user.id)).toBe(1)
      expect(computerUse.resolveGrant(uGrant.token)).toBeNull()

      const oGrant = computerUse.issueGrant({
        runId: 'run-test',
        orgId: alice.org.id,
        userId: alice.user.id,
        deviceId: remoteDevice.id,
        conversationId: 'conv-o',
        planMode: false,
      })
      expect(revokeComputerUseGrantsForOrg(alice.org.id)).toBe(1)
      expect(computerUse.resolveGrant(oGrant.token)).toBeNull()
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('resolveHubOrigin uses validated PUBLIC_URL and falls back to 127.0.0.1:8787 (NEW-11)', () => {
    expect(resolveHubOrigin({})).toBe('http://127.0.0.1:8787')
    expect(resolveHubOrigin({ PORT: '9000' })).toBe('http://127.0.0.1:9000')
    expect(resolveHubOrigin({ PORT: '9000', TLS_ENABLED: '1' })).toBe('https://127.0.0.1:9000')
    expect(resolveHubOrigin({ PUBLIC_URL: 'https://hub.example.com/app/' })).toBe(
      'https://hub.example.com',
    )
    // Invalid or non-http(s) PUBLIC_URL falls back safely
    expect(resolveHubOrigin({ PUBLIC_URL: 'javascript:alert(1)' })).toBe('http://127.0.0.1:8787')
  })
})
