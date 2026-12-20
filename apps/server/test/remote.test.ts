/**
 * Remote (`open-terminal`) device tests.
 *
 * Covers the Scope B feature end to end against the *real* Overseeker app
 * factory (`src/app.ts`):
 *
 *   - `devices.config_json` additive migration (legacy table → column added)
 *   - `POST /api/devices {name, kind:'open-terminal', baseUrl, token}` returns
 *     `config.baseUrl` + `hasToken` and never the token; local devices unchanged
 *   - `GET /api/devices/:id/files` and `…/files/content` proxied to Open
 *     Terminal with 400/401/404/413/502 mapping and org isolation
 *   - terminal WebSocket bridge to a remote Open Terminal shell
 *
 * The upstream is a **real** Open Terminal server when one answers on
 * `OPEN_TERMINAL_URL` (default `http://127.0.0.1:18080`, key
 * `OPEN_TERMINAL_API_KEY`, default `test-key`). Otherwise the suite starts a
 * small in-process fake that implements the same REST + WS protocol (Bearer
 * auth, `/files/list`, `/files/read`, `POST /api/terminals`, terminal WS with
 * first-message auth, binary input/output). Force one mode with
 * `OPEN_TERMINAL_TEST_MODE=real|fake`.
 *
 * Run from `apps/server`:
 *   npx vitest run test/remote.test.ts
 *
 * Spec: docs/mvp-spec.md "Devices" / "Terminal".
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import WebSocket, { WebSocketServer } from 'ws'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Device, SessionUser, TerminalClientFrame, TerminalServerFrame } from '@overseeker/shared'
import { buildApp } from '../src/app.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { migrate, type Db } from '../src/db.js'
import { rowToDevice, type DeviceRow } from '../src/routes/devices.js'
import { listOpenTerminalFiles } from '../src/device/open-terminal.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { createTestDb } from './helpers/db.js'

const TEST_INSTANCE_SECRET_KEY = '51'.repeat(32)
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
  if (savedInstanceSecretKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
  else process.env[INSTANCE_SECRET_KEY_ENV] = savedInstanceSecretKey
  if (savedAllowRegistration === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
  else process.env[ALLOW_REGISTRATION_ENV] = savedAllowRegistration
})

/* ------------------------------------------------------------------------- */
/* Upstream fixture: real Open Terminal, or an in-process fake                */
/* ------------------------------------------------------------------------- */

interface RemoteFixture {
  mode: 'real' | 'fake'
  baseUrl: string
  token: string
  close(): Promise<void>
}

const FAKE_TOKEN = 'fake-open-terminal-token'
const API_KEY_HEADER = 'authorization'

/** Probe the real Open Terminal server advertised by the environment. */
async function detectRealOpenTerminal(): Promise<RemoteFixture | null> {
  if (process.env.OPEN_TERMINAL_TEST_MODE === 'fake') return null
  const baseUrl = (process.env.OPEN_TERMINAL_URL ?? 'http://127.0.0.1:18080').replace(/\/+$/, '')
  const token = process.env.OPEN_TERMINAL_API_KEY ?? 'test-key'
  const headers: Record<string, string> = token ? { [API_KEY_HEADER]: `Bearer ${token}` } : {}
  try {
    const response = await fetch(`${baseUrl}/files/cwd`, {
      headers,
      signal: AbortSignal.timeout(1000),
    })
    if (!response.ok) return null
  } catch {
    return null
  }
  return { mode: 'real', baseUrl, token, close: async () => {} }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(payload)
}

interface FakeOpenTerminal extends RemoteFixture {
  mode: 'fake'
  /** Paths requested from the fake, for assertions about the proxy. */
  requests: string[]
}

/**
 * Minimal stand-in for `open-terminal run`: Bearer auth, the two file routes
 * used by the proxy, terminal-session REST and the terminal WebSocket protocol
 * (first-message auth, binary keystrokes, binary PTY output).
 */
async function startFakeOpenTerminal(): Promise<FakeOpenTerminal> {
  const servers = new Set<Server>()
  /** terminal id → x-session-id it was created for (mirrors Open Terminal ownership). */
  const sessions = new Map<string, string>()
  const children = new Set<ChildProcess>()
  const requests: string[] = []

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { detail: 'fake upstream failure' })
    })
  })
  servers.add(server)

  const wss = new WebSocketServer({ noServer: true })

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const match = /^\/api\/terminals\/([^/]+)$/.exec(url.pathname)
    if (!match || !authorized(req)) {
      socket.destroy()
      return
    }
    const terminalId = decodeURIComponent(match[1])
    wss.handleUpgrade(req, socket, head, (ws) => attachFakeTerminal(ws, terminalId))
  })

  function attachFakeTerminal(ws: WebSocket, terminalId: string): void {
    if (!sessions.has(terminalId)) {
      ws.close(4004, 'Session not found')
      return
    }
    let authenticated = false
    let child: ChildProcess | null = null
    const authTimer = setTimeout(() => ws.close(4001, 'Auth timeout'), 5000)

    const shutdownChild = (): void => {
      if (!child) return
      const running = child
      child = null
      children.delete(running)
      running.kill('SIGKILL')
    }

    ws.on('message', (data, isBinary) => {
      if (!authenticated) {
        try {
          const frame = JSON.parse(data.toString()) as { type?: string; token?: string }
          if (frame.type === 'auth' && frame.token === FAKE_TOKEN) {
            authenticated = true
            clearTimeout(authTimer)
            child = spawn('/bin/sh', [], { stdio: ['pipe', 'pipe', 'pipe'], env: process.env })
            children.add(child)
            child.stdout?.on('data', (chunk: Buffer) => {
              if (ws.readyState === WebSocket.OPEN) ws.send(chunk, { binary: true })
            })
            child.stderr?.on('data', (chunk: Buffer) => {
              if (ws.readyState === WebSocket.OPEN) ws.send(chunk, { binary: true })
            })
            child.on('exit', () => {
              if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'exit')
            })
            return
          }
          ws.close(4001, 'Invalid API key')
        } catch {
          ws.close(4000, 'Invalid auth frame')
        }
        return
      }
      if (isBinary && child?.stdin) child.stdin.write(data)
      // Text frames (resize) are accepted and ignored by this minimal fake.
    })

    ws.on('close', () => {
      clearTimeout(authTimer)
      shutdownChild()
    })
    ws.on('error', () => {
      clearTimeout(authTimer)
      shutdownChild()
    })
  }

  function authorized(req: IncomingMessage): boolean {
    const header = req.headers[API_KEY_HEADER]
    const value = Array.isArray(header) ? header[0] : header
    return value === `Bearer ${FAKE_TOKEN}`
  }

  async function readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer))
    return Buffer.concat(chunks).toString('utf8')
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    requests.push(`${req.method ?? 'GET'} ${url.pathname}${url.search}`)

    if (url.pathname === '/health') {
      sendJson(res, 200, { status: 'ok' })
      return
    }
    if (!authorized(req)) {
      sendJson(res, 401, { detail: 'Invalid API key' })
      return
    }

    if (req.method === 'GET' && url.pathname === '/files/cwd') {
      sendJson(res, 200, { cwd: process.cwd(), home: process.cwd() })
      return
    }

    if (req.method === 'GET' && url.pathname === '/files/list') {
      const directory = url.searchParams.get('directory') ?? '.'
      if (directory === 'echo-authorization') {
        sendJson(res, 400, { detail: `echoed ${req.headers[API_KEY_HEADER] ?? ''}` })
        return
      }
      try {
        const info = await stat(directory)
        if (!info.isDirectory()) {
          sendJson(res, 404, { detail: 'Directory not found' })
          return
        }
        const dirents = await readdir(directory, { withFileTypes: true })
        const entries: Record<string, unknown>[] = []
        for (const dirent of dirents.sort((a, b) => a.name.localeCompare(b.name))) {
          const entryPath = join(directory, dirent.name)
          let size = 0
          try {
            size = (await stat(entryPath)).size
          } catch {
            continue
          }
          entries.push({
            name: dirent.name,
            type: dirent.isDirectory() ? 'directory' : 'file',
            size,
            modified: 0,
            writable: true,
          })
        }
        sendJson(res, 200, { dir: directory, writable: true, entries })
      } catch {
        sendJson(res, 404, { detail: 'Directory not found' })
      }
      return
    }

    if (req.method === 'GET' && url.pathname === '/files/read') {
      const path = url.searchParams.get('path') ?? ''
      try {
        const info = await stat(path)
        if (!info.isFile()) {
          sendJson(res, 404, { detail: 'File not found' })
          return
        }
        const content = await readFile(path, 'utf8')
        sendJson(res, 200, { path, content, total_lines: content.split('\n').length })
      } catch {
        sendJson(res, 404, { detail: 'File not found' })
      }
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/terminals') {
      await readBody(req)
      const id = randomBytes(4).toString('hex')
      const chatId = req.headers['x-session-id']
      sessions.set(id, Array.isArray(chatId) ? (chatId[0] ?? '') : (chatId ?? ''))
      sendJson(res, 200, { id, created_at: new Date().toISOString(), pid: 0 })
      return
    }

    if (req.method === 'GET' && url.pathname === '/api/terminals') {
      const chatId = req.headers['x-session-id']
      const owner = Array.isArray(chatId) ? (chatId[0] ?? '') : (chatId ?? '')
      const owned = [...sessions.entries()]
        .filter(([, sessionChatId]) => sessionChatId === owner)
        .map(([id]) => ({ id, created_at: new Date().toISOString(), pid: 0 }))
      sendJson(res, 200, owned)
      return
    }

    const terminalMatch = /^\/api\/terminals\/([^/]+)$/.exec(url.pathname)
    if (terminalMatch && req.method === 'DELETE') {
      sessions.delete(decodeURIComponent(terminalMatch[1]))
      sendJson(res, 200, { status: 'deleted' })
      return
    }


    sendJson(res, 404, { detail: 'not found' })
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address() as AddressInfo
  const baseUrl = `http://127.0.0.1:${address.port}`

  return {
    mode: 'fake',
    baseUrl,
    token: FAKE_TOKEN,
    requests,
    close: async () => {
      for (const ws of wss.clients) ws.terminate()
      wss.close()
      for (const child of children) child.kill('SIGKILL')
      children.clear()
      await Promise.all(
        [...servers].map(
          (openServer) => new Promise<void>((resolve) => openServer.close(() => resolve())),
        ),
      )
    },
  }
}

async function resolveRemoteFixture(): Promise<RemoteFixture> {
  const forced = process.env.OPEN_TERMINAL_TEST_MODE
  if (forced === 'real') {
    const real = await detectRealOpenTerminal()
    if (!real) throw new Error(`OPEN_TERMINAL_TEST_MODE=real but no server answered`)
    return real
  }
  const real = await detectRealOpenTerminal()
  if (real) return real
  return startFakeOpenTerminal()
}

/* ------------------------------------------------------------------------- */
/* Overseeker test helpers                                                    */
/* ------------------------------------------------------------------------- */

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

interface TestContext {
  db: Db
  app: FastifyInstance
  port: number
}

async function buildOverseeker(): Promise<TestContext> {
  const db = await createTestDb()
  const app = await buildApp(db)
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  if (!address || typeof address === 'string') throw new Error('expected a TCP address')
  return { db, app, port: (address as AddressInfo).port }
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
    payload: { email, password: 'password1234', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUser
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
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

async function createDevice(
  app: FastifyInstance,
  cookieHeader: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: Device; raw: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/devices', headers: { cookie: cookieHeader }, payload })
  return { status: res.statusCode, body: res.json() as Device, raw: res.body }
}

async function getJson(
  app: FastifyInstance,
  url: string,
  cookieHeader?: string,
): Promise<{ status: number; body: unknown; raw: string }> {
  const res = await app.inject({ method: 'GET', url, headers: cookieHeader ? { cookie: cookieHeader } : {} })
  let body: unknown = null
  try {
    body = res.json()
  } catch {
    body = null
  }
  return { status: res.statusCode, body, raw: res.body }
}

interface TerminalConnection {
  ws: WebSocket
  frames: TerminalServerFrame[]
  waitForOutput(predicate: (text: string) => boolean, timeoutMs?: number): Promise<void>
  close(): Promise<void>
}

async function connectTerminal(
  port: number,
  deviceId: string,
  cookieHeader: string,
): Promise<TerminalConnection> {
  const url = `ws://127.0.0.1:${port}/api/terminals/${encodeURIComponent(deviceId)}`
  const ws = new WebSocket(url, { headers: { cookie: cookieHeader } })
  const frames: TerminalServerFrame[] = []
  ws.on('message', (raw) => {
    try {
      frames.push(JSON.parse(raw.toString()) as TerminalServerFrame)
    } catch {
      // Only TerminalServerFrame JSON is sent by the route.
    }
  })
  ws.on('error', () => {})
  await new Promise<void>((resolve, reject) => {
    const onOpen = (): void => {
      cleanup()
      resolve()
    }
    const onError = (err: Error): void => {
      cleanup()
      reject(err)
    }
    function cleanup(): void {
      ws.off('open', onOpen)
      ws.off('error', onError)
    }
    ws.once('open', onOpen)
    ws.once('error', onError)
  })
  return {
    ws,
    frames,
    waitForOutput: (predicate, timeoutMs = 15_000) => {
      const deadline = Date.now() + timeoutMs
      const text = (): string =>
        frames
          .filter((frame): frame is Extract<TerminalServerFrame, { type: 'output' }> => frame.type === 'output')
          .map((frame) => frame.data)
          .join('')
      return (async () => {
        while (!predicate(text())) {
          if (Date.now() > deadline) {
            throw new Error(`timed out waiting for terminal output; got ${JSON.stringify(text().slice(-400))}`)
          }
          await new Promise((resolve) => setTimeout(resolve, 25))
        }
      })()
    },
    close: () =>
      new Promise((resolve) => {
        if (ws.readyState === WebSocket.CLOSED) {
          resolve()
          return
        }
        ws.once('close', () => resolve())
        ws.close()
      }),
  }
}

function sendFrame(ws: WebSocket, frame: TerminalClientFrame): void {
  ws.send(JSON.stringify(frame))
}

/** Wait for a WS handshake rejection and return the HTTP-level message. */
function terminalHandshakeError(port: number, deviceId: string, cookieHeader?: string): Promise<string> {
  const url = `ws://127.0.0.1:${port}/api/terminals/${encodeURIComponent(deviceId)}`
  const ws = new WebSocket(url, cookieHeader ? { headers: { cookie: cookieHeader } } : {})
  ws.on('error', () => {})
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('terminal handshake timed out')), 5000)
    ws.once('open', () => {
      clearTimeout(timer)
      ws.close()
      reject(new Error('terminal unexpectedly connected'))
    })
    ws.once('error', (err: Error) => {
      clearTimeout(timer)
      resolve(err.message)
    })
  })
}

/** Reserve then release a TCP port, so connecting to it is refused fast. */
async function unusedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

async function remoteTerminalCount(
  remote: RemoteFixture,
  deviceId: string,
  userId: string,
): Promise<number> {
  // Terminal sessions are keyed per user (overseeker-terminal-<device>-<user>).
  const headers: Record<string, string> = {
    'x-session-id': `overseeker-terminal-${deviceId}-${userId}`,
  }
  if (remote.token) headers[API_KEY_HEADER] = `Bearer ${remote.token}`
  const response = await fetch(`${remote.baseUrl}/api/terminals`, {
    headers,
    signal: AbortSignal.timeout(3000),
  })
  if (!response.ok) throw new Error(`upstream terminal list failed: HTTP ${response.status}`)
  const sessions = (await response.json()) as unknown
  return Array.isArray(sessions) ? sessions.length : 0
}

/* ------------------------------------------------------------------------- */
/* Tests                                                                     */
/* ------------------------------------------------------------------------- */

describe('devices.config_json migration', () => {
  it('adds config_json to a devices table created before it existed', async () => {
    const db = await createTestDb()
    // Simulate the legacy schema from docs/mvp-spec.md, before remote devices
    // existed (the current schema always has config_json).
    await db.exec('ALTER TABLE devices DROP COLUMN IF EXISTS config_json')
    await db.run(
      `INSERT INTO devices (id, org_id, name, kind, status, capabilities_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        'legacy-1',
        'org-1',
        'old mac',
        'local',
        'online',
        '{"terminal":true,"files":true,"harnesses":[]}',
        '2026-01-01T00:00:00.000Z',
      ],
    )

    await migrate(db)
    await migrate(db) // idempotent

    const columns = await db.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'devices'`,
    )
    expect(columns.map((column) => column.column_name)).toContain('config_json')

    const legacy = await db.get<DeviceRow>('SELECT * FROM devices WHERE id = $1', ['legacy-1'])
    expect(legacy).toBeDefined()
    expect(legacy?.config_json).toBeNull()
    expect(rowToDevice(legacy as DeviceRow)).not.toHaveProperty('config')

    // A legacy open-terminal row without settings stays unconfigured.
    const remoteRow: DeviceRow = { ...(legacy as DeviceRow), id: 'legacy-2', kind: 'open-terminal' }
    await db.run(
      `INSERT INTO devices (id, org_id, name, kind, status, capabilities_json, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        remoteRow.id,
        remoteRow.org_id,
        remoteRow.name,
        remoteRow.kind,
        remoteRow.status,
        remoteRow.capabilities_json,
        remoteRow.created_at,
      ],
    )
    const stored = await db.get<DeviceRow>('SELECT * FROM devices WHERE id = $1', ['legacy-2'])
    expect(stored).toBeDefined()
    expect(rowToDevice(stored as DeviceRow).config).toEqual({})
    expect(rowToDevice(stored as DeviceRow).hasToken).toBe(false)
    await db.close()
  })
})

describe('open-terminal devices', () => {
  let remote: RemoteFixture
  let tempDir: string
  let ctx: TestContext
  let alice: TestUser

  beforeAll(async () => {
    remote = await resolveRemoteFixture()
    tempDir = await mkdtemp(join(tmpdir(), 'overseeker-open-terminal-'))
    await writeFile(join(tempDir, 'hello.txt'), 'hello from a remote device\n', 'utf8')
    await mkdir(join(tempDir, 'sub'))
    await writeFile(join(tempDir, 'sub', 'nested.txt'), 'nested\n', 'utf8')
    await writeFile(join(tempDir, 'big.txt'), 'x'.repeat(1_200_000), 'utf8')
  })

  afterAll(async () => {
    await rm(tempDir, { recursive: true, force: true })
    await remote.close()
  })

  beforeEach(async () => {
    ctx = await buildOverseeker()
    alice = await registerUser(ctx.app, 'alice@example.com', 'Alice')
  })

  afterEach(async () => {
    await ctx.app.close()
    await ctx.db.close()
  })

  async function addRemoteDevice(token = remote.token): Promise<Device> {
    const created = await createDevice(ctx.app, alice.cookie, {
      name: 'remote box',
      kind: 'open-terminal',
      baseUrl: remote.baseUrl,
      token,
    })
    expect(created.status).toBe(200)
    return created.body
  }

  it('creates an open-terminal device with config.baseUrl + hasToken and never returns the token', async () => {
    const created = await createDevice(ctx.app, alice.cookie, {
      name: 'studio box',
      kind: 'open-terminal',
      baseUrl: `${remote.baseUrl}/`,
      token: remote.token,
    })

    expect(created.status).toBe(200)
    expect(created.body).toMatchObject({
      name: 'studio box',
      kind: 'open-terminal',
      orgId: alice.orgId,
      status: 'unknown',
    })
    expect(created.body.config).toEqual({ baseUrl: remote.baseUrl })
    expect(created.body.hasToken).toBe(true)
    expect(created.body.capabilities).toMatchObject({ terminal: true, files: true })
    expect(created.body).not.toHaveProperty('token')
    expect(created.raw).not.toContain(remote.token)
    expect(created.raw).not.toContain('token')

    // List responses are equally redacted, and only ciphertext is on disk.
    const listed = await getJson(ctx.app, '/api/devices', alice.cookie)
    expect(listed.status).toBe(200)
    expect(listed.raw).not.toContain(remote.token)
    expect((listed.body as Device[])[0].config).toEqual({ baseUrl: remote.baseUrl })

    const stored = await ctx.db.get<{ config_json: string }>(
      'SELECT config_json FROM devices WHERE id = $1',
      [created.body.id],
    )
    expect(stored?.config_json).not.toContain(remote.token)
    const config = JSON.parse(stored?.config_json ?? '{}') as Record<string, unknown>
    expect(config.baseUrl).toBe(remote.baseUrl)
    expect(config).not.toHaveProperty('token')
    expect(config.tokenCiphertext).toMatch(/^v1\./)
    expect(created.raw).not.toContain(String(config.tokenCiphertext))
    expect(listed.raw).not.toContain(String(config.tokenCiphertext))
  })

  it('keeps legacy plaintext config readable without exposing it', async () => {
    const device = await addRemoteDevice()
    await ctx.db.run('UPDATE devices SET config_json = $1 WHERE id = $2', [
      JSON.stringify({ baseUrl: remote.baseUrl, token: remote.token }),
      device.id,
    ])
    delete process.env[INSTANCE_SECRET_KEY_ENV]

    const listed = await getJson(ctx.app, '/api/devices', alice.cookie)
    expect(listed.status).toBe(200)
    expect(listed.raw).not.toContain(remote.token)
    expect((listed.body as Device[])[0]).toMatchObject({
      config: { baseUrl: remote.baseUrl },
      hasToken: true,
    })
    const files = await getJson(ctx.app, `/api/devices/${device.id}/files`, alice.cookie)
    expect(files.status).toBe(200)
    expect(files.raw).not.toContain(remote.token)
  })

  it('registers an open-terminal device without a baseUrl but reports it as unconfigured', async () => {
    const created = await createDevice(ctx.app, alice.cookie, { name: 'later box', kind: 'open-terminal' })

    expect(created.status).toBe(200)
    expect(created.body.config).toEqual({})
    expect(created.body.hasToken).toBe(false)
    expect(created.body.capabilities).toMatchObject({ terminal: false, files: false })
  })

  it('keeps local devices unchanged except for the default-denied terminal', async () => {
    const savedAllowLocalTerminal = process.env.OVERSEEKER_ALLOW_LOCAL_TERMINAL
    delete process.env.OVERSEEKER_ALLOW_LOCAL_TERMINAL
    try {
      const created = await createDevice(ctx.app, alice.cookie, { name: 'macbook', kind: 'local' })

      expect(created.status).toBe(200)
      expect(created.body.kind).toBe('local')
      expect(created.body.capabilities).toEqual({
        terminal: false,
        files: true,
        browser: false,
        desktop: false,
        harnesses: ['mock', 'opencode'],
      })
      expect(created.body).not.toHaveProperty('config')
      expect(created.body).not.toHaveProperty('hasToken')
      const stored = await ctx.db.get<{ config_json: string | null }>(
        'SELECT config_json FROM devices WHERE id = $1',
        [created.body.id],
      )
      expect(stored?.config_json).toBeNull()

      process.env.OVERSEEKER_ALLOW_LOCAL_TERMINAL = '1'
      const enabled = await createDevice(ctx.app, alice.cookie, { name: 'trusted hub', kind: 'local' })
      expect(enabled.status).toBe(200)
      expect(enabled.body.capabilities.terminal).toBe(true)
    } finally {
      if (savedAllowLocalTerminal === undefined) delete process.env.OVERSEEKER_ALLOW_LOCAL_TERMINAL
      else process.env.OVERSEEKER_ALLOW_LOCAL_TERMINAL = savedAllowLocalTerminal
    }
  })

  it('validates baseUrl and token input', async () => {
    const badScheme = await createDevice(ctx.app, alice.cookie, {
      name: 'box',
      kind: 'open-terminal',
      baseUrl: 'ftp://example.com',
    })
    expect(badScheme.status).toBe(400)

    const notAUrl = await createDevice(ctx.app, alice.cookie, {
      name: 'box',
      kind: 'open-terminal',
      baseUrl: 'not a url',
    })
    expect(notAUrl.status).toBe(400)

    for (const baseUrl of [
      'https://user:url-password@example.com',
      'https://example.com/?token=url-query-secret',
      'https://example.com/#url-fragment-secret',
      'https://example.com/not-an-origin',
    ]) {
      const rejected = await createDevice(ctx.app, alice.cookie, {
        name: 'box',
        kind: 'open-terminal',
        baseUrl,
      })
      expect(rejected.status).toBe(400)
      expect(rejected.raw).not.toContain(baseUrl)
      expect(rejected.raw).not.toContain('url-password')
      expect(rejected.raw).not.toContain('url-query-secret')
      expect(rejected.raw).not.toContain('url-fragment-secret')
    }

    const badToken = await createDevice(ctx.app, alice.cookie, {
      name: 'box',
      kind: 'open-terminal',
      baseUrl: remote.baseUrl,
      token: 42,
    })
    expect(badToken.status).toBe(400)
  })

  it('redacts configured URLs from adapter errors even for programmatic callers', async () => {
    const baseUrl = 'http://user:url-password@127.0.0.1:1/?token=url-query-secret'
    let message = ''
    try {
      await listOpenTerminalFiles({ baseUrl, token: 'adapter-device-secret' })
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toContain('open-terminal')
    expect(message).not.toContain(baseUrl)
    expect(message).not.toContain('url-password')
    expect(message).not.toContain('url-query-secret')
    expect(message).not.toContain('adapter-device-secret')
  })

  it('lists remote files through the device proxy', { timeout: 15_000 }, async () => {
    const device = await addRemoteDevice()

    const listed = await getJson(
      ctx.app,
      `/api/devices/${device.id}/files?path=${encodeURIComponent(tempDir)}`,
      alice.cookie,
    )
    expect(listed.status).toBe(200)
    const listing = listed.body as { path: string; entries: { name: string; path: string; type: string; size?: number }[] }
    expect(typeof listing.path).toBe('string')
    expect(listing.path.length).toBeGreaterThan(0)
    const hello = listing.entries.find((entry) => entry.name === 'hello.txt')
    expect(hello).toMatchObject({ type: 'file', path: expect.stringContaining('/hello.txt') })
    expect(hello?.size).toBe('hello from a remote device\n'.length)
    const sub = listing.entries.find((entry) => entry.name === 'sub')
    expect(sub).toMatchObject({ type: 'directory' })
    expect(sub?.path).toContain('/sub')

    // No path means the device root (Open Terminal's home/cwd).
    const root = await getJson(ctx.app, `/api/devices/${device.id}/files`, alice.cookie)
    expect(root.status).toBe(200)
    expect(Array.isArray((root.body as { entries: unknown[] }).entries)).toBe(true)
  })

  it('reads remote file contents through the device proxy', { timeout: 15_000 }, async () => {
    const device = await addRemoteDevice()
    const path = join(tempDir, 'hello.txt')

    const read = await getJson(
      ctx.app,
      `/api/devices/${device.id}/files/content?path=${encodeURIComponent(path)}`,
      alice.cookie,
    )
    expect(read.status).toBe(200)
    expect(read.body).toMatchObject({ path: expect.stringContaining('hello.txt'), content: 'hello from a remote device\n' })
  })

  it('maps missing files, directories and missing paths to client errors', { timeout: 15_000 }, async () => {
    const device = await addRemoteDevice()

    const missing = await getJson(
      ctx.app,
      `/api/devices/${device.id}/files/content?path=${encodeURIComponent(join(tempDir, 'nope.txt'))}`,
      alice.cookie,
    )
    expect(missing.status).toBe(404)

    const directory = await getJson(
      ctx.app,
      `/api/devices/${device.id}/files/content?path=${encodeURIComponent(tempDir)}`,
      alice.cookie,
    )
    expect(directory.status).toBe(400)
    expect((directory.body as { error: string }).error).toMatch(/director/i)

    const noPath = await getJson(ctx.app, `/api/devices/${device.id}/files/content`, alice.cookie)
    expect(noPath.status).toBe(400)
  })

  it('refuses oversized file contents with 413', { timeout: 15_000 }, async () => {
    const device = await addRemoteDevice()
    const read = await getJson(
      ctx.app,
      `/api/devices/${device.id}/files/content?path=${encodeURIComponent(join(tempDir, 'big.txt'))}`,
      alice.cookie,
    )
    expect(read.status).toBe(413)
  })

  it('maps an unreachable Open Terminal server to 502', async () => {
    const port = await unusedPort()
    const created = await createDevice(ctx.app, alice.cookie, {
      name: 'offline box',
      kind: 'open-terminal',
      baseUrl: `http://127.0.0.1:${port}`,
      token: 'irrelevant',
    })
    expect(created.status).toBe(200)

    const listed = await getJson(ctx.app, `/api/devices/${created.body.id}/files`, alice.cookie)
    expect(listed.status).toBe(502)
    expect((listed.body as { error: string }).error).toMatch(/unreachable|failed/i)
  })

  it('does not follow redirects or forward a device token to their target', async () => {
    let targetHits = 0
    const target = createServer((req, res) => {
      targetHits += 1
      sendJson(res, 200, { entries: [] })
    })
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', () => resolve()))
    const targetPort = (target.address() as AddressInfo).port
    const redirect = createServer((req, res) => {
      const location = new URL(req.url ?? '/', `http://127.0.0.1:${targetPort}`)
      res.writeHead(302, { location: location.toString() })
      res.end()
    })
    await new Promise<void>((resolve) => redirect.listen(0, '127.0.0.1', () => resolve()))
    const redirectPort = (redirect.address() as AddressInfo).port

    try {
      const created = await createDevice(ctx.app, alice.cookie, {
        name: 'redirecting box',
        kind: 'open-terminal',
        baseUrl: `http://127.0.0.1:${redirectPort}`,
        token: 'redirect-device-secret',
      })
      expect(created.status).toBe(200)
      const listed = await getJson(ctx.app, `/api/devices/${created.body.id}/files`, alice.cookie)
      expect(listed.status).toBe(502)
      expect(listed.raw).not.toContain('redirect-device-secret')
      expect(targetHits).toBe(0)
    } finally {
      await Promise.all([
        new Promise<void>((resolve) => redirect.close(() => resolve())),
        new Promise<void>((resolve) => target.close(() => resolve())),
      ])
    }
  })

  it('maps a device token rejected by Open Terminal to 502 without leaking it', async () => {
    const device = await addRemoteDevice('definitely-not-the-api-key')
    const listed = await getJson(ctx.app, `/api/devices/${device.id}/files`, alice.cookie)

    expect(listed.status).toBe(502)
    expect(listed.raw).not.toContain('definitely-not-the-api-key')
  })

  it('redacts a device token echoed by an upstream error', async () => {
    if (remote.mode !== 'fake') return
    const device = await addRemoteDevice()
    const listed = await getJson(
      ctx.app,
      `/api/devices/${device.id}/files?path=echo-authorization`,
      alice.cookie,
    )
    expect(listed.status).toBe(400)
    expect(listed.raw).not.toContain(remote.token)
    expect(listed.raw).toContain('[device credential]')
  })

  it('rejects anonymous, foreign and non-remote devices', async () => {
    const device = await addRemoteDevice()
    const bob = await registerUser(ctx.app, 'bob@example.com', 'Bob')
    expect(bob.orgId).not.toBe(alice.orgId)
    const filesUrl = `/api/devices/${device.id}/files?path=${encodeURIComponent(tempDir)}`
    const contentUrl = `/api/devices/${device.id}/files/content?path=${encodeURIComponent(join(tempDir, 'hello.txt'))}`

    for (const url of [filesUrl, contentUrl]) {
      expect((await getJson(ctx.app, url)).status).toBe(401)
      expect((await getJson(ctx.app, url, bob.cookie)).status).toBe(404)
    }

    // Per-user device isolation: a member of the same org who does not
    // own the device is a stranger to it — the same 404 as a foreign org.
    const carol = await registerUser(ctx.app, 'carol@example.com', 'Carol')
    await joinOrg(ctx.db, carol, alice.orgId, 'member')
    expect((await getJson(ctx.app, filesUrl, carol.cookie)).status).toBe(404)
    expect((await getJson(ctx.app, contentUrl, carol.cookie)).status).toBe(404)

    expect((await getJson(ctx.app, '/api/devices/no-such-device/files', alice.cookie)).status).toBe(404)

    const local = await createDevice(ctx.app, alice.cookie, { name: 'mac', kind: 'local' })
    expect(local.status).toBe(200)
    expect((await getJson(ctx.app, `/api/devices/${local.body.id}/files`, alice.cookie)).status).toBe(400)
    expect(
      (await getJson(ctx.app, `/api/devices/${local.body.id}/files/content?path=/etc/hosts`, alice.cookie)).status,
    ).toBe(400)

    const unconfigured = await createDevice(ctx.app, alice.cookie, { name: 'later', kind: 'open-terminal' })
    expect((await getJson(ctx.app, `/api/devices/${unconfigured.body.id}/files`, alice.cookie)).status).toBe(400)
  })

  it('rejects terminal upgrades for another user before the socket opens', async () => {
    const device = await addRemoteDevice()
    const bob = await registerUser(ctx.app, 'bob2@example.com', 'Bob Two')

    await expect(terminalHandshakeError(ctx.port, device.id, bob.cookie)).resolves.toContain('404')
    await expect(terminalHandshakeError(ctx.port, device.id)).resolves.toContain('401')
  })

  it('bridges a terminal WebSocket to the remote shell', { timeout: 20_000 }, async () => {
    const device = await addRemoteDevice()
    const terminal = await connectTerminal(ctx.port, device.id, alice.cookie)

    try {
      sendFrame(terminal.ws, { type: 'resize', cols: 120, rows: 40 })
      sendFrame(terminal.ws, { type: 'input', data: 'echo remote-$((1+1))\n' })

      await terminal.waitForOutput((text) => text.replace(/[\r\n]/g, '').includes('remote-2'))
      expect(
        terminal.frames.every((frame) => ['output', 'exit', 'error'].includes(frame.type)),
      ).toBe(true)
    } finally {
      await terminal.close()
    }
  })

  it('kills the remote shell when the browser disconnects', { timeout: 20_000 }, async () => {
    const device = await addRemoteDevice()
    expect(await remoteTerminalCount(remote, device.id, alice.id)).toBe(0)

    const terminal = await connectTerminal(ctx.port, device.id, alice.cookie)
    try {
      sendFrame(terminal.ws, { type: 'input', data: 'echo ready-$((2+2))\n' })
      await terminal.waitForOutput((text) => text.replace(/[\r\n]/g, '').includes('ready-4'))
      expect(await remoteTerminalCount(remote, device.id, alice.id)).toBe(1)
    } finally {
      await terminal.close()
    }

    // Closing the browser socket must DELETE the upstream terminal session.
    await waitUntil(async () => (await remoteTerminalCount(remote, device.id, alice.id)) === 0)
  })

  /**
   * The runbook smoke, in test form: add a remote device → list its files →
   * open a remote terminal → run `pwd`. It runs against the real Open
   * Terminal when the suite detected one (mode 'real'), otherwise against the
   * in-process fake; both speak the same protocol.
   */
  it('smoke: add device → list files → open terminal → pwd', { timeout: 20_000 }, async () => {
    const device = await addRemoteDevice()
    expect(device).toMatchObject({ kind: 'open-terminal', hasToken: true })
    expect(device.config?.baseUrl).toBe(remote.baseUrl)

    // The files pane's root request: no path means the remote home/cwd.
    const listing = await getJson(ctx.app, `/api/devices/${device.id}/files`, alice.cookie)
    expect(listing.status).toBe(200)
    expect(Array.isArray((listing.body as { entries: unknown[] }).entries)).toBe(true)

    const terminal = await connectTerminal(ctx.port, device.id, alice.cookie)
    try {
      sendFrame(terminal.ws, { type: 'resize', cols: 120, rows: 40 })
      sendFrame(terminal.ws, { type: 'input', data: 'pwd\n' })
      // Echo the shell's directory with a marker so the prompt (which also
      // shows it) cannot satisfy the assertion on its own. `$(pwd)` keeps this
      // portable across the interactive real shell and the fake's /bin/sh.
      sendFrame(terminal.ws, { type: 'input', data: 'echo "WB_PWD=$(pwd)"\n' })

      await terminal.waitForOutput((text) => /WB_PWD=\/[^\r\n]+/.test(text))
      const output = terminal.frames
        .filter((frame): frame is Extract<TerminalServerFrame, { type: 'output' }> => frame.type === 'output')
        .map((frame) => frame.data)
        .join('')
      const reported = /WB_PWD=(\/[^\r\n]+)/.exec(output)?.[1] ?? ''
      expect(reported.startsWith('/')).toBe(true)
      expect(reported.length).toBeGreaterThan(1)
    } finally {
      await terminal.close()
    }
  })
})
