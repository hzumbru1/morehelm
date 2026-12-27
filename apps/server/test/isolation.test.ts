/**
 * Per-user isolation tests (schema v25).
 *
 * Covers user-vs-user isolation inside a single org (alongside the
 * cross-org isolation suites). A second member of the SAME org:
 *   (a) cannot see, read, or use another member's device on any surface
 *       (list, files, git, browser, desktop, health, providers,
 *       conversation create, terminal handshake) — 404 throughout;
 *   (b) cannot list, read, or prompt another member's conversations;
 *   (c) CAN view a conversation shared with them, but cannot prompt on
 *       the owner's device (403 with the fork instruction) — forking
 *       onto their own device is how they continue it;
 *   (d) as org admin can DISCONNECT another's device but gets 404 on
 *       use and on PATCH, and cannot reconnect it (owner only);
 *   (e) device use writes audit events carrying actor + device + owner;
 *   (f) session revocation kills exactly the revoked session.
 * Plus the v25 owner backfill (pairing creator → audit actor → org
 * owner) proven by re-running the migration over hand-seeded rows.
 *
 * Run from `apps/server`: npx vitest run test/isolation.test.ts
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import WebSocket from 'ws'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Conversation, Device, Project, RichArtifactSummary } from '@morehelm/shared'
import type { Db } from '../src/db.js'
import { migrate, newId, nowIso } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { insertMessage } from '../src/routes/conversations.js'
import { fireScheduledTask, type ScheduledTaskRow } from '../src/scheduled-tasks.js'
import { RunRegistry } from '../src/runs.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { ALLOW_MOCK_HARNESS_ENV } from '../src/harness.js'
import { MOCK_PERMISSION_ID } from '../src/acp/mock.js'

const FAKE_OT_TOKEN = 'fake-ot-token-for-isolation-tests'
const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('fake-png', 'utf8'),
])

/* ------------------------------------------------------------------------- */
/* Fake Open Terminal (HTTP only — the terminal leg is asserted at the       */
/* handshake, before any upstream socket matters)                            */
/* ------------------------------------------------------------------------- */

async function startFakeOpenTerminal(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const sendJson = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.headers.authorization !== `Bearer ${FAKE_OT_TOKEN}`) {
      sendJson(401, { error: 'unauthorized' })
      return
    }
    if (url.pathname === '/files/list') {
      sendJson(200, {
        dir: '/fake',
        entries: [{ name: 'hello.txt', size: 22, type: 'file' }],
      })
      return
    }
    if (url.pathname === '/files/read') {
      sendJson(200, { path: url.searchParams.get('path') ?? '', content: 'hello from fake device' })
      return
    }
    if (url.pathname === '/browser/sessions' && req.method === 'POST') {
      sendJson(200, { id: 'tab-1', token: 'tab-token', url: '', title: 'Fake tab' })
      return
    }
    if (url.pathname.startsWith('/browser/sessions/') && req.method === 'DELETE') {
      sendJson(200, { ok: true })
      return
    }
    if (url.pathname === '/desktop') {
      sendJson(200, { width: 1280, height: 800, transport: 'vnc', platform: 'linux' })
      return
    }
    if (url.pathname === '/desktop/screenshot' || url.pathname.startsWith('/desktop/action')) {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(PNG_BYTES)
      return
    }
    if (url.pathname === '/agents') {
      sendJson(200, {})
      return
    }
    sendJson(404, { error: 'not found' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

interface TestUser {
  id: string
  email: string
  orgId: string
  cookie: string
}

interface SessionUserBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string; slug: string }
  role: string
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
    payload: { email, name, password: 'password12345' },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, email, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function login(app: FastifyInstance, email: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: 'password12345' },
  })
  expect(res.statusCode).toBe(200)
  return sessionCookie(res)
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

async function addDevice(
  app: FastifyInstance,
  user: TestUser,
  input: Record<string, unknown>,
): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload: input,
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Device
}

async function status(
  app: FastifyInstance,
  user: TestUser | null,
  method: string,
  url: string,
  payload?: Record<string, unknown>,
): Promise<number> {
  const res = await app.inject({
    method: method as never,
    url,
    headers: user ? { cookie: user.cookie } : {},
    payload,
  })
  return res.statusCode
}

/**
 * WebSocket handshake against a listening app: resolves 101 when the
 * upgrade is accepted, or the HTTP status the handshake was rejected
 * with (parsed from the ws client's error, like remote.test.ts).
 */
function terminalHandshake(port: number, deviceId: string, cookie?: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/terminals/${encodeURIComponent(deviceId)}`,
      cookie ? { headers: { cookie } } : {},
    )
    const timer = setTimeout(() => {
      ws.terminate()
      reject(new Error('terminal handshake timed out'))
    }, 5000)
    ws.once('open', () => {
      clearTimeout(timer)
      ws.close()
      resolve(101)
    })
    ws.once('error', (err: Error) => {
      clearTimeout(timer)
      const match = /(\d{3})/.exec(err.message)
      resolve(match ? Number(match[1]) : 0)
    })
  })
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/* ------------------------------------------------------------------------- */
/* Suite                                                                     */
/* ------------------------------------------------------------------------- */

describe('per-user isolation (v25)', () => {
  let db: Db
  let app: FastifyInstance
  let fake: { baseUrl: string; close: () => Promise<void> }
  let alice: TestUser // org owner
  let bob: TestUser // plain member of alice's org
  let carol: TestUser // admin of alice's org
  let otDevice: Device // alice's open-terminal device (backed by the fake)
  let aliceLocal: Device
  let bobLocal: Device

  beforeEach(async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = '42'.repeat(32)
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    process.env[ALLOW_MOCK_HARNESS_ENV] = '1'
    resetRateLimits()
    db = await createTestDb()
    app = buildApp(db)
    await app.ready()
    fake = await startFakeOpenTerminal()

    alice = await registerUser(app, 'alice@example.com', 'Alice')
    bob = await registerUser(app, 'bob@example.com', 'Bob')
    await joinOrg(db, bob, alice.orgId, 'member')
    bob = { ...bob, orgId: alice.orgId, cookie: await login(app, 'bob@example.com') }
    carol = await registerUser(app, 'carol@example.com', 'Carol')
    await joinOrg(db, carol, alice.orgId, 'admin')
    carol = { ...carol, orgId: alice.orgId, cookie: await login(app, 'carol@example.com') }

    otDevice = await addDevice(app, alice, {
      name: 'alice-ot',
      kind: 'open-terminal',
      baseUrl: fake.baseUrl,
      token: FAKE_OT_TOKEN,
    })
    aliceLocal = await addDevice(app, alice, { name: 'alice-mac', kind: 'local' })
    bobLocal = await addDevice(app, bob, { name: 'bob-mac', kind: 'local' })
  })

  afterEach(async () => {
    await fake.close()
    await app.close()
    await db.close()
    delete process.env[ALLOW_MOCK_HARNESS_ENV]
  })

  it("(a) a same-org member cannot see or use another member's device on any surface", async () => {
    // Device list: bob's list holds only his own device.
    const bobList = await app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { cookie: bob.cookie },
    })
    const bobDevices = bobList.json() as Device[]
    expect(bobDevices.map((d) => d.id)).toEqual([bobLocal.id])
    // Carol (admin) sees alice's device in the list, but only the
    // limited summary shape — no connection settings, no token flag.
    const carolList = await app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { cookie: carol.cookie },
    })
    const carolsView = (carolList.json() as Device[]).find((d) => d.id === otDevice.id)
    expect(carolsView?.name).toBe('alice-ot')
    expect(carolsView?.ownerUserId).toBe(alice.id)
    expect(carolsView).not.toHaveProperty('config')
    expect(carolsView).not.toHaveProperty('hasToken')

    // Every device-use surface 404s for bob (and for the admin carol).
    for (const user of [bob, carol]) {
      expect(await status(app, user, 'GET', `/api/devices/${otDevice.id}/files`)).toBe(404)
      expect(
        await status(app, user, 'GET', `/api/devices/${otDevice.id}/files/content?path=/fake/hello.txt`),
      ).toBe(404)
      expect(await status(app, user, 'GET', `/api/devices/${otDevice.id}/git`)).toBe(404)
      expect(
        await status(app, user, 'POST', `/api/devices/${otDevice.id}/browser/sessions`, {}),
      ).toBe(404)
      expect(await status(app, user, 'GET', `/api/devices/${otDevice.id}/desktop/status`)).toBe(404)
      expect(await status(app, user, 'GET', `/api/devices/${otDevice.id}/desktop/screenshot`)).toBe(
        404,
      )
      expect(await status(app, user, 'GET', `/api/devices/${otDevice.id}/health`)).toBe(404)
      expect(await status(app, user, 'GET', `/api/devices/${otDevice.id}/providers`)).toBe(404)
      expect(await status(app, user, 'GET', `/api/devices/${otDevice.id}/mcp`)).toBe(404)
      expect(await status(app, user, 'GET', `/api/devices/${otDevice.id}/local-providers`)).toBe(
        404,
      )
      // A conversation on alice's device is refused at creation.
      expect(
        await status(app, user, 'POST', '/api/conversations', {
          deviceId: otDevice.id,
          harness: 'mock',
        }),
      ).toBe(404)
      // A scheduled task targeting alice's device is refused too.
      expect(
        await status(app, user, 'POST', '/api/scheduled-tasks', {
          name: 'nope',
          prompt: 'hi',
          cron: '0 9 * * *',
          timezone: 'UTC',
          harness: 'mock',
          deviceId: otDevice.id,
        }),
      ).toBe(404)
    }

    // The owner herself uses every surface fine.
    expect(await status(app, alice, 'GET', `/api/devices/${otDevice.id}/files`)).toBe(200)
    const content = await app.inject({
      method: 'GET',
      url: `/api/devices/${otDevice.id}/files/content?path=/fake/hello.txt`,
      headers: { cookie: alice.cookie },
    })
    expect(content.statusCode).toBe(200)
    expect(content.json()).toMatchObject({ content: 'hello from fake device' })
    expect(await status(app, alice, 'POST', `/api/devices/${otDevice.id}/browser/sessions`, {})).toBe(200)
    expect(await status(app, alice, 'GET', `/api/devices/${otDevice.id}/desktop/status`)).toBe(200)
    expect(await status(app, alice, 'GET', `/api/devices/${otDevice.id}/desktop/screenshot`)).toBe(200)
    expect(await status(app, alice, 'GET', `/api/devices/${otDevice.id}/health`)).toBe(200)
  })

  it('(a2) the terminal handshake rejects a non-owner before the upgrade', async () => {
    await app.listen({ port: 0, host: '127.0.0.1' })
    const { port } = app.server.address() as AddressInfo
    try {
      expect(await terminalHandshake(port, otDevice.id, bob.cookie)).toBe(404)
      expect(await terminalHandshake(port, otDevice.id)).toBe(401)
      // Alice's handshake is accepted (101); the upstream shell leg then
      // fails against the HTTP-only fake, which is fine — authorization
      // is what is being proven here.
      expect(await terminalHandshake(port, otDevice.id, alice.cookie)).toBe(101)
    } finally {
      // The app is closed in afterEach; nothing extra to release.
    }
  })

  it('(b)+(c) conversations are private by default; sharing is view-only; forking continues', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: aliceLocal.id, harness: 'mock', title: 'Alice chat' },
    })
    expect(created.statusCode).toBe(200)
    const conversation = created.json() as Conversation

    const prompt = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'alice seed message' },
    })
    expect(prompt.statusCode).toBe(202)
    // The mock harness pauses on a permission request; the creator
    // answers it, then the assistant message lands.
    const answer = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/permissions/${MOCK_PERMISSION_ID}`,
      headers: { cookie: alice.cookie },
      payload: { optionId: 'allow' },
    })
    expect(answer.statusCode).toBe(200)
    await waitFor(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/conversations/${conversation.id}/messages`,
        headers: { cookie: alice.cookie },
      })
      return (res.json() as unknown[]).length >= 2
    })

    // (b) Bob cannot list, read, or prompt it.
    const bobList = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      headers: { cookie: bob.cookie },
    })
    expect((bobList.json() as Conversation[]).map((c) => c.id)).not.toContain(conversation.id)
    expect(await status(app, bob, 'GET', `/api/conversations/${conversation.id}`)).toBe(404)
    expect(await status(app, bob, 'GET', `/api/conversations/${conversation.id}/messages`)).toBe(404)
    expect(
      await status(app, bob, 'POST', `/api/conversations/${conversation.id}/prompt`, {
        text: 'intrusion',
      }),
    ).toBe(404)

    // An artifact alice files into the conversation is invisible to bob.
    const artifact = await app.inject({
      method: 'POST',
      url: '/api/artifacts',
      headers: { cookie: alice.cookie },
      payload: {
        kind: 'document',
        title: 'Secret doc',
        content: '# Secret',
        conversationId: conversation.id,
      },
    })
    expect(artifact.statusCode).toBe(200)
    const artifactId = (artifact.json() as { id: string }).id
    const bobArtifacts = await app.inject({
      method: 'GET',
      url: '/api/artifacts',
      headers: { cookie: bob.cookie },
    })
    expect((bobArtifacts.json() as { id: string }[]).map((a) => a.id)).not.toContain(artifactId)
    expect(await status(app, bob, 'GET', `/api/artifacts/${artifactId}`)).toBe(404)
    expect(await status(app, bob, 'GET', `/api/artifacts/${artifactId}/export`)).toBe(404)

    // Alice shares with bob: view-only now works.
    const share = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/share`,
      headers: { cookie: alice.cookie },
      payload: { userId: bob.id },
    })
    expect(share.statusCode).toBe(200)
    expect(share.json()).toMatchObject({ sharedWithUserIds: [bob.id] })

    const bobView = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversation.id}`,
      headers: { cookie: bob.cookie },
    })
    expect(bobView.statusCode).toBe(200)
    expect((bobView.json() as Conversation).sharedWithMe).toBe(true)
    expect(await status(app, bob, 'GET', `/api/conversations/${conversation.id}/messages`)).toBe(200)
    expect(await status(app, bob, 'GET', `/api/artifacts/${artifactId}`)).toBe(200)
    expect(await status(app, bob, 'GET', `/api/artifacts/${artifactId}/export`)).toBe(200)

    // (c) …but bob cannot prompt on alice's device, nor write anything.
    const bobPrompt = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/prompt`,
      headers: { cookie: bob.cookie },
      payload: { text: 'continue this' },
    })
    expect(bobPrompt.statusCode).toBe(403)
    expect((bobPrompt.json() as { error: string }).error).toContain('fork')
    expect(
      await status(app, bob, 'PATCH', `/api/conversations/${conversation.id}`, { planMode: true }),
    ).toBe(403)
    expect(await status(app, bob, 'PATCH', `/api/artifacts/${artifactId}`, { title: 'Hijack' })).toBe(403)

    // Forking onto bob's OWN device is how he continues it.
    const fork = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/fork`,
      headers: { cookie: bob.cookie },
      payload: { deviceId: bobLocal.id },
    })
    expect(fork.statusCode).toBe(200)
    const forked = fork.json() as Conversation
    expect(forked.userId).toBe(bob.id)
    expect(forked.deviceId).toBe(bobLocal.id)
    const forkMessages = await app.inject({
      method: 'GET',
      url: `/api/conversations/${forked.id}/messages`,
      headers: { cookie: bob.cookie },
    })
    expect(
      (forkMessages.json() as { content: string }[]).map((m) => m.content),
    ).toContain('alice seed message')
    expect(
      await status(app, bob, 'POST', `/api/conversations/${forked.id}/prompt`, {
        text: 'bob continues',
      }),
    ).toBe(202)
    // …and the forked run completes for bob on his own device.
    const forkAnswer = await app.inject({
      method: 'POST',
      url: `/api/conversations/${forked.id}/permissions/${MOCK_PERMISSION_ID}`,
      headers: { cookie: bob.cookie },
      payload: { optionId: 'allow' },
    })
    expect(forkAnswer.statusCode).toBe(200)
    await waitFor(async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/conversations/${forked.id}/messages`,
        headers: { cookie: bob.cookie },
      })
      return (res.json() as { role: string }[]).some((m) => m.role === 'assistant')
    })

    // Forking onto ALICE's device is refused (not his).
    expect(
      await status(app, bob, 'POST', `/api/conversations/${conversation.id}/fork`, {
        deviceId: aliceLocal.id,
      }),
    ).toBe(404)

    // Unshare: bob loses view access again.
    const unshare = await app.inject({
      method: 'DELETE',
      url: `/api/conversations/${conversation.id}/share/${bob.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(unshare.statusCode).toBe(200)
    expect(await status(app, bob, 'GET', `/api/conversations/${conversation.id}`)).toBe(404)
  })

  it('(d) an admin can disconnect another user’s device but cannot use, edit, or reconnect it', async () => {
    // Use: 404. Edit: 404.
    expect(await status(app, carol, 'GET', `/api/devices/${otDevice.id}/files`)).toBe(404)
    expect(
      await status(app, carol, 'PATCH', `/api/devices/${otDevice.id}`, { name: 'admin rename' }),
    ).toBe(404)
    expect(await status(app, carol, 'DELETE', `/api/devices/${otDevice.id}`)).toBe(404)
    // A plain member cannot disconnect someone else's device either.
    expect(await status(app, bob, 'POST', `/api/devices/${otDevice.id}/disconnect`)).toBe(404)

    // Disconnect: the admin kill switch works.
    const disconnect = await app.inject({
      method: 'POST',
      url: `/api/devices/${otDevice.id}/disconnect`,
      headers: { cookie: carol.cookie },
    })
    expect(disconnect.statusCode).toBe(200)
    expect((disconnect.json() as Device).disconnectedAt).toBeTruthy()

    // While severed, even the OWNER's traffic is refused (409), and new
    // conversations on the device are refused too.
    expect(await status(app, alice, 'GET', `/api/devices/${otDevice.id}/files`)).toBe(409)
    expect(
      await status(app, alice, 'POST', '/api/conversations', {
        deviceId: otDevice.id,
        harness: 'mock',
      }),
    ).toBe(409)

    // The admin cannot quietly restore it; only the owner reconnects.
    expect(await status(app, carol, 'POST', `/api/devices/${otDevice.id}/reconnect`)).toBe(404)
    const reconnect = await app.inject({
      method: 'POST',
      url: `/api/devices/${otDevice.id}/reconnect`,
      headers: { cookie: alice.cookie },
    })
    expect(reconnect.statusCode).toBe(200)
    expect((reconnect.json() as Device).disconnectedAt).toBeUndefined()
    expect(await status(app, alice, 'GET', `/api/devices/${otDevice.id}/files`)).toBe(200)

    // Both transitions are audited, with the right actors.
    const rows = await db.all<{ action: string; actor_user_id: string }>(
      `SELECT action, actor_user_id FROM audit_events
        WHERE org_id = $1 AND target_id = $2 AND action IN ('device.disconnect', 'device.reconnect')
        ORDER BY created_at ASC, ctid ASC`,
      [alice.orgId, otDevice.id],
    )
    expect(rows).toEqual([
      { action: 'device.disconnect', actor_user_id: carol.id },
      { action: 'device.reconnect', actor_user_id: alice.id },
    ])
  })

  it('(e) device use is audit-logged with actor, device, and owner', async () => {
    expect(await status(app, alice, 'GET', `/api/devices/${otDevice.id}/files`)).toBe(200)
    expect(
      await status(app, alice, 'GET', `/api/devices/${otDevice.id}/files/content?path=/fake/hello.txt`),
    ).toBe(200)
    expect(await status(app, alice, 'POST', `/api/devices/${otDevice.id}/browser/sessions`, {})).toBe(200)
    expect(await status(app, alice, 'GET', `/api/devices/${otDevice.id}/desktop/screenshot`)).toBe(200)

    const rows = await db.all<{
      action: string
      actor_user_id: string
      target_id: string
      metadata_json: string
    }>(
      `SELECT action, actor_user_id, target_id, metadata_json FROM audit_events
        WHERE org_id = $1 AND action LIKE 'device.%'
        ORDER BY action ASC`,
      [alice.orgId],
    )
    const byAction = new Map(rows.map((row) => [row.action, row]))
    for (const action of [
      'device.file_list',
      'device.file_read',
      'device.browser_start',
      'device.desktop_access',
    ]) {
      const row = byAction.get(action)
      expect(row, action).toBeTruthy()
      expect(row?.actor_user_id).toBe(alice.id)
      expect(row?.target_id).toBe(otDevice.id)
      const metadata = JSON.parse(row?.metadata_json ?? '{}') as Record<string, unknown>
      expect(metadata.deviceId).toBe(otDevice.id)
      expect(metadata.ownerUserId).toBe(alice.id)
    }

    // …and the events surface in the org audit log + CSV like the others.
    const log = await app.inject({
      method: 'GET',
      url: '/api/audit',
      headers: { cookie: alice.cookie },
    })
    expect(log.statusCode).toBe(200)
    const actions = (log.json() as { events: { action: string }[] }).events.map((e) => e.action)
    expect(actions).toContain('device.file_list')
    expect(actions).toContain('device.desktop_access')
    const csv = await app.inject({
      method: 'GET',
      url: '/api/audit/export.csv',
      headers: { cookie: alice.cookie },
    })
    expect(csv.statusCode).toBe(200)
    expect(csv.body).toContain('device.browser_start')
  })

  it('(f) session revoke kills exactly the revoked session', async () => {
    // Alice has three sessions: the registration one (A) plus two logins.
    const cookieB = await login(app, 'alice@example.com')
    const cookieC = await login(app, 'alice@example.com')

    const list = await app.inject({
      method: 'GET',
      url: '/api/account/sessions',
      headers: { cookie: alice.cookie },
    })
    expect(list.statusCode).toBe(200)
    const sessions = (
      list.json() as { sessions: { id: string; current: boolean; createdAt: string }[] }
    ).sessions
    expect(sessions).toHaveLength(3)
    expect(sessions.filter((s) => s.current)).toHaveLength(1)

    // Identify cookie B's session id: listed with B's cookie, B is current.
    const listAs = async (cookie: string): Promise<{ id: string; current: boolean }[]> => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/account/sessions',
        headers: { cookie },
      })
      expect(res.statusCode).toBe(200)
      return (res.json() as { sessions: { id: string; current: boolean }[] }).sessions
    }
    const idB = (await listAs(cookieB)).find((s) => s.current)?.id
    expect(idB).toBeTruthy()

    // Revoke exactly B's session: B's cookie dies immediately, alice's
    // current session and cookie C keep working.
    const revoke = await app.inject({
      method: 'DELETE',
      url: `/api/account/sessions/${idB}`,
      headers: { cookie: alice.cookie },
    })
    expect(revoke.statusCode).toBe(200)
    expect(revoke.json()).toMatchObject({ ok: true, current: false })
    expect(
      (await app.inject({ method: 'GET', url: '/api/devices', headers: { cookie: cookieB } }))
        .statusCode,
    ).toBe(401)
    expect(
      (await app.inject({ method: 'GET', url: '/api/devices', headers: { cookie: cookieC } }))
        .statusCode,
    ).toBe(200)
    expect(await status(app, alice, 'GET', '/api/devices')).toBe(200)
    expect(await listAs(alice.cookie)).toHaveLength(2)

    // Revoke-all-others: only the current session survives.
    const revokeOthers = await app.inject({
      method: 'POST',
      url: '/api/account/sessions/revoke-others',
      headers: { cookie: alice.cookie },
    })
    expect(revokeOthers.statusCode).toBe(200)
    expect(revokeOthers.json()).toMatchObject({ ok: true, revoked: 1 })
    for (const cookie of [cookieB, cookieC]) {
      const res = await app.inject({
        method: 'GET',
        url: '/api/devices',
        headers: { cookie },
      })
      expect(res.statusCode).toBe(401)
    }
    expect(await status(app, alice, 'GET', '/api/devices')).toBe(200)

    // Revoking the current session is a sign-out.
    const finalList = await app.inject({
      method: 'GET',
      url: '/api/account/sessions',
      headers: { cookie: alice.cookie },
    })
    const current = (finalList.json() as { sessions: { id: string; current: boolean }[] }).sessions
      .find((s) => s.current)
    const revokeCurrent = await app.inject({
      method: 'DELETE',
      url: `/api/account/sessions/${current?.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(revokeCurrent.statusCode).toBe(200)
    expect(revokeCurrent.json()).toMatchObject({ ok: true, current: true })
    expect(await status(app, alice, 'GET', '/api/devices')).toBe(401)
  })

  it('backfill: pairing creator beats audit actor beats org owner', async () => {
    const insertDevice = async (id: string): Promise<void> => {
      await db.run(
        `INSERT INTO devices (id, org_id, name, kind, status, capabilities_json, config_json, created_at)
         VALUES ($1, $2, $3, 'open-terminal', 'unknown', $4, NULL, $5)`,
        [id, alice.orgId, id, '{}', nowIso()],
      )
    }
    const fromPairing = newId()
    const fromAudit = newId()
    const fromFallback = newId()
    await insertDevice(fromPairing)
    await insertDevice(fromAudit)
    await insertDevice(fromFallback)
    await db.run(
      `INSERT INTO pairing_codes (id, org_id, code_hash, created_by, created_at, expires_at, device_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [newId(), alice.orgId, `hash-${fromPairing}`, bob.id, nowIso(), nowIso(), fromPairing],
    )
    await db.run(
      `INSERT INTO audit_events (id, org_id, actor_user_id, action, target_type, target_id, metadata_json, ip, created_at)
       VALUES ($1, $2, $3, 'device.create', 'device', $4, '{}', NULL, $5)`,
      [newId(), alice.orgId, carol.id, fromAudit, nowIso()],
    )

    await migrate(db)

    const owners = await db.all<{ id: string; owner_user_id: string | null }>(
      'SELECT id, owner_user_id FROM devices WHERE id = ANY($1)',
      [[fromPairing, fromAudit, fromFallback]],
    )
    const byId = new Map(owners.map((row) => [row.id, row.owner_user_id]))
    expect(byId.get(fromPairing)).toBe(bob.id)
    expect(byId.get(fromAudit)).toBe(carol.id)
    expect(byId.get(fromFallback)).toBe(alice.id)

    // Idempotent: a second migration changes nothing.
    await migrate(db)
    const again = await db.get<{ owner_user_id: string | null }>(
      'SELECT owner_user_id FROM devices WHERE id = $1',
      [fromPairing],
    )
    expect(again?.owner_user_id).toBe(bob.id)
  })

  it('project conversation lists and counts only include conversations visible to the caller', async () => {
    const projectRes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: alice.cookie },
      payload: { name: 'Shared Project' },
    })
    expect(projectRes.statusCode).toBe(200)
    const project = projectRes.json() as Project
    const shared = await app.inject({
      method: 'PUT',
      url: `/api/projects/${project.id}/sharing`,
      headers: { cookie: alice.cookie },
      payload: { workspace: 'use', people: [], groups: [] },
    })
    expect(shared.statusCode).toBe(200)

    const alicePrivateRes = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: {
        deviceId: aliceLocal.id,
        harness: 'mock',
        projectId: project.id,
        title: 'Alice Private Secret',
      },
    })
    expect(alicePrivateRes.statusCode).toBe(200)
    const alicePrivate = alicePrivateRes.json() as Conversation

    const aliceSharedRes = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: {
        deviceId: aliceLocal.id,
        harness: 'mock',
        projectId: project.id,
        title: 'Alice Shared Discussion',
      },
    })
    expect(aliceSharedRes.statusCode).toBe(200)
    const aliceShared = aliceSharedRes.json() as Conversation

    expect(
      await status(app, alice, 'POST', `/api/conversations/${aliceShared.id}/share`, {
        userId: bob.id,
      }),
    ).toBe(200)

    const bobOwnRes = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: bob.cookie },
      payload: {
        deviceId: bobLocal.id,
        harness: 'mock',
        projectId: project.id,
        title: 'Bob Own Thread',
      },
    })
    expect(bobOwnRes.statusCode).toBe(200)
    const bobOwn = bobOwnRes.json() as Conversation

    // Bob sees only his own conversation and the one shared with him — never Alice's private thread.
    const bobListRes = await app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}/conversations`,
      headers: { cookie: bob.cookie },
    })
    expect(bobListRes.statusCode).toBe(200)
    const bobIds = (bobListRes.json() as Conversation[]).map((c) => c.id)
    expect(bobIds).toContain(bobOwn.id)
    expect(bobIds).toContain(aliceShared.id)
    expect(bobIds).not.toContain(alicePrivate.id)

    // Carol (admin, no shares) sees zero conversations in the project.
    const carolListRes = await app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}/conversations`,
      headers: { cookie: carol.cookie },
    })
    expect(carolListRes.statusCode).toBe(200)
    expect(carolListRes.json() as Conversation[]).toHaveLength(0)

    // Project conversationCount reflects only conversations visible to each viewer.
    const bobProjectsRes = await app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie: bob.cookie },
    })
    expect((bobProjectsRes.json() as Project[])[0]?.conversationCount).toBe(2)

    const carolProjectRes = await app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}`,
      headers: { cookie: carol.cookie },
    })
    expect((carolProjectRes.json() as Project).conversationCount).toBe(0)
  })

  it('deleting a private conversation in a project does not expose its rich artifacts to the org', async () => {
    const projectRes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: alice.cookie },
      payload: { name: 'Roadmap Project' },
    })
    expect(projectRes.statusCode).toBe(200)
    const project = projectRes.json() as Project
    const shared = await app.inject({
      method: 'PUT',
      url: `/api/projects/${project.id}/sharing`,
      headers: { cookie: alice.cookie },
      payload: { workspace: 'use', people: [], groups: [] },
    })
    expect(shared.statusCode).toBe(200)

    // Control: a standalone project artifact created directly on the project MUST stay visible to the project's people.
    const standaloneRes = await app.inject({
      method: 'POST',
      url: '/api/artifacts',
      headers: { cookie: alice.cookie },
      payload: {
        kind: 'document',
        title: 'Org Project Spec',
        content: '# Shared org spec',
        projectId: project.id,
      },
    })
    expect(standaloneRes.statusCode).toBe(200)
    const standalone = standaloneRes.json() as RichArtifactSummary

    // Alice's private (unshared) conversation in that project produces a rich artifact.
    const convRes = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: {
        deviceId: aliceLocal.id,
        harness: 'mock',
        projectId: project.id,
        title: 'Private Salary Review',
      },
    })
    expect(convRes.statusCode).toBe(200)
    const conv = convRes.json() as Conversation

    await insertMessage(db, {
      conversationId: conv.id,
      role: 'assistant',
      content: '```document\n# Confidential Notes\nPrivate details.\n```',
    })
    const runArtifact = await db.get<{ id: string }>(
      'SELECT id FROM rich_artifacts WHERE conversation_id = $1',
      [conv.id],
    )
    expect(runArtifact).toBeTruthy()

    // Before deletion, Bob cannot see Alice's conversation artifact.
    expect(await status(app, bob, 'GET', `/api/artifacts/${runArtifact!.id}`)).toBe(404)

    // Alice deletes her private conversation.
    expect(await status(app, alice, 'DELETE', `/api/conversations/${conv.id}`)).toBe(200)

    // Alice still owns and sees her surviving artifact, while Bob still gets 404 and does not see it in lists.
    expect(await status(app, alice, 'GET', `/api/artifacts/${runArtifact!.id}`)).toBe(200)
    expect(await status(app, bob, 'GET', `/api/artifacts/${runArtifact!.id}`)).toBe(404)

    const bobArtifactsRes = await app.inject({
      method: 'GET',
      url: '/api/artifacts',
      headers: { cookie: bob.cookie },
    })
    expect(bobArtifactsRes.statusCode).toBe(200)
    const bobArtifactIds = (bobArtifactsRes.json() as RichArtifactSummary[]).map((a) => a.id)
    expect(bobArtifactIds).toContain(standalone.id)
    expect(bobArtifactIds).not.toContain(runArtifact!.id)
  })

  it('GET /api/usage?conversationId enforces per-user conversation visibility', async () => {
    const convRes = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: aliceLocal.id, harness: 'mock', title: 'Private Usage Thread' },
    })
    expect(convRes.statusCode).toBe(200)
    const conv = convRes.json() as Conversation

    await db.run(
      `INSERT INTO usage_events
         (id, org_id, conversation_id, user_id, device_id, input_tokens, output_tokens, created_at)
       VALUES ($1, $2, $3, $4, $5, 120, 45, $6)`,
      [newId(), alice.orgId, conv.id, alice.id, aliceLocal.id, nowIso()],
    )

    // Alice can read her conversation's usage; Bob and Carol get 404.
    const aliceUsage = await app.inject({
      method: 'GET',
      url: `/api/usage?conversationId=${conv.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(aliceUsage.statusCode).toBe(200)
    expect((aliceUsage.json() as { inputTokens: number }).inputTokens).toBe(120)

    expect(await status(app, bob, 'GET', `/api/usage?conversationId=${conv.id}`)).toBe(404)
    expect(await status(app, carol, 'GET', `/api/usage?conversationId=${conv.id}`)).toBe(404)

    // Once shared with Bob, Bob can read it; Carol still gets 404.
    expect(
      await status(app, alice, 'POST', `/api/conversations/${conv.id}/share`, { userId: bob.id }),
    ).toBe(200)
    expect(await status(app, bob, 'GET', `/api/usage?conversationId=${conv.id}`)).toBe(200)
    expect(await status(app, carol, 'GET', `/api/usage?conversationId=${conv.id}`)).toBe(404)
  })

  it('removing a member disables their scheduled tasks and fireScheduledTask refuses ex-members', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/scheduled-tasks',
      headers: { cookie: bob.cookie },
      payload: {
        name: 'Bob nightly job',
        prompt: 'summarize repo',
        deviceId: bobLocal.id,
        harness: 'mock',
        cron: '0 9 * * *',
        timezone: 'UTC',
        enabled: true,
      },
    })
    expect(createRes.statusCode).toBe(200)
    const created = createRes.json() as { id: string }

    // Alice removes Bob from the org.
    expect(await status(app, alice, 'DELETE', `/api/members/${bob.id}`)).toBe(200)

    // Bob's scheduled task is disabled and cleared from the schedule.
    const taskRow = await db.get<ScheduledTaskRow>(
      'SELECT * FROM scheduled_tasks WHERE id = $1',
      [created.id],
    )
    expect(taskRow).toBeTruthy()
    expect(taskRow!.enabled).toBe(0)
    expect(taskRow!.next_run_at).toBeNull()

    // Defense in depth: even if fireScheduledTask is invoked directly for an ex-member's task,
    // it fails without calling startRun.
    let startRunCalls = 0
    const result = await fireScheduledTask(
      db,
      {
        runs: new RunRegistry(),
        startRun: async () => {
          startRunCalls += 1
        },
      },
      taskRow!,
      'scheduled',
    )
    expect(startRunCalls).toBe(0)
    expect(result.run.status).toBe('failed')
    expect(result.run.error).toMatch(/member/i)
  })

  it('pairing codes cannot be claimed after the minter is removed from the org', async () => {
    // Case 1: member mints a pairing code, then is removed via DELETE /api/members/:userId.
    const mint1 = await app.inject({
      method: 'POST',
      url: '/api/devices/pairing-codes',
      headers: { cookie: bob.cookie },
    })
    expect(mint1.statusCode).toBe(200)
    const code1 = (mint1.json() as { code: string }).code

    expect(await status(app, alice, 'DELETE', `/api/members/${bob.id}`)).toBe(200)

    const claimAfterRemove = await app.inject({
      method: 'POST',
      url: '/api/pair/claim',
      payload: { code: code1, name: 'bob-node', baseUrl: fake.baseUrl, token: FAKE_OT_TOKEN },
    })
    expect(claimAfterRemove.statusCode).toBe(400)

    // Case 2 (defense in depth): even if a pairing code row survives after membership is gone,
    // /api/pair/claim verifies membership inside the claim transaction and refuses with 403.
    const mint2 = await app.inject({
      method: 'POST',
      url: '/api/devices/pairing-codes',
      headers: { cookie: carol.cookie },
    })
    expect(mint2.statusCode).toBe(200)
    const code2 = (mint2.json() as { code: string }).code

    await db.run('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [
      alice.orgId,
      carol.id,
    ])

    const claimWithoutMembership = await app.inject({
      method: 'POST',
      url: '/api/pair/claim',
      payload: { code: code2, name: 'carol-node', baseUrl: fake.baseUrl, token: FAKE_OT_TOKEN },
    })
    expect(claimWithoutMembership.statusCode).toBe(403)
  })
})
