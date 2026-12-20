/**
 * Terminal tests: WebSocket PTY bridge + auth/isolation over @fastify/websocket.
 *
 * Starts a real Fastify server on an ephemeral port, then drives the terminal
 * socket with the `ws` client using the `wb_session` cookie, as the browser
 * would. Spec: docs/mvp-spec.md "Terminal".
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import cookie from '@fastify/cookie'
import websocket from '@fastify/websocket'
import Fastify, { type FastifyInstance } from 'fastify'
import WebSocket from 'ws'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Device, TerminalClientFrame, TerminalServerFrame } from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerTerminalRoutes } from '../src/routes/terminal.js'
import { resetRateLimits } from '../src/rate-limit.js'
import {
  LOCAL_TERMINAL_DISABLED,
  buildLocalTerminalEnv,
  localTerminalCwd,
  openLocalTerminal,
} from '../src/device/local.js'

const TEST_ENV_KEYS = [
  'ALLOW_REGISTRATION',
  'NODE_ENV',
  'OVERSEEKER_ALLOW_LOCAL_TERMINAL',
  'OVERSEEKER_WORKSPACE_ROOT',
  'DATABASE_URL',
  'INSTANCE_SECRET_KEY',
  'OIDC_CLIENT_SECRET',
] as const

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

interface TerminalConnection {
  ws: WebSocket
  frames: TerminalServerFrame[]
  waitFor(predicate: (frames: TerminalServerFrame[]) => boolean, timeoutMs?: number): Promise<void>
  waitForClose(timeoutMs?: number): Promise<{ code: number; reason: string }>
  close(): Promise<void>
}

async function buildApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify()
  await app.register(cookie)
  await app.register(websocket)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  registerTerminalRoutes(app, db)
  await app.ready()
  return app
}

async function listen(app: FastifyInstance): Promise<number> {
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  if (!address || typeof address === 'string') throw new Error('expected a TCP address')
  return address.port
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
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function addDevice(
  app: FastifyInstance,
  cookieHeader: string,
  payload: Record<string, unknown>,
): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: cookieHeader },
    payload,
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Device
}

/** Connect as a browser would; rejects when the upgrade is refused. */
async function connectTerminal(
  port: number,
  deviceId: string,
  options: { cookie?: string } = {},
): Promise<TerminalConnection> {
  const url = `ws://127.0.0.1:${port}/api/terminals/${encodeURIComponent(deviceId)}`
  const headers: Record<string, string> = options.cookie ? { cookie: options.cookie } : {}
  const ws = new WebSocket(url, { headers })
  const frames: TerminalServerFrame[] = []
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }))
  })

  ws.on('message', (raw) => {
    try {
      frames.push(JSON.parse(raw.toString()) as TerminalServerFrame)
    } catch {
      // Ignore non-JSON noise; the route only sends TerminalServerFrame.
    }
  })
  // Keep a permanent listener so late socket errors never go unhandled.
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
    waitFor: (predicate, timeoutMs = 15_000) => waitForFrames(frames, predicate, timeoutMs),
    waitForClose: (timeoutMs = 12_000) =>
      Promise.race([
        closed,
        new Promise<{ code: number; reason: string }>((_resolve, reject) => {
          setTimeout(() => reject(new Error('timed out waiting for terminal revocation close')), timeoutMs)
        }),
      ]),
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

async function waitForFrames(
  frames: TerminalServerFrame[],
  predicate: (frames: TerminalServerFrame[]) => boolean,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate(frames)) {
    if (Date.now() > deadline) {
      const text = frames.map((f) => (f.type === 'output' ? f.data : f.type)).join('')
      throw new Error(`timed out waiting for terminal output; got: ${JSON.stringify(text.slice(-400))}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function send(ws: WebSocket, frame: TerminalClientFrame): void {
  ws.send(JSON.stringify(frame))
}

/** Terminal output with line-wrap points removed, so a long cwd stays contiguous. */
function outputText(frames: TerminalServerFrame[]): string {
  return frames
    .filter((frame): frame is Extract<TerminalServerFrame, { type: 'output' }> => frame.type === 'output')
    .map((frame) => frame.data)
    .join('')
    .replace(/[\r\n]/g, '')
}

describe('terminal websocket', () => {
  let app: FastifyInstance
  let db: Db
  let port: number
  let alice: TestUser
  let savedEnv: Map<string, string | undefined>

  beforeEach(async () => {
    savedEnv = new Map(TEST_ENV_KEYS.map((key) => [key, process.env[key]]))
    // Local PTYs are an explicit test-only opt-in. One test below removes this
    // again to prove the production/default route remains closed.
    process.env.OVERSEEKER_ALLOW_LOCAL_TERMINAL = '1'
    process.env.ALLOW_REGISTRATION = '1'
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db)
    port = await listen(app)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    for (const key of TEST_ENV_KEYS) {
      const value = savedEnv.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  it('streams an explicitly enabled local PTY with scrubbed env and configured cwd', async () => {
    const workspace = await mkdtemp(join(tmpdir(), 'overseeker-local-terminal-'))
    process.env.OVERSEEKER_WORKSPACE_ROOT = workspace
    process.env.DATABASE_URL = 'postgres://tenant-canary:password@example.test/hub'
    process.env.INSTANCE_SECRET_KEY = 'instance-secret-canary'
    process.env.OIDC_CLIENT_SECRET = 'oidc-secret-canary'
    const device = await addDevice(app, alice.cookie, { name: 'alice-mac', kind: 'local' })
    let terminal: TerminalConnection | null = null

    try {
      terminal = await connectTerminal(port, device.id, { cookie: alice.cookie })
      // A wide PTY plus newline-stripping keeps long values contiguous.
      send(terminal.ws, { type: 'resize', cols: 240, rows: 50 })
      send(terminal.ws, {
        type: 'input',
        data: [
          'printf "WB_CWD=%s\\n" "$(pwd)"',
          'printf "WB_HOME=%s\\n" "$HOME"',
          'printf "WB_DATABASE_URL=%s\\n" "${DATABASE_URL-unset}"',
          'printf "WB_INSTANCE_SECRET=%s\\n" "${INSTANCE_SECRET_KEY-unset}"',
          'printf "WB_OIDC_SECRET=%s\\n" "${OIDC_CLIENT_SECRET-unset}"',
        ].join('; ') + '\n',
      })

      await terminal.waitFor((frames) => outputText(frames).includes('WB_OIDC_SECRET=unset'))
      const output = outputText(terminal.frames)
      expect(output).toContain(`WB_CWD=${workspace}`)
      expect(output).toContain('WB_HOME=')
      expect(output).toContain('WB_DATABASE_URL=unset')
      expect(output).toContain('WB_INSTANCE_SECRET=unset')
      expect(output).toContain('WB_OIDC_SECRET=unset')
      expect(output).not.toContain('instance-secret-canary')
      expect(output).not.toContain('oidc-secret-canary')
      expect(output).not.toContain('tenant-canary')

      // Only server frames from shared types are sent.
      expect(terminal.frames.every((frame) => ['output', 'exit', 'error'].includes(frame.type))).toBe(true)
    } finally {
      if (terminal) await terminal.close()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it('denies the built-in local shell by default in production, including direct callers', async () => {
    delete process.env.OVERSEEKER_ALLOW_LOCAL_TERMINAL
    process.env.NODE_ENV = 'production'

    // NEW-1: creating a kind:'local' device in production without opt-in is denied (403)
    const blockedCreate = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: { name: 'alice-mac', kind: 'local' },
    })
    expect(blockedCreate.statusCode).toBe(403)

    // Pre-existing legacy local device row is still denied on WebSocket upgrade
    const deviceId = 'legacy-local-term'
    await db.run(
      `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
       VALUES ($1, $2, $3, 'alice-mac', 'local', 'online', $4, NULL, $5)`,
      [
        deviceId,
        alice.orgId,
        alice.id,
        JSON.stringify({ terminal: false, files: true, browser: false, desktop: false, harnesses: ['opencode'] }),
        new Date().toISOString(),
      ],
    )

    await expect(connectTerminal(port, deviceId, { cookie: alice.cookie })).rejects.toThrow(
      /Unexpected server response: 403/,
    )
    expect(() => openLocalTerminal()).toThrow(LOCAL_TERMINAL_DISABLED)
  })

  it('copies only allowlisted shell values and ignores even explicit secret overrides', () => {
    expect(
      buildLocalTerminalEnv(
        {
          PATH: '/safe/bin',
          HOME: '/home/safe',
          SHELL: '/bin/bash',
          LANG: 'C',
          TERM: 'xterm',
          DATABASE_URL: 'postgres://secret',
          INSTANCE_SECRET_KEY: 'instance-secret',
          OIDC_CLIENT_SECRET: 'oidc-secret',
        },
        { LANG: 'C.UTF-8', DATABASE_URL: 'postgres://override', INSTANCE_SECRET_KEY: 'override' },
        'linux',
      ),
    ).toEqual({
      PATH: '/safe/bin',
      HOME: '/home/safe',
      SHELL: '/bin/bash',
      LANG: 'C.UTF-8',
      TERM: 'xterm',
    })
    expect(localTerminalCwd({ OVERSEEKER_WORKSPACE_ROOT: '/configured/workspace' })).toBe(
      '/configured/workspace',
    )
    expect(localTerminalCwd({})).toBe(homedir())
  })

  it('rejects a second user from another org', async () => {
    const device = await addDevice(app, alice.cookie, { name: 'alice-mac', kind: 'local' })
    const bob = await registerUser(app, 'bob@example.com', 'Bob')
    expect(bob.orgId).not.toBe(alice.orgId)

    await expect(connectTerminal(port, device.id, { cookie: bob.cookie })).rejects.toThrow(
      /Unexpected server response: 404/,
    )
  })

  it('rejects an unauthenticated connection', async () => {
    const device = await addDevice(app, alice.cookie, { name: 'alice-mac', kind: 'local' })

    await expect(connectTerminal(port, device.id)).rejects.toThrow(/Unexpected server response: 401/)
  })

  it('revokes an upgraded terminal after logout and refuses further input', async () => {
    const device = await addDevice(app, alice.cookie, { name: 'alice-mac', kind: 'local' })
    const terminal = await connectTerminal(port, device.id, { cookie: alice.cookie })
    try {
      const logout = await app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { cookie: alice.cookie },
      })
      expect(logout.statusCode).toBe(200)

      const closed = await terminal.waitForClose()
      expect(closed.code).toBe(1008)
      expect(terminal.ws.readyState).not.toBe(WebSocket.OPEN)
      // Sending on a revoked/closed socket cannot reach the PTY action queue.
      expect(() => send(terminal.ws, { type: 'input', data: 'echo must-not-run\n' })).not.toThrow()
      expect(terminal.frames.some((frame) => frame.type === 'output' && frame.data.includes('must-not-run'))).toBe(
        false,
      )
    } finally {
      await terminal.close()
    }
  })

  it('revokes an upgraded terminal when the member is removed from the org', async () => {
    const bob = await registerUser(app, 'bob@example.com', 'Bob')
    const device = await addDevice(app, bob.cookie, { name: 'bob-mac', kind: 'local' })
    const terminal = await connectTerminal(port, device.id, { cookie: bob.cookie })
    try {
      await db.run('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [bob.orgId, bob.id])

      const closed = await terminal.waitForClose()
      expect(closed.code).toBe(1008)
      expect(terminal.ws.readyState).not.toBe(WebSocket.OPEN)
    } finally {
      await terminal.close()
    }
  })

  it('reports the open-terminal stub for non-local devices', async () => {
    const device = await addDevice(app, alice.cookie, { name: 'remote-box', kind: 'open-terminal' })
    const terminal = await connectTerminal(port, device.id, { cookie: alice.cookie })

    try {
      await terminal.waitFor((frames) => frames.length > 0)
      expect(terminal.frames[0]).toEqual({ type: 'error', message: 'open-terminal adapter not implemented' })
    } finally {
      await terminal.close()
    }
  })
})
