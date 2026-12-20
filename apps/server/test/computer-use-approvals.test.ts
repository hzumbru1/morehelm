/**
 * Hub-enforced computer-use approvals.
 *
 * The claim under test is narrow and worth stating: a desktop action
 * nobody allowed never reaches the device. So most of these tests end by
 * looking at what the fake desktop actually received, which is usually
 * nothing, rather than trusting an error message. The gate's endings get
 * driven through the real routes that cause them — the conversation
 * toggle, device disconnect, governance, cancel — because a state machine
 * that's only ever poked directly can't prove those callers reach it.
 *
 * The integration half runs real mock runs and captures the grant the chat
 * routes issue, which is the only way to see the card where a person would:
 * in the owner's stream with the typed text in view, in a sharee's without
 * it, in Mission Control, and in a notification whose buttons answer it.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { StreamEvent } from '@overseeker/shared'
import { fileURLToPath } from 'node:url'
import { AcpHarness, hubDesktopAllowOnceOption, isPlanModeToolAllowed } from '../src/acp/acp.js'
import { buildApp } from '../src/app.js'
import {
  createComputerUseRegistry,
  type ComputerUseApprovalRequestEvent,
  type ComputerUseApprovalResolvedEvent,
  type ComputerUseRegistry,
  type IssuedComputerUseGrant,
} from '../src/computer-use.js'
import type { Db } from '../src/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { registerComputerUseRoutes } from '../src/routes/computer-use.js'
import { createTestDb } from './helpers/db.js'

const SECRET = 'typed-approval-secret-7f3a'
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function waitFor<T>(get: () => T | undefined | null | Promise<T | undefined | null>, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await get()
    if (value !== undefined && value !== null && value !== false) return value as T
    if (Date.now() > deadline) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 10))
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

interface User {
  id: string
  orgId: string
  cookie: string
}

describe('hub computer-use approvals', () => {
  let db: Db
  let app: FastifyInstance
  let desktop: Server
  let baseUrl = ''
  let hubUrl = ''
  let alice: User
  let bob: User
  let deviceId = ''
  const actions: unknown[] = []
  let screenshots = 0
  const captured: { conversationId: string; runId: string; grant: IssuedComputerUseGrant }[] = []
  let registry: ComputerUseRegistry
  let seq = 0

  async function register(email: string, name: string): Promise<User> {
    resetRateLimits()
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, name, password: 'Password123!', orgName: `${name} Corp` },
    })
    expect(res.statusCode, res.body).toBe(200)
    const body = res.json() as { user: { id: string }; org: { id: string } }
    return { id: body.user.id, orgId: body.org.id, cookie: cookieOf(res) }
  }

  async function addDevice(name: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: { name, kind: 'open-terminal', baseUrl, token: 'desk-token' },
    })
    expect(res.statusCode, res.body).toBe(200)
    return (res.json() as { id: string }).id
  }

  /** A conversation row plus a grant whose host this test answers through. */
  async function gatedGrant(dev = deviceId) {
    seq += 1
    const conversationId = `conv-gate-${seq}`
    const runId = `run-gate-${seq}`
    const now = new Date().toISOString()
    await db.run(
      `INSERT INTO conversations (id, org_id, user_id, device_id, harness, computer_use, plan_mode, title, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'mock',1,0,$5,$6,$6)`,
      [conversationId, alice.orgId, alice.id, dev, conversationId, now],
    )
    const grant = registry.issueGrant({
      orgId: alice.orgId,
      userId: alice.id,
      deviceId: dev,
      conversationId,
      runId,
      planMode: false,
    })
    const requests: ComputerUseApprovalRequestEvent[] = []
    const resolved: ComputerUseApprovalResolvedEvent[] = []
    grant.bindHost({
      onRequest: (e) => requests.push(e),
      onResolve: (e) => resolved.push(e),
    })
    const answer = (optionId: string, requestId = requests.at(-1)?.id ?? '') =>
      registry.answerApproval({ orgId: alice.orgId, conversationId, runId, requestId, optionId })
    return { conversationId, runId, grant, requests, resolved, answer }
  }

  const call = (token: string, name: string, args: unknown = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/computer-use/mcp',
      headers: { authorization: `Bearer ${token}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    })
  const resultText = (res: { json: () => any }) => JSON.stringify(res.json().result)

  async function openEvents(user: User, conversationId: string) {
    const controller = new AbortController()
    const response = await fetch(`${hubUrl}/api/conversations/${conversationId}/events`, {
      headers: { cookie: user.cookie, accept: 'text/event-stream' },
      signal: controller.signal,
    })
    expect(response.status).toBe(200)
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    const events: StreamEvent[] = []
    let raw = ''
    let buffer = ''
    const done = (async () => {
      try {
        for (;;) {
          const { value, done: ended } = await reader.read()
          if (ended) break
          const text = decoder.decode(value, { stream: true })
          raw += text
          buffer += text
          let boundary: number
          while ((boundary = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + 2)
            for (const line of block.split('\n')) {
              if (line.startsWith('data:')) events.push(JSON.parse(line.slice(5).trim()))
            }
          }
        }
      } catch {
        /* aborted */
      }
    })()
    return { events, done, raw: () => raw, close: () => controller.abort() }
  }

  /** A real mock run on a computer-use conversation, parked on its own card. */
  async function liveRun(title: string) {
    const conv = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId, harness: 'mock', title, computerUse: true },
    })
    expect(conv.statusCode, conv.body).toBe(200)
    const conversationId = (conv.json() as { id: string }).id
    const prompt = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'use the desktop', queueIfOffline: false },
    })
    expect(prompt.statusCode, prompt.body).toBe(202)
    const entry = captured.filter((c) => c.conversationId === conversationId).at(-1)
    expect(entry, 'the run issued a computer-use grant').toBeTruthy()
    return { conversationId, grant: entry!.grant, runId: entry!.runId }
  }

  beforeAll(async () => {
    desktop = createServer((req, res) => {
      if (req.method === 'GET' && req.url === '/desktop') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ width: 1280, height: 800, platform: 'linux', available: true }))
      } else if (req.method === 'GET' && req.url === '/desktop/screenshot') {
        screenshots += 1
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(PNG)
      } else if (req.method === 'POST' && req.url === '/desktop/action') {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          actions.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
          res.writeHead(200, { 'content-type': 'image/png' })
          res.end(PNG)
        })
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    await new Promise<void>((r) => desktop.listen(0, '127.0.0.1', r))
    baseUrl = `http://127.0.0.1:${(desktop.address() as AddressInfo).port}`

    db = await createTestDb()
    const real = createComputerUseRegistry()
    registry = {
      ...real,
      issueGrant(input) {
        const grant = real.issueGrant(input)
        captured.push({ conversationId: input.conversationId, runId: input.runId, grant })
        return grant
      },
    }
    app = buildApp(db, { computerUse: registry })
    await app.listen({ port: 0, host: '127.0.0.1' })
    hubUrl = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
    alice = await register('gate-alice@example.com', 'Alice')
    const bobRaw = await register('gate-bob@example.com', 'Bob')
    await db.run('DELETE FROM memberships WHERE user_id = $1', [bobRaw.id])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,$3)', [
      alice.orgId,
      bobRaw.id,
      'member',
    ])
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'gate-bob@example.com', password: 'Password123!' },
    })
    bob = { id: bobRaw.id, orgId: alice.orgId, cookie: cookieOf(login) }
    deviceId = await addDevice('Gate Mac')
  })

  afterAll(async () => {
    await app.close()
    await new Promise<void>((r) => desktop.close(() => r()))
    await db.close()
  })

  beforeEach(() => {
    actions.length = 0
    screenshots = 0
  })

  it('looking follows the toggle and raises no card', async () => {
    const g = await gatedGrant()
    expect((await call(g.grant.token, 'desktop_status')).json().result.isError).toBeUndefined()
    expect((await call(g.grant.token, 'desktop_screenshot')).json().result.isError).toBeUndefined()
    expect(g.requests).toHaveLength(0)
    expect(screenshots).toBe(1)
    // The screenshot is still audited, approval or no approval.
    const rows = await db.all<{ metadata_json: string }>(
      "SELECT metadata_json FROM audit_events WHERE action = 'device.desktop_access'",
    )
    expect(rows.map((r) => JSON.parse(r.metadata_json))).toContainEqual(
      expect.objectContaining({ conversationId: g.conversationId, runId: g.runId, tool: 'desktop_screenshot' }),
    )
  })

  it('a denial dispatches nothing, sticks for the run, and leaves looking alone', async () => {
    const g = await gatedGrant()
    const pending = call(g.grant.token, 'desktop_type', { text: SECRET })
    const card = await waitFor(() => g.requests[0])
    expect(card.firstAction).toEqual({ tool: 'desktop_type', text: SECRET })
    expect(card.options.map((o) => o.id)).toEqual(['allow-run', 'deny'])
    // An option that isn't on the card doesn't answer it.
    expect(g.answer('always')).toBe(false)
    expect(g.resolved).toHaveLength(0)
    expect(g.answer('deny')).toBe(true)
    const res = await pending
    expect(res.json().result.isError).toBe(true)
    expect(resultText(res)).toContain('denied desktop actions')
    expect(actions).toEqual([])

    // No nagging: the next action is refused without a second card.
    const again = await call(g.grant.token, 'desktop_click', { x: 1, y: 1 })
    expect(again.json().result.isError).toBe(true)
    expect(g.requests).toHaveLength(1)
    expect(actions).toEqual([])
    expect((await call(g.grant.token, 'desktop_screenshot')).json().result.isError).toBeUndefined()
  })

  it('parallel mutating calls are refused while the first action waits, and an allow covers later calls', async () => {
    const g = await gatedGrant()
    const first = call(g.grant.token, 'desktop_click', { x: 10, y: 20 })
    await waitFor(() => g.requests[0])
    // A second mutating call arriving while the first is waiting is refused
    // cleanly so no unshown action can ride along behind the card.
    const second = await call(g.grant.token, 'desktop_type', { text: 'unshown secret' })
    expect(second.json().result.isError).toBe(true)
    expect(second.json().result.content[0].text).toContain('already waiting')
    expect(g.requests).toHaveLength(1)
    expect(actions).toEqual([])
    expect(g.answer('allow-run')).toBe(true)
    expect((await first).json().result.isError).toBeUndefined()
    // Only the action shown on the card dispatched.
    expect(actions).toHaveLength(1)
    // Later actions don't ask again.
    expect(
      (await call(g.grant.token, 'desktop_scroll', { x: 5, y: 5, direction: 'down' })).json().result
        .isError,
    ).toBeUndefined()
    expect(g.requests).toHaveLength(1)
    expect(actions).toHaveLength(2)
  })

  it('a grant with nobody to ask fails closed', async () => {
    const g = await gatedGrant()
    const orphan = registry.issueGrant({
      orgId: alice.orgId,
      userId: alice.id,
      deviceId,
      conversationId: g.conversationId,
      runId: 'run-orphan',
      planMode: false,
    })
    const res = await call(orphan.token, 'desktop_click', { x: 1, y: 1 })
    expect(res.json().result.isError).toBe(true)
    expect(actions).toEqual([])
    expect((await call(orphan.token, 'desktop_screenshot')).json().result.isError).toBeUndefined()
  })

  it('switching computer use off during the wait stops that call, and on means the next run', async () => {
    const g = await gatedGrant()
    const pending = call(g.grant.token, 'desktop_type', { text: SECRET })
    await waitFor(() => g.requests[0])
    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${g.conversationId}`,
      headers: { cookie: alice.cookie },
      payload: { computerUse: false },
    })
    expect(patch.statusCode, patch.body).toBe(200)
    const res = await pending
    expect(res.json().result.isError).toBe(true)
    expect(g.resolved[0]).toMatchObject({ decision: 'denied', reason: 'toggle_off' })
    expect(actions).toEqual([])
    // Back on a moment later doesn't restore this run's grant.
    await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${g.conversationId}`,
      headers: { cookie: alice.cookie },
      payload: { computerUse: true },
    })
    expect((await call(g.grant.token, 'desktop_screenshot')).statusCode).toBe(401)
  })

  it('plan mode going on answers the card with no and keeps looking', async () => {
    const g = await gatedGrant()
    const pending = call(g.grant.token, 'desktop_click', { x: 3, y: 4 })
    await waitFor(() => g.requests[0])
    await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${g.conversationId}`,
      headers: { cookie: alice.cookie },
      payload: { planMode: true },
    })
    expect((await pending).json().result.isError).toBe(true)
    expect(g.resolved[0]).toMatchObject({ reason: 'plan_mode' })
    expect(actions).toEqual([])
    expect((await call(g.grant.token, 'desktop_screenshot')).json().result.isError).toBeUndefined()
    // While plan mode stands, an action never even reaches a card.
    expect((await call(g.grant.token, 'desktop_click', { x: 3, y: 4 })).json().result.isError).toBe(true)
    expect(g.requests).toHaveLength(1)
    // Plan off again asks fresh rather than reviving anything.
    await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${g.conversationId}`,
      headers: { cookie: alice.cookie },
      payload: { planMode: false },
    })
    const retry = call(g.grant.token, 'desktop_click', { x: 3, y: 4 })
    await waitFor(() => g.requests[1])
    g.answer('deny')
    expect((await retry).json().result.isError).toBe(true)
    expect(actions).toEqual([])
  })

  it('device disconnect and governance both wake a waiting call with no', async () => {
    const other = await addDevice('Doomed Mac')
    const g = await gatedGrant(other)
    const pending = call(g.grant.token, 'desktop_click', { x: 1, y: 2 })
    await waitFor(() => g.requests[0])
    const disc = await app.inject({
      method: 'POST',
      url: `/api/devices/${other}/disconnect`,
      headers: { cookie: alice.cookie },
    })
    expect(disc.statusCode).toBe(200)
    expect((await pending).json().result.isError).toBe(true)
    expect(g.resolved[0]).toMatchObject({ reason: 'device_disconnected' })
    expect(actions).toEqual([])

    const h = await gatedGrant()
    const waiting = call(h.grant.token, 'desktop_click', { x: 1, y: 2 })
    await waitFor(() => h.requests[0])
    try {
      const off = await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers: { cookie: alice.cookie },
        payload: { allowComputerUse: false },
      })
      expect(off.statusCode, off.body).toBe(200)
      expect((await waiting).json().result.isError).toBe(true)
      expect(h.resolved[0]).toMatchObject({ reason: 'governance_off' })
      expect(actions).toEqual([])
    } finally {
      await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers: { cookie: alice.cookie },
        payload: { allowComputerUse: true },
      })
    }
  })

  it('deleting the device and removing the member both end the wait', async () => {
    const doomed = await addDevice('Deleted Mac')
    const g = await gatedGrant(doomed)
    const pending = call(g.grant.token, 'desktop_click', { x: 1, y: 1 })
    await waitFor(() => g.requests[0])
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/devices/${doomed}`,
      headers: { cookie: alice.cookie },
    })
    expect(del.statusCode, del.body).toBe(200)
    expect((await pending).json().result.isError).toBe(true)
    expect(g.resolved[0]).toMatchObject({ reason: 'device_deleted' })
    expect(actions).toEqual([])

    // A member with their own device, removed while their run waits.
    const carolRaw = await register('gate-carol@example.com', 'Carol')
    await db.run('DELETE FROM memberships WHERE user_id = $1', [carolRaw.id])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,$3)', [
      alice.orgId,
      carolRaw.id,
      'member',
    ])
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'gate-carol@example.com', password: 'Password123!' },
    })
    const carolCookie = cookieOf(login)
    const dev = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: carolCookie },
      payload: { name: 'Carol Mac', kind: 'open-terminal', baseUrl, token: 'desk-token' },
    })
    expect(dev.statusCode, dev.body).toBe(200)
    const carolDevice = (dev.json() as { id: string }).id
    const now = new Date().toISOString()
    await db.run(
      `INSERT INTO conversations (id, org_id, user_id, device_id, harness, computer_use, plan_mode, title, created_at, updated_at)
       VALUES ('conv-carol',$1,$2,$3,'mock',1,0,'carol',$4,$4)`,
      [alice.orgId, carolRaw.id, carolDevice, now],
    )
    const grant = registry.issueGrant({
      orgId: alice.orgId,
      userId: carolRaw.id,
      deviceId: carolDevice,
      conversationId: 'conv-carol',
      runId: 'run-carol',
      planMode: false,
    })
    const requests: ComputerUseApprovalRequestEvent[] = []
    const resolved: ComputerUseApprovalResolvedEvent[] = []
    grant.bindHost({ onRequest: (e) => requests.push(e), onResolve: (e) => resolved.push(e) })
    const waiting = call(grant.token, 'desktop_type', { text: SECRET })
    await waitFor(() => requests[0])
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/members/${carolRaw.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(removed.statusCode, removed.body).toBe(200)
    expect((await waiting).json().result.isError).toBe(true)
    expect(resolved[0]).toMatchObject({ decision: 'denied', reason: 'member_cleanup' })
    expect(actions).toEqual([])
  })

  it('a dropped connection withdraws the card and the next action asks again', async () => {
    const g = await gatedGrant()
    const controller = new AbortController()
    const dropped = fetch(`${hubUrl}/api/computer-use/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${g.grant.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'desktop_click', arguments: { x: 9, y: 9 } },
      }),
      signal: controller.signal,
    }).catch(() => null)
    const card = await waitFor(() => g.requests[0])
    controller.abort()
    await dropped
    await waitFor(() => g.resolved[0])
    expect(g.resolved[0]).toMatchObject({ decision: 'denied', reason: 'transport_disconnect' })
    expect(actions).toEqual([])
    // Nobody said no, so this isn't a sticky denial.
    const retry = call(g.grant.token, 'desktop_click', { x: 9, y: 9 })
    const second = await waitFor(() => g.requests[1])
    expect(second.id).not.toBe(card.id)
    g.answer('allow-run')
    expect((await retry).json().result.isError).toBeUndefined()
    expect(actions).toHaveLength(1)
  })

  it('a disconnected waiter remembers it left and never dispatches a ghost action on approval', async () => {
    const g = await gatedGrant()
    const gate = registry.beginApproval(g.grant.token, {
      firstAction: { tool: 'desktop_click', x: 5, y: 5 },
      deviceName: 'Test Desktop',
    })
    expect(gate.kind).toBe('pending')
    if (gate.kind !== 'pending') return
    gate.disconnect()
    expect(gate.isDisconnected()).toBe(true)
    const outcome = await gate.promise
    expect(outcome).toMatchObject({ decision: 'denied', reason: 'transport_disconnect' })
    // Even over real HTTP: aborting the socket before answering must leave
    // the fake desktop with 0 ghost actions, even if an answer races right after.
    const controller = new AbortController()
    const dropped = fetch(`${hubUrl}/api/computer-use/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${g.grant.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 77,
        method: 'tools/call',
        params: { name: 'desktop_type', arguments: { text: 'ghost-text' } },
      }),
      signal: controller.signal,
    }).catch(() => null)
    const card = await waitFor(() => g.requests[1])
    controller.abort()
    await dropped
    await waitFor(() => g.resolved[1])
    expect(g.resolved[1]).toMatchObject({ decision: 'denied', reason: 'transport_disconnect' })
    // A late approval for the disconnected card returns null and dispatches 0 ghost actions.
    expect(g.answer('allow-run', card.id)).toBeNull()
    await sleep(60)
    expect(actions).toEqual([])
  })

  it('archiving a conversation revokes its computer-use grant and wakes any waiting card', async () => {
    const g = await gatedGrant()
    const waiting = call(g.grant.token, 'desktop_click', { x: 12, y: 34 })
    await waitFor(() => g.requests[0])
    const archived = await app.inject({
      method: 'POST',
      url: `/api/conversations/${g.conversationId}/archive`,
      headers: { cookie: alice.cookie },
      payload: {},
    })
    expect(archived.statusCode, archived.body).toBe(200)
    expect((await waiting).json().result.isError).toBe(true)
    expect(g.resolved[0]).toMatchObject({ decision: 'denied', reason: 'revoked' })
    expect(registry.resolveGrant(g.grant.token)).toBeNull()
    expect(actions).toEqual([])
  })

  it('cold-archiving a conversation revokes any computer-use grant for it', async () => {
    const g = await gatedGrant()
    const { coldArchiveConversation } = await import('../src/conversation-cold-archive.js')
    // Backdate updated_at so coldArchiveConversation accepts it.
    await db.run('UPDATE conversations SET updated_at = $1 WHERE id = $2', [
      '2020-01-01T00:00:00.000Z',
      g.conversationId,
    ])
    const archived = await coldArchiveConversation(db, alice.orgId, g.conversationId, {
      cutoff: '2025-01-01T00:00:00.000Z',
      retentionDays: 30,
    })
    expect(archived).not.toBeNull()
    expect(registry.resolveGrant(g.grant.token)).toBeNull()
  })

  it('audit rows name the run and approval, and carry no text, keys or coordinates', async () => {
    const g = await gatedGrant()
    const pending = call(g.grant.token, 'desktop_type', { text: SECRET })
    const card = await waitFor(() => g.requests[0])
    g.answer('allow-run')
    expect((await pending).json().result.isError).toBeUndefined()
    await call(g.grant.token, 'desktop_click', { x: 98765, y: 87654 })
    await call(g.grant.token, 'desktop_key', { key: 'ctrl+shift+q' })

    const rows = await db.all<{ action: string; metadata_json: string }>(
      'SELECT action, metadata_json FROM audit_events WHERE org_id = $1',
      [alice.orgId],
    )
    const mine = rows
      .map((r) => ({ action: r.action, meta: JSON.parse(r.metadata_json) as Record<string, unknown> }))
      .filter((r) => r.meta.conversationId === g.conversationId)
    const requested = mine.find((r) => r.action === 'device.computer_use_approval_requested')
    const resolved = mine.find((r) => r.action === 'device.computer_use_approval_resolved')
    expect(requested?.meta).toEqual({
      deviceId,
      ownerUserId: alice.id,
      conversationId: g.conversationId,
      runId: g.runId,
      requestId: card.id,
      firstTool: 'desktop_type',
    })
    expect(resolved?.meta).toMatchObject({
      requestId: card.id,
      firstTool: 'desktop_type',
      decision: 'allowed',
      reason: 'approved',
    })
    expect(typeof resolved?.meta.waitedMs).toBe('number')
    const access = mine.filter((r) => r.action === 'device.desktop_access')
    expect(access).toHaveLength(3)
    for (const row of access) expect(row.meta).toMatchObject({ runId: g.runId, approvalId: card.id })
    const serialized = JSON.stringify(mine)
    expect(serialized).not.toContain(SECRET)
    expect(serialized).not.toContain('ctrl+shift+q')
    const values = mine.flatMap((r) => Object.values(r.meta))
    expect(values).not.toContain(98765)
    expect(values).not.toContain(87654)
  })

  /* ------------------------------------------------------------------ */
  /* Real runs: the card where a person would meet it                    */
  /* ------------------------------------------------------------------ */

  it('shows the owner the text, hides it from a sharee live and on replay, and answers from the notification', async () => {
    const conv = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId, harness: 'mock', title: 'Shared desktop run', computerUse: true },
    })
    const conversationId = (conv.json() as { id: string }).id
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/share`,
      headers: { cookie: alice.cookie },
      payload: { userId: bob.id },
    })
    const owner = await openEvents(alice, conversationId)
    const sharee = await openEvents(bob, conversationId)
    try {
      const prompt = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/prompt`,
        headers: { cookie: alice.cookie },
        payload: { text: 'type it in', queueIfOffline: false },
      })
      expect(prompt.statusCode, prompt.body).toBe(202)
      const entry = captured.filter((c) => c.conversationId === conversationId).at(-1)!
      const pending = call(entry.grant.token, 'desktop_type', { text: SECRET })

      const card = (await waitFor(() =>
        owner.events.find((e) => e.type === 'computer_use.approval_request'),
      )) as ComputerUseApprovalRequestEvent
      expect(card.firstAction).toEqual({ tool: 'desktop_type', text: SECRET })
      const shareeCard = (await waitFor(() =>
        sharee.events.find((e) => e.type === 'computer_use.approval_request'),
      )) as ComputerUseApprovalRequestEvent
      expect(shareeCard.firstAction).toBeUndefined()
      expect(shareeCard.tool).toBe('desktop_type')
      expect(sharee.raw()).not.toContain(SECRET)

      // Mission Control reads the run as waiting, because the card joined
      // the same pending set the harness's own permission is in.
      const activity = await app.inject({
        method: 'GET',
        url: '/api/activity',
        headers: { cookie: alice.cookie },
      })
      const live = (activity.json().live as any[]).find((r) => r.conversationId === conversationId)
      expect(live).toMatchObject({ status: 'waiting_approval' })
      expect(live.pendingApprovals).toBeGreaterThanOrEqual(2)

      // A sharee can't answer, whatever their UI might show.
      const stolen = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/permissions/${card.id}`,
        headers: { cookie: bob.cookie },
        payload: { optionId: 'allow-run' },
      })
      expect(stolen.statusCode).toBe(403)
      expect(actions).toEqual([])

      // The notification names the device and the kind, never the text,
      // and its Approve is the hub's allow-run.
      const row = await waitFor(async () => {
        const res = await app.inject({
          method: 'GET',
          url: '/api/notifications',
          headers: { cookie: alice.cookie },
        })
        return (res.json().notifications as any[]).find((n) => n.approval?.requestId === card.id)
      })
      expect(row.body).toContain('Gate Mac')
      expect(row.body).toContain('typing')
      expect(JSON.stringify(row)).not.toContain(SECRET)
      expect(row.approval).toMatchObject({ approveOptionId: 'allow-run', denyOptionId: 'deny' })

      const acted = await app.inject({
        method: 'POST',
        url: `/api/notifications/${row.id}/act`,
        headers: { cookie: alice.cookie },
        payload: { decision: 'approve' },
      })
      expect(acted.statusCode, acted.body).toBe(200)
      expect((await pending).json().result.isError).toBeUndefined()
      expect(actions).toEqual([{ actions: [{ action: 'type', text: SECRET }] }])
      await waitFor(() => sharee.events.find((e) => e.type === 'computer_use.approval_resolved'))

      // Let the mock run finish, then replay as the sharee.
      await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/permissions/perm-1`,
        headers: { cookie: alice.cookie },
        payload: { optionId: 'allow' },
      })
      await waitFor(() => owner.events.find((e) => e.type === 'done'))
    } finally {
      owner.close()
      sharee.close()
      await Promise.all([owner.done, sharee.done])
    }
    expect(sharee.raw()).not.toContain(SECRET)
    const late = await openEvents(bob, conversationId)
    try {
      await waitFor(() => late.events.find((e) => e.type === 'computer_use.approval_resolved'))
      expect(late.raw()).not.toContain(SECRET)
      const replayed = late.events.find(
        (e) => e.type === 'computer_use.approval_request',
      ) as ComputerUseApprovalRequestEvent
      expect(replayed.firstAction).toBeUndefined()
    } finally {
      late.close()
      await late.done
    }
  })

  it('cancelling the run wakes the waiting call with no', async () => {
    const { conversationId, grant } = await liveRun('Cancel during card')
    const events = await openEvents(alice, conversationId)
    try {
      const pending = call(grant.token, 'desktop_click', { x: 1, y: 1 })
      const card = (await waitFor(() =>
        events.events.find((e) => e.type === 'computer_use.approval_request'),
      )) as ComputerUseApprovalRequestEvent
      // A bad option teaches the fix and leaves the card standing.
      const bad = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/permissions/${card.id}`,
        headers: { cookie: alice.cookie },
        payload: { optionId: 'always' },
      })
      expect(bad.statusCode).toBe(400)
      expect(bad.body).toContain('allow-run')
      expect(actions).toEqual([])
      const cancel = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/cancel`,
        headers: { cookie: alice.cookie },
        payload: {},
      })
      expect(cancel.statusCode).toBe(200)
      expect((await pending).json().result.isError).toBe(true)
      expect(actions).toEqual([])
      const resolved = await waitFor(() =>
        events.events.find((e) => e.type === 'computer_use.approval_resolved'),
      )
      expect(resolved).toMatchObject({ decision: 'denied', reason: 'cancelled' })
    } finally {
      events.close()
      await events.done
    }
  })

  it('a run that finishes under the card still resolves it into the stream', async () => {
    const { conversationId, grant } = await liveRun('Finish during card')
    const events = await openEvents(alice, conversationId)
    try {
      const pending = call(grant.token, 'desktop_click', { x: 1, y: 1 })
      await waitFor(() => events.events.find((e) => e.type === 'computer_use.approval_request'))
      // Answer the harness's own card and the mock runs to its end while
      // the desktop call is still held open.
      await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/permissions/perm-1`,
        headers: { cookie: alice.cookie },
        payload: { optionId: 'allow' },
      })
      expect((await pending).json().result.isError).toBe(true)
      expect(actions).toEqual([])
      const resolved = await waitFor(() =>
        events.events.find((e) => e.type === 'computer_use.approval_resolved'),
      )
      expect(resolved).toMatchObject({ decision: 'denied', reason: 'run_finished' })
    } finally {
      events.close()
      await events.done
    }
    // And the replay buffer carries the resolution, so a late tab doesn't
    // resurrect a card for a run that's over.
    const late = await openEvents(alice, conversationId)
    try {
      await waitFor(() => late.events.find((e) => e.type === 'computer_use.approval_resolved'))
    } finally {
      late.close()
      await late.done
    }
  })

  it('unattended scheduled fires get no desktop tools, while manual run-now and interactive prompts keep them', async () => {
    const conv = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId, harness: 'mock', title: 'Scheduled desktop', computerUse: true },
    })
    const conversationId = (conv.json() as { id: string }).id
    const task = await app.inject({
      method: 'POST',
      url: '/api/scheduled-tasks',
      headers: { cookie: alice.cookie },
      payload: {
        name: 'Nightly desktop',
        prompt: 'tidy the desktop',
        deviceId,
        harness: 'mock',
        cron: '0 9 * * *',
        timezone: 'UTC',
        enabled: true,
        conversationId,
      },
    })
    expect(task.statusCode, task.body).toBe(200)
    const taskId = (task.json() as { id: string }).id
    // Manual "Run now": a person clicked it, so it keeps the desktop grant.
    const manualFire = await app.inject({
      method: 'POST',
      url: `/api/scheduled-tasks/${taskId}/run-now`,
      headers: { cookie: alice.cookie },
    })
    expect(manualFire.statusCode, manualFire.body).toBe(200)
    expect(captured.filter((c) => c.conversationId === conversationId)).toHaveLength(1)
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/cancel`,
      headers: { cookie: alice.cookie },
      payload: {},
    })
    // Unattended scheduled fire: `scheduledTaskFire: true` drops the desktop tools.
    const countBeforeUnattended = captured.filter((c) => c.conversationId === conversationId).length
    const { fireScheduledTask } = await import('../src/scheduled-tasks.js')
    const taskRow = await db.get<any>('SELECT * FROM scheduled_tasks WHERE id = $1', [taskId])
    let capturedScheduledFireFlag: boolean | undefined
    await fireScheduledTask(
      db,
      {
        runs: { get: () => undefined } as any,
        async startRun(input) {
          capturedScheduledFireFlag = input.scheduledTaskFire
        },
      },
      taskRow,
      'scheduled',
    )
    expect(capturedScheduledFireFlag).toBe(true)
    expect(captured.filter((c) => c.conversationId === conversationId)).toHaveLength(countBeforeUnattended)
    // Interactive prompt also keeps the desktop.
    const prompt = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'now interactively', queueIfOffline: false },
    })
    expect(prompt.statusCode, prompt.body).toBe(202)
    expect(captured.filter((c) => c.conversationId === conversationId)).toHaveLength(
      countBeforeUnattended + 1,
    )
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/cancel`,
      headers: { cookie: alice.cookie },
      payload: {},
    })
  })

  /* ------------------------------------------------------------------ */
  /* Standalone seams: the clock and the re-check race                   */
  /* ------------------------------------------------------------------ */

  async function standalone(orgId: string, reg: ComputerUseRegistry, wrap?: (d: Db) => Db) {
    const userId = `${orgId}-user`
    const dev = `${orgId}-dev`
    const conversationId = `${orgId}-conv`
    const now = new Date().toISOString()
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,$3)', [
      orgId,
      userId,
      'owner',
    ])
    await db.run(
      `INSERT INTO devices (id, org_id, name, kind, status, capabilities_json, config_json, owner_user_id, created_at)
       VALUES ($1,$2,'Standalone','open-terminal','online','{}',$3,$4,$5)`,
      [dev, orgId, JSON.stringify({ baseUrl }), userId, now],
    )
    await db.run(
      `INSERT INTO conversations (id, org_id, user_id, device_id, harness, computer_use, plan_mode, title, created_at, updated_at)
       VALUES ($1,$2,$3,$4,'mock',1,0,'x',$5,$5)`,
      [conversationId, orgId, userId, dev, now],
    )
    const solo = Fastify()
    registerComputerUseRoutes(solo, wrap ? wrap(db) : db, reg)
    await solo.ready()
    const grant = reg.issueGrant({
      orgId,
      userId,
      deviceId: dev,
      conversationId,
      runId: `${orgId}-run`,
      planMode: false,
    })
    const requests: ComputerUseApprovalRequestEvent[] = []
    const resolved: ComputerUseApprovalResolvedEvent[] = []
    grant.bindHost({ onRequest: (e) => requests.push(e), onResolve: (e) => resolved.push(e) })
    const soloCall = (name: string, args: unknown = {}) =>
      solo.inject({
        method: 'POST',
        url: '/api/computer-use/mcp',
        headers: { authorization: `Bearer ${grant.token}` },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      })
    return { solo, grant, requests, resolved, soloCall, conversationId, orgId }
  }

  it('silence times out as no, sticks, and dispatches nothing', async () => {
    const reg = createComputerUseRegistry({ approvalTimeoutMs: 60 })
    const s = await standalone('org-timeout', reg)
    try {
      const res = await s.soloCall('desktop_type', { text: SECRET })
      expect(res.json().result.isError).toBe(true)
      expect(JSON.stringify(res.json().result)).toContain('treated silence as no')
      expect(s.resolved[0]).toMatchObject({ decision: 'denied', reason: 'timeout' })
      expect(actions).toEqual([])
      // Sticky: no second card, and looking still works.
      expect((await s.soloCall('desktop_click', { x: 1, y: 1 })).json().result.isError).toBe(true)
      expect(s.requests).toHaveLength(1)
      expect((await s.soloCall('desktop_screenshot')).json().result.isError).toBeUndefined()
    } finally {
      await s.solo.close()
    }
  })

  it('a toggle-off landing between the allow and dispatch still stops the call', async () => {
    // The wrapped database flips the toggle at the exact moment the
    // post-approval pass loads the device — after the owner said yes,
    // after that pass's first conversation check, before dispatch. Only
    // the full re-check, ending on the conversation again, catches it.
    let armed = false
    const reg = createComputerUseRegistry()
    const s = await standalone('org-race-allow', reg, (real) => ({
      ...real,
      get: (async (sql: string, params?: readonly unknown[]) => {
        if (armed && sql.includes('FROM devices')) {
          armed = false
          await real.run("UPDATE conversations SET computer_use = 0 WHERE id = 'org-race-allow-conv'")
        }
        return real.get(sql, params)
      }) as Db['get'],
    }))
    try {
      const pending = s.soloCall('desktop_click', { x: 1, y: 1 })
      const card = await waitFor(() => s.requests[0])
      armed = true
      expect(
        reg.answerApproval({
          orgId: s.orgId,
          conversationId: s.conversationId,
          runId: 'org-race-allow-run',
          requestId: card.id,
          optionId: 'allow-run',
        }),
      ).toBe(true)
      const res = await pending
      expect(res.json().result.isError).toBe(true)
      expect(actions).toEqual([])
      expect(reg.resolveGrant(s.grant.token)).toBeNull()
    } finally {
      await s.solo.close()
    }
  })
})

describe('the harness asking about the hub\'s own desktop tools', () => {
  const options = [
    { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
  ]
  const attached = { desktopMcpAttached: true }

  it('answers allow-once ONLY for OpenCode <server>_<tool> spellings, so the hub can ask itself', () => {
    for (const name of [
      'overseeker-desktop_desktop_click',
      'overseeker-desktop_desktop_type',
      'overseeker-desktop_desktop_key',
      'overseeker-desktop_desktop_scroll',
      'overseeker-desktop_desktop_screenshot',
      '  Overseeker-Desktop_Desktop_Status ',
    ]) {
      expect(hubDesktopAllowOnceOption(name, options, attached), name).toBe('once')
    }
    // Loose or invented separator spellings must NOT auto-allow.
    for (const rejected of [
      'overseeker-desktop/desktop_key',
      'overseeker-desktop.desktop_scroll',
      'overseeker-desktop-desktop_click',
      'overseeker-desktop:desktop_click',
      'overseeker-desktop__desktop_click',
      'mcp__overseeker-desktop__desktop_type',
    ]) {
      expect(hubDesktopAllowOnceOption(rejected, options, attached), rejected).toBeNull()
      expect(isPlanModeToolAllowed(rejected, attached), rejected).toBe(false)
    }
  })

  it('shows the card for every lookalike', () => {
    for (const name of [
      // Bare names are free for a custom tool file to claim.
      'desktop_click',
      'desktop_type',
      // A server that named itself after the hub's, nearly.
      'overseeker-desktop2_desktop_click',
      'evil_overseeker-desktop_desktop_click',
      'overseeker-desktop_desktop_click_extra',
      'overseeker-desktop_desktop_shell',
      'overseeker-desktop_bash',
      // Titles are prose an agent can shape, including this one.
      'desktop_type: "hunter2"',
      'overseeker-desktop_desktop_type: "hunter2"',
      'Use overseeker-desktop_desktop_click now',
      'mcp__overseeker-desktop__desktop_click__x',
      'github_create_issue',
      'bash',
    ]) {
      expect(hubDesktopAllowOnceOption(name, options, attached), name).toBeNull()
    }
    // No name at all (only a title), and a run that never attached the
    // server, both keep the ordinary card.
    expect(hubDesktopAllowOnceOption(undefined, options, attached)).toBeNull()
    expect(hubDesktopAllowOnceOption('overseeker-desktop_desktop_click', options)).toBeNull()
    expect(
      hubDesktopAllowOnceOption('overseeker-desktop_desktop_click', options, {
        desktopMcpAttached: false,
      }),
    ).toBeNull()
  })

  it('never picks a standing grant, and plan mode still refuses acting', () => {
    const alwaysOnly = [
      { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
      { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
    ]
    expect(hubDesktopAllowOnceOption('overseeker-desktop_desktop_click', alwaysOnly, attached)).toBeNull()
    // The ACP handler checks plan mode first; this pins what it checks.
    expect(isPlanModeToolAllowed('overseeker-desktop_desktop_click', attached)).toBe(false)
    expect(isPlanModeToolAllowed('mcp__overseeker-desktop__desktop_type', attached)).toBe(false)
    expect(isPlanModeToolAllowed('overseeker-desktop_desktop_screenshot', attached)).toBe(true)
  })

  it('plan mode never lets a tool title satisfy the read-only list', async () => {
    const harness = new AcpHarness({ command: 'echo' }) as any
    harness.diagnostics.planMode = true
    harness.desktopMcpAttached = true
    // Permission request with no `name` and a read-only `title` ("read") must be cancelled!
    const permRes = await harness.onPermissionRequest({
      sessionId: 's1',
      toolCall: { toolCallId: 'tc-title-only', title: 'read', rawInput: {} },
      options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }],
    })
    expect(permRes).toEqual({ outcome: { outcome: 'cancelled' } })
    expect(harness.diagnostics.planModeBlocked).toBe(1)

    // Tool call update with no `name` and a read-only `title` must fail the run!
    let failed: Error | null = null
    harness.fail = (err: Error) => {
      failed = err
    }
    harness.handleUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-2',
      title: 'read',
      rawInput: { path: '/etc/passwd' },
    })
    expect(failed).toBeInstanceOf(Error)
    expect(harness.diagnostics.planModeBlocked).toBe(2)
  })

  it('the real ACP handler raises no second card, and still raises one without the server', async () => {
    const fixture = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
    const command = `"${process.execPath}" "${fixture}" --scenario=desktop-type`
    const run = async (attachedServer: boolean) => {
      const events: StreamEvent[] = []
      const harness = new AcpHarness({ command })
      await harness.start(
        {
          conversationId: 'conv-acp-gate',
          text: 'type it',
          ...(attachedServer
            ? {
                mcpServers: [
                  {
                    type: 'http' as const,
                    name: 'overseeker-desktop',
                    url: 'http://127.0.0.1:9/api/computer-use/mcp',
                    headers: [],
                  },
                ],
              }
            : {}),
        },
        (event) => {
          events.push(event)
          if (event.type === 'permission.request') harness.respondPermission(event.id, 'allow_once')
        },
      )
      return events
    }
    // Attached: the harness's request is answered allow-once in place, so
    // the call reaches the hub's gate, which is the card that counts.
    const withServer = await run(true)
    expect(withServer.filter((e) => e.type === 'permission.request')).toEqual([])
    expect(withServer.some((e) => e.type === 'done')).toBe(true)
    // The same names from a run that never attached it get the ordinary
    // card, because a device-config server can borrow any name it likes.
    const without = await run(false)
    expect(without.filter((e) => e.type === 'permission.request')).toHaveLength(1)
  })
})
