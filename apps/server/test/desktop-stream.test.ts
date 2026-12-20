/**
 * Live desktop stream proxy tests (Scope A).
 *
 * Covers `GET /api/devices/:id/desktop/stream` against the real route module
 * and an in-process fake Open Terminal WebSocket upstream (the same fake-server
 * style as `test/remote.test.ts`, but hermetic — no real device is probed):
 *
 *   - the upstream handshake sends the device token as the first
 *     `{"type":"auth","token":…}` frame (and never in the URL);
 *   - binary region packets (six big-endian uint16 + JPEG bytes) are relayed to
 *     the viewer byte-for-byte;
 *   - viewer input JSON is forwarded upstream, every `frameAck` forced to
 *     `h264:false` (with `window` clamped to 1..3) so the device keeps encoding
 *     JPEG regions;
 *   - malformed viewer frames are dropped instead of reaching the device;
 *   - either side closing tears down the other;
 *   - auth/isolation: 401 anonymous, 404 unknown/foreign device, 400 local or
 *     unconfigured device — all before the upgrade and without touching the
 *     device; an unreachable/rejecting device ends the open viewer socket with
 *     one JSON error frame and never leaks the token.
 *
 * Run from `apps/server`: npx vitest run test/desktop-stream.test.ts
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import cookie from '@fastify/cookie'
import websocket from '@fastify/websocket'
import Fastify, { type FastifyInstance } from 'fastify'
import WebSocket, { WebSocketServer } from 'ws'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Device, SessionUser } from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerDesktopStreamRoutes } from '../src/routes/desktop-stream.js'
import { resetRateLimits } from '../src/rate-limit.js'

/* ------------------------------------------------------------------------- */
/* Fake Open Terminal desktop stream upstream                                */
/* ------------------------------------------------------------------------- */

const FAKE_TOKEN = 'fake-desktop-stream-token'
const WRONG_TOKEN = 'wrong-desktop-stream-token'
const TEST_ENV_KEYS = ['ALLOW_REGISTRATION', 'INSTANCE_SECRET_KEY'] as const
const TEST_INSTANCE_KEY = '0'.repeat(64)

/** Stand-in JPEG body; the proxy must relay it unchanged. */
const JPEG_BYTES = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from('fake-jpeg-region', 'utf8'),
  Buffer.from([0xff, 0xd9]),
])

/** Header width/height and region for the synthetic packet. */
const SCREEN_W = 1280
const SCREEN_H = 800
const REGION = { left: 120, top: 60, width: 320, height: 240 }

/**
 * A synthetic Open Terminal desktop packet: big-endian uint16
 * `[screenW, screenH, left, top, regionW, regionH]` followed by the JPEG bytes.
 */
function regionPacket(jpeg: Buffer = JPEG_BYTES): Buffer {
  const header = Buffer.alloc(12)
  header.writeUInt16BE(SCREEN_W, 0)
  header.writeUInt16BE(SCREEN_H, 2)
  header.writeUInt16BE(REGION.left, 4)
  header.writeUInt16BE(REGION.top, 6)
  header.writeUInt16BE(REGION.width, 8)
  header.writeUInt16BE(REGION.height, 10)
  return Buffer.concat([header, jpeg])
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function bufferFromRaw(raw: unknown): Buffer {
  if (Buffer.isBuffer(raw)) return raw
  if (Array.isArray(raw)) return Buffer.concat(raw as Buffer[])
  if (raw instanceof ArrayBuffer) return Buffer.from(raw)
  return Buffer.from(String(raw))
}

/** Poll until `predicate()` is true (or fail with `description`). */
async function waitFor(predicate: () => boolean, description: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

interface FakeDesktopStream {
  baseUrl: string
  token: string
  /** Number of upgrade requests that reached `/desktop/stream` since reset. */
  connections(): number
  /** Raw request URLs of those upgrades (path + query). */
  urls(): string[]
  authFrames(): unknown[]
  inputFrames(): Record<string, unknown>[]
  sockets(): Set<WebSocket>
  reset(): void
  broadcast(packet: Buffer): void
  closeAll(code?: number, reason?: string): void
  waitForAuth(count?: number, timeoutMs?: number): Promise<void>
  waitForInput(
    predicate: (frame: Record<string, unknown>) => boolean,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>>
  waitUntilNoSockets(timeoutMs?: number): Promise<void>
  close(): Promise<void>
}

/**
 * Minimal stand-in for `open-terminal run`'s `/desktop/stream` route: accepts a
 * socket, expects `{"type":"auth","token":…}` first (closing 4001 otherwise),
 * records later input frames and can push raw binary packets / close sockets.
 */
async function startFakeDesktopStream(): Promise<FakeDesktopStream> {
  let connectionCount = 0
  const urls: string[] = []
  const authFrames: unknown[] = []
  const inputFrames: Record<string, unknown>[] = []
  const sockets = new Set<WebSocket>()

  const server: Server = createServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ detail: 'Not Found' }))
  })
  const wss = new WebSocketServer({ noServer: true })

  server.on('upgrade', (req, socket, head) => {
    const requestUrl = req.url ?? '/'
    urls.push(requestUrl)
    const url = new URL(requestUrl, 'http://127.0.0.1')
    if (url.pathname !== '/desktop/stream') {
      socket.destroy()
      return
    }
    connectionCount += 1
    wss.handleUpgrade(req, socket, head, (ws) => attachViewer(ws))
  })

  function attachViewer(ws: WebSocket): void {
    sockets.add(ws)
    let authenticated = false
    const authTimer = setTimeout(() => ws.close(4001, 'Auth timeout'), 5000)

    ws.on('message', (raw, isBinary) => {
      if (isBinary) return
      let frame: unknown
      try {
        frame = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (!authenticated) {
        if (isRecord(frame) && frame.type === 'auth' && frame.token === FAKE_TOKEN) {
          authenticated = true
          clearTimeout(authTimer)
          authFrames.push(frame)
          return
        }
        ws.close(4001, 'Invalid API key')
        return
      }
      if (isRecord(frame)) inputFrames.push(frame)
    })

    const forget = (): void => {
      clearTimeout(authTimer)
      sockets.delete(ws)
    }
    ws.on('close', forget)
    ws.on('error', forget)
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address() as AddressInfo

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    token: FAKE_TOKEN,
    connections: () => connectionCount,
    urls: () => urls,
    authFrames: () => authFrames,
    inputFrames: () => inputFrames,
    sockets: () => sockets,
    reset() {
      connectionCount = 0
      urls.length = 0
      authFrames.length = 0
      inputFrames.length = 0
    },
    broadcast(packet: Buffer) {
      for (const ws of sockets) {
        if (ws.readyState === WebSocket.OPEN) ws.send(packet, { binary: true })
      }
    },
    closeAll(code = 1000, reason = 'stream ended') {
      for (const ws of sockets) {
        if (ws.readyState === WebSocket.OPEN) ws.close(code, reason)
      }
    },
    async waitForAuth(count = 1, timeoutMs = 10_000) {
      await waitFor(() => authFrames.length >= count, `${count} auth frame(s)`, timeoutMs)
    },
    async waitForInput(predicate, timeoutMs = 10_000) {
      await waitFor(() => inputFrames.some(predicate), 'a relayed input frame', timeoutMs)
      return inputFrames.find(predicate) as Record<string, unknown>
    },
    async waitUntilNoSockets(timeoutMs = 10_000) {
      await waitFor(() => sockets.size === 0, 'the upstream socket to close', timeoutMs)
    },
    async close() {
      for (const ws of sockets) ws.terminate()
      sockets.clear()
      await new Promise<void>((resolve) => {
        wss.close(() => resolve())
      })
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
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
  const app = Fastify()
  await app.register(cookie)
  await app.register(websocket)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  registerDesktopStreamRoutes(app, db)
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address()
  if (!address || typeof address === 'string') throw new Error('expected a TCP address')
  return { db, app, port: address.port }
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

/** Reserve then release a TCP port, so connecting to it is refused fast. */
async function unusedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

function streamUrl(port: number, deviceId: string): string {
  return `ws://127.0.0.1:${port}/api/devices/${encodeURIComponent(deviceId)}/desktop/stream`
}

interface TestViewer {
  ws: WebSocket
  binaryFrames: Buffer[]
  textFrames: string[]
  closed: Promise<{ code: number; reason: string }>
  waitForBinary(count?: number, timeoutMs?: number): Promise<Buffer>
  waitForText(predicate: (text: string) => boolean, timeoutMs?: number): Promise<string>
  waitForClose(timeoutMs?: number): Promise<{ code: number; reason: string }>
  close(): Promise<void>
}

/** Connect a viewer socket as the browser would (session cookie in the handshake). */
async function connectViewer(
  port: number,
  deviceId: string,
  cookieHeader?: string,
): Promise<TestViewer> {
  const ws = new WebSocket(streamUrl(port, deviceId), cookieHeader ? { headers: { cookie: cookieHeader } } : {})
  const binaryFrames: Buffer[] = []
  const textFrames: string[] = []
  ws.on('message', (raw, isBinary) => {
    if (isBinary) binaryFrames.push(bufferFromRaw(raw))
    else textFrames.push(raw.toString())
  })
  ws.on('error', () => {
    // Handshake failures are asserted through the `error`/`close` handlers below.
  })
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }))
  })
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
    binaryFrames,
    textFrames,
    closed,
    async waitForBinary(count = 1, timeoutMs = 10_000) {
      await waitFor(() => binaryFrames.length >= count, `${count} binary frame(s)`, timeoutMs)
      return binaryFrames[count - 1] as Buffer
    },
    async waitForText(predicate, timeoutMs = 10_000) {
      await waitFor(() => textFrames.some(predicate), 'a text frame', timeoutMs)
      return textFrames.find(predicate) as string
    },
    waitForClose(timeoutMs = 10_000) {
      return Promise.race([
        closed,
        new Promise<{ code: number; reason: string }>((_resolve, reject) => {
          setTimeout(() => reject(new Error('timed out waiting for the viewer socket to close')), timeoutMs)
        }),
      ])
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve())
        ws.close()
      })
    },
  }
}

/** Wait for a WS handshake rejection and return the HTTP-level error message. */
function handshakeError(port: number, deviceId: string, cookieHeader?: string): Promise<string> {
  const ws = new WebSocket(streamUrl(port, deviceId), cookieHeader ? { headers: { cookie: cookieHeader } } : {})
  ws.on('error', () => {})
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('desktop stream handshake timed out')), 5000)
    ws.once('open', () => {
      clearTimeout(timer)
      ws.close()
      reject(new Error('desktop stream unexpectedly connected'))
    })
    ws.once('error', (err: Error) => {
      clearTimeout(timer)
      resolve(err.message)
    })
  })
}

/* ------------------------------------------------------------------------- */
/* Suite                                                                     */
/* ------------------------------------------------------------------------- */

describe('live desktop stream proxy', () => {
  let fake: FakeDesktopStream
  let ctx: TestContext
  let alice: TestUser
  let savedEnv: Map<string, string | undefined>
  const openViewers = new Set<TestViewer>()

  beforeAll(async () => {
    fake = await startFakeDesktopStream()
  })

  afterAll(async () => {
    await fake.close()
  })

  beforeEach(async () => {
    savedEnv = new Map(TEST_ENV_KEYS.map((key) => [key, process.env[key]]))
    process.env.ALLOW_REGISTRATION = '1'
    process.env.INSTANCE_SECRET_KEY = TEST_INSTANCE_KEY
    resetRateLimits()
    fake.reset()
    ctx = await buildOverseeker()
    alice = await registerUser(ctx.app, 'alice@example.com', 'Alice')
  })

  afterEach(async () => {
    for (const viewer of openViewers) await viewer.close().catch(() => undefined)
    openViewers.clear()
    await fake.waitUntilNoSockets(5000).catch(() => undefined)
    await ctx.app.close()
    await ctx.db.close()
    for (const key of TEST_ENV_KEYS) {
      const value = savedEnv.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  async function addRemoteDevice(options: { baseUrl?: string; token?: string } = {}): Promise<Device> {
    return addDevice(ctx.app, alice.cookie, {
      name: 'stream box',
      kind: 'open-terminal',
      baseUrl: options.baseUrl ?? fake.baseUrl,
      token: options.token ?? fake.token,
    })
  }

  async function view(device: Device, cookieHeader: string = alice.cookie): Promise<TestViewer> {
    const viewer = await connectViewer(ctx.port, device.id, cookieHeader)
    openViewers.add(viewer)
    return viewer
  }

  describe('protocol relay', () => {
    it('sends the device token as the first auth frame and never in the URL', async () => {
      const device = await addRemoteDevice()
      await view(device)

      await fake.waitForAuth(1)
      expect(fake.authFrames()).toEqual([{ type: 'auth', token: FAKE_TOKEN }])
      // The upstream upgrade path is the plain desktop stream path: no query
      // string, so the token cannot leak into device/proxy logs or URLs.
      expect(fake.urls()).toEqual(['/desktop/stream'])
      expect(fake.connections()).toBe(1)
    })

    it('relays a JPEG region packet to the viewer byte-for-byte', async () => {
      const device = await addRemoteDevice()
      const viewer = await view(device)
      await fake.waitForAuth(1)

      const packet = regionPacket()
      fake.broadcast(packet)

      const received = await viewer.waitForBinary(1)
      expect(received.equals(packet)).toBe(true)
      // Decode the header to prove the synthetic packet shape matches the
      // protocol (screenW, screenH, left, top, regionW, regionH).
      expect([...received.subarray(0, 12)].length).toBe(12)
      expect(received.readUInt16BE(0)).toBe(SCREEN_W)
      expect(received.readUInt16BE(2)).toBe(SCREEN_H)
      expect(received.readUInt16BE(4)).toBe(REGION.left)
      expect(received.readUInt16BE(6)).toBe(REGION.top)
      expect(received.readUInt16BE(8)).toBe(REGION.width)
      expect(received.readUInt16BE(10)).toBe(REGION.height)
      expect(received.subarray(12).equals(JPEG_BYTES)).toBe(true)
    })

    it('relays several region packets in order', async () => {
      const device = await addRemoteDevice()
      const viewer = await view(device)
      await fake.waitForAuth(1)

      const first = regionPacket(Buffer.from('first-jpeg', 'utf8'))
      const second = regionPacket(Buffer.from('second-jpeg', 'utf8'))
      fake.broadcast(first)
      fake.broadcast(second)

      await viewer.waitForBinary(2)
      expect(viewer.binaryFrames[0]?.equals(first)).toBe(true)
      expect(viewer.binaryFrames[1]?.equals(second)).toBe(true)
    })

    it('forwards mouse, key, paste and release input frames unchanged', async () => {
      const device = await addRemoteDevice()
      const viewer = await view(device)
      await fake.waitForAuth(1)

      const mouse = { type: 'mouse', x: 42, y: 24, buttons: 1, deltaX: 0, deltaY: 0, scrollX: 0, scrollY: 0 }
      const key = { type: 'key', code: 'KeyA', down: true, shift: false }
      const paste = { type: 'paste', text: 'hello' }
      const release = { type: 'release' }

      viewer.ws.send(JSON.stringify(mouse))
      viewer.ws.send(JSON.stringify(key))
      viewer.ws.send(JSON.stringify(paste))
      viewer.ws.send(JSON.stringify(release))

      await fake.waitForInput((frame) => frame.type === 'release')
      expect(fake.inputFrames()).toEqual([mouse, key, paste, release])
    })

    it('forces frameAck.h264 to false so the device keeps sending JPEG regions', async () => {
      const device = await addRemoteDevice()
      const viewer = await view(device)
      await fake.waitForAuth(1)

      viewer.ws.send(JSON.stringify({ type: 'frameAck', window: 2, h264: true, extra: 'ignored' }))

      const ack = await fake.waitForInput((frame) => frame.type === 'frameAck')
      expect(ack).toEqual({ type: 'frameAck', window: 2, h264: false })
    })

    it('clamps an out-of-range frameAck window to the device-accepted 1..3', async () => {
      const device = await addRemoteDevice()
      const viewer = await view(device)
      await fake.waitForAuth(1)

      viewer.ws.send(JSON.stringify({ type: 'frameAck', window: 9, h264: true }))
      await fake.waitForInput((frame) => frame.type === 'frameAck' && frame.window === 3)
      viewer.ws.send(JSON.stringify({ type: 'frameAck', window: 0, h264: false }))
      await fake.waitForInput((frame) => frame.type === 'frameAck' && frame.window === 1)

      expect(fake.inputFrames()).toEqual([
        { type: 'frameAck', window: 3, h264: false },
        { type: 'frameAck', window: 1, h264: false },
      ])
    })

    it('drops malformed viewer frames instead of forwarding them', async () => {
      const device = await addRemoteDevice()
      const viewer = await view(device)
      await fake.waitForAuth(1)

      viewer.ws.send('not json')
      viewer.ws.send(JSON.stringify([1, 2, 3]))
      viewer.ws.send(JSON.stringify('a string'))
      viewer.ws.send('null')
      // Let the proxy process those frames before sending a real one.
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(fake.inputFrames()).toEqual([])

      viewer.ws.send(JSON.stringify({ type: 'mouse', x: 1, y: 2, buttons: 0 }))
      await fake.waitForInput((frame) => frame.type === 'mouse')
      expect(fake.inputFrames()).toHaveLength(1)
    })
  })

  describe('teardown', () => {
    it('closes the upstream socket when the viewer disconnects', async () => {
      const device = await addRemoteDevice()
      const viewer = await view(device)
      await fake.waitForAuth(1)
      expect(fake.sockets().size).toBe(1)

      await viewer.close()

      await fake.waitUntilNoSockets(5000)
      expect(fake.sockets().size).toBe(0)
    })

    it('closes the viewer when the device ends the stream normally', async () => {
      const device = await addRemoteDevice()
      const viewer = await view(device)
      await fake.waitForAuth(1)

      fake.closeAll(1000, 'stream ended')

      const closed = await viewer.waitForClose()
      expect(closed.code).toBe(1000)
    })

    it('closes the viewer with 1011 when the device drops the stream', async () => {
      const device = await addRemoteDevice()
      const viewer = await view(device)
      await fake.waitForAuth(1)

      fake.closeAll(1012, 'device going away')

      const closed = await viewer.waitForClose()
      expect(closed.code).toBe(1011)
    })

    it('is a no-op when the viewer closes before the device answers', async () => {
      const device = await addRemoteDevice()
      const viewer = await view(device)
      // Close immediately: the proxy may still be awaiting the upstream open.
      await viewer.close()
      await fake.waitUntilNoSockets(5000).catch(() => undefined)
      expect(fake.sockets().size).toBe(0)
    })
  })

  describe('authorization before the upgrade', () => {
    it('rejects an anonymous handshake with 401 and never contacts the device', async () => {
      const device = await addRemoteDevice()

      const message = await handshakeError(ctx.port, device.id)
      expect(message).toMatch(/401/)
      expect(fake.connections()).toBe(0)
    })

    it("rejects another user's device with 404 and never contacts the device", async () => {
      const device = await addRemoteDevice()
      const bob = await registerUser(ctx.app, 'bob@example.com', 'Bob')

      const message = await handshakeError(ctx.port, device.id, bob.cookie)
      expect(message).toMatch(/404/)
      expect(fake.connections()).toBe(0)
    })

    it('rejects an unknown device with 404', async () => {
      const message = await handshakeError(ctx.port, 'does-not-exist', alice.cookie)
      expect(message).toMatch(/404/)
      expect(fake.connections()).toBe(0)
    })

    it('rejects a local device with 400', async () => {
      const device = await addDevice(ctx.app, alice.cookie, { name: 'macbook', kind: 'local' })

      const message = await handshakeError(ctx.port, device.id, alice.cookie)
      expect(message).toMatch(/400/)
      expect(fake.connections()).toBe(0)
    })

    it('rejects an unconfigured open-terminal device with 400', async () => {
      const device = await addDevice(ctx.app, alice.cookie, { name: 'later box', kind: 'open-terminal' })

      const message = await handshakeError(ctx.port, device.id, alice.cookie)
      expect(message).toMatch(/400/)
      expect(fake.connections()).toBe(0)
    })
  })

  describe('authorization after the upgrade', () => {
    it('closes the viewer and upstream after logout and refuses further actions', async () => {
      const device = await addRemoteDevice()
      const viewer = await view(device)
      await fake.waitForAuth(1)

      const logout = await ctx.app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { cookie: alice.cookie },
      })
      expect(logout.statusCode).toBe(200)

      const closed = await viewer.waitForClose(12_000)
      expect(closed.code).toBe(1008)
      await fake.waitUntilNoSockets(5000)
      expect(viewer.ws.readyState).not.toBe(WebSocket.OPEN)

      const actionsBefore = fake.inputFrames().length
      viewer.ws.send(JSON.stringify({ type: 'key', code: 'KeyX', down: true }))
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(fake.inputFrames()).toHaveLength(actionsBefore)
    })

    it('closes the viewer and upstream when the member is removed from the org', async () => {
      const bob = await registerUser(ctx.app, 'bob@example.com', 'Bob')
      const device = await addDevice(ctx.app, bob.cookie, {
        name: 'bob stream box',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: fake.token,
      })
      const viewer = await view(device, bob.cookie)
      await fake.waitForAuth(1)

      await ctx.db.run('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [bob.orgId, bob.id])

      const closed = await viewer.waitForClose(12_000)
      expect(closed.code).toBe(1008)
      await fake.waitUntilNoSockets(5000)
      expect(fake.sockets().size).toBe(0)
    })

    it('enforces absolute session expiry even without another viewer action', async () => {
      const device = await addRemoteDevice()
      const viewer = await view(device)
      await fake.waitForAuth(1)

      await ctx.db.run('UPDATE sessions SET expires_at = $1 WHERE user_id = $2', [
        new Date(Date.now() - 1000).toISOString(),
        alice.id,
      ])

      const closed = await viewer.waitForClose(12_000)
      expect(closed.code).toBe(1008)
      await fake.waitUntilNoSockets(5000)
    })
  })

  describe('upstream failures after the upgrade', () => {
    it('reports an unreachable device without leaking the token', async () => {
      const token = 'unreachable-device-secret-token'
      const device = await addRemoteDevice({ baseUrl: `http://127.0.0.1:${await unusedPort()}`, token })
      const viewer = await view(device)

      const error = await viewer.waitForText((text) => text.includes('error'))
      expect(JSON.parse(error)).toEqual({
        type: 'error',
        message: 'open-terminal desktop stream unavailable',
      })
      // No token, no upstream credential, in anything the viewer saw.
      expect(viewer.textFrames.join('')).not.toContain(token)
      expect(error).not.toContain(token)

      const closed = await viewer.waitForClose()
      expect(closed.code).toBe(1011)
    })

    it('closes the viewer when the device rejects the token', async () => {
      const device = await addRemoteDevice({ token: WRONG_TOKEN })
      const viewer = await view(device)

      const closed = await viewer.waitForClose()
      expect(closed.code).toBe(1011)
      expect(viewer.binaryFrames).toHaveLength(0)
      expect(viewer.textFrames.join('')).not.toContain(WRONG_TOKEN)
      expect(fake.authFrames()).toEqual([])
    })
  })
})
