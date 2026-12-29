/**
 * Live desktop stream error-forwarding, redaction, and first-frame watchdog tests.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import cookie from '@fastify/cookie'
import websocket from '@fastify/websocket'
import Fastify, { type FastifyInstance } from 'fastify'
import WebSocket, { WebSocketServer } from 'ws'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Device, SessionUser } from '@morehelm/shared'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import {
  DESKTOP_STREAM_FIRST_FRAME_TIMEOUT_MESSAGE,
  extractUpstreamDesktopError,
  registerDesktopStreamRoutes,
  sanitizeDesktopStreamError,
} from '../src/routes/desktop-stream.js'
import { resetRateLimits } from '../src/rate-limit.js'

const FAKE_TOKEN = 'fake-stream-err-token-999'
const TEST_INSTANCE_KEY = 'a'.repeat(64)

const JPEG_PACKET = Buffer.concat([
  (() => {
    const header = Buffer.alloc(12)
    header.writeUInt16BE(1280, 0)
    header.writeUInt16BE(720, 2)
    header.writeUInt16BE(0, 4)
    header.writeUInt16BE(0, 6)
    header.writeUInt16BE(100, 8)
    header.writeUInt16BE(100, 10)
    return header
  })(),
  Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

interface ControlledUpstream {
  baseUrl: string
  mode: 'silent' | 'text-error' | 'close-reason' | 'send-frame'
  textPayload: string
  closeCode: number
  closeReason: string
  sockets: Set<WebSocket>
  close(): Promise<void>
}

async function startControlledUpstream(): Promise<ControlledUpstream> {
  const state: ControlledUpstream = {
    baseUrl: '',
    mode: 'silent',
    textPayload: JSON.stringify({
      type: 'error',
      message: `Session 0 capture failed with Bearer super-secret-jwt and ${FAKE_TOKEN}`,
    }),
    closeCode: 4002,
    closeReason: 'Windows Session 0 has no interactive display',
    sockets: new Set<WebSocket>(),
    close: async () => undefined,
  }

  const server: Server = createServer((_req, res) => {
    res.writeHead(404)
    res.end()
  })
  const wss = new WebSocketServer({ noServer: true })

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/desktop/stream') {
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      state.sockets.add(ws)
      ws.on('close', () => state.sockets.delete(ws))
      ws.on('error', () => state.sockets.delete(ws))
      ws.on('message', (raw, isBinary) => {
        if (isBinary) return
        let frame: unknown
        try {
          frame = JSON.parse(raw.toString())
        } catch {
          return
        }
        if (!isRecord(frame) || frame.type !== 'auth' || frame.token !== FAKE_TOKEN) {
          ws.close(4001, 'Invalid API key')
          return
        }
        if (state.mode === 'text-error') {
          ws.send(state.textPayload)
        } else if (state.mode === 'close-reason') {
          ws.close(state.closeCode, state.closeReason)
        } else if (state.mode === 'send-frame') {
          ws.send(JPEG_PACKET, { binary: true })
        }
      })
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address() as AddressInfo
  state.baseUrl = `http://127.0.0.1:${address.port}`
  state.close = async () => {
    for (const ws of state.sockets) ws.terminate()
    state.sockets.clear()
    await new Promise<void>((resolve) => wss.close(() => resolve()))
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  return state
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

describe('desktop-stream error extraction & sanitization', () => {
  it('extracts upstream JSON error frames, redacts secrets, caps length, and ignores benign frames', () => {
    expect(
      extractUpstreamDesktopError(
        JSON.stringify({
          type: 'error',
          message: `Capture failed: Bearer secret-abc123 token=${FAKE_TOKEN} sk-ant-api03-secretvalue123456`,
        }),
        FAKE_TOKEN,
      ),
    ).toBe('Capture failed: Bearer [redacted] token=[redacted] [redacted]')

    expect(
      extractUpstreamDesktopError(JSON.stringify({ error: 'Screen Recording permission required' })),
    ).toBe('Screen Recording permission required')

    expect(
      extractUpstreamDesktopError(JSON.stringify({ detail: 'No interactive desktop in Session 0' })),
    ).toBe('No interactive desktop in Session 0')

    expect(extractUpstreamDesktopError(JSON.stringify({ type: 'ok' }))).toBeNull()
    expect(extractUpstreamDesktopError(JSON.stringify({ type: 'resize', width: 1920 }))).toBeNull()
    expect(extractUpstreamDesktopError('not-json{')).toBeNull()

    const longMsg = sanitizeDesktopStreamError('x'.repeat(500))
    expect(longMsg.length).toBeLessThanOrEqual(240)

    expect(sanitizeDesktopStreamError('Auth failed: Bearer abcdef1234==')).toBe(
      'Auth failed: Bearer [redacted]',
    )

    const start = Date.now()
    const pathological = sanitizeDesktopStreamError(`Bearer ${' '.repeat(30_000)}token=${'a'.repeat(30_000)}`)
    expect(Date.now() - start).toBeLessThan(200)
    expect(pathological.length).toBeLessThanOrEqual(240)
  })
})

describe('desktop-stream upstream text error forwarding & first-frame watchdog', () => {
  let upstream: ControlledUpstream
  let db: Db
  let app: FastifyInstance
  let port: number
  let cookieHeader: string
  let deviceId: string
  const prevAllow = process.env.ALLOW_REGISTRATION
  const prevSecret = process.env.INSTANCE_SECRET_KEY

  beforeAll(async () => {
    process.env.ALLOW_REGISTRATION = 'true'
    process.env.INSTANCE_SECRET_KEY = TEST_INSTANCE_KEY
    upstream = await startControlledUpstream()
  })

  afterAll(async () => {
    await upstream.close()
    if (prevAllow === undefined) delete process.env.ALLOW_REGISTRATION
    else process.env.ALLOW_REGISTRATION = prevAllow
    if (prevSecret === undefined) delete process.env.INSTANCE_SECRET_KEY
    else process.env.INSTANCE_SECRET_KEY = prevSecret
  })

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    app = Fastify()
    await app.register(cookie)
    await app.register(websocket)
    registerAuthRoutes(app, db)
    registerDeviceRoutes(app, db)
    registerDesktopStreamRoutes(app, db, {
      connectTimeoutMs: 400,
      firstFrameTimeoutMs: 140,
    })
    await app.listen({ port: 0, host: '127.0.0.1' })
    port = (app.server.address() as AddressInfo).port

    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'alice@example.com', password: 'password1234', name: 'Alice' },
    })
    expect(reg.statusCode).toBe(200)
    void (reg.json() as SessionUser)
    cookieHeader = sessionCookie(reg)

    const dev = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: cookieHeader },
      payload: {
        name: 'Win Desktop',
        kind: 'open-terminal',
        baseUrl: upstream.baseUrl,
        token: FAKE_TOKEN,
      },
    })
    expect(dev.statusCode).toBe(200)
    deviceId = (dev.json() as Device).id
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  function openViewer() {
    const ws = new WebSocket(
      `ws://127.0.0.1:${port}/api/devices/${encodeURIComponent(deviceId)}/desktop/stream`,
      { headers: { cookie: cookieHeader } },
    )
    const texts: string[] = []
    const binaries: Buffer[] = []
    ws.on('message', (raw, isBinary) => {
      if (isBinary) binaries.push(Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw)))
      else texts.push(raw.toString())
    })
    const closed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }))
    })
    return { ws, texts, binaries, closed }
  }

  it('forwards sanitized upstream JSON text errors to the viewer and closes with 1011', async () => {
    upstream.mode = 'text-error'
    const viewer = openViewer()
    const closed = await viewer.closed
    expect(closed.code).toBe(1011)
    expect(viewer.texts.length).toBeGreaterThanOrEqual(1)
    const parsed = JSON.parse(viewer.texts[0]!) as { type: string; message: string }
    expect(parsed.type).toBe('error')
    expect(parsed.message).toContain('Session 0 capture failed')
    expect(parsed.message).not.toContain('super-secret-jwt')
    expect(parsed.message).not.toContain(FAKE_TOKEN)
  })

  it('fires the first-frame watchdog when upstream stays silent and closes cleanly', async () => {
    upstream.mode = 'silent'
    const viewer = openViewer()
    const closed = await viewer.closed
    expect(closed.code).toBe(1011)
    expect(viewer.texts.length).toBeGreaterThanOrEqual(1)
    const parsed = JSON.parse(viewer.texts[0]!) as { type: string; message: string }
    expect(parsed).toEqual({
      type: 'error',
      message: DESKTOP_STREAM_FIRST_FRAME_TIMEOUT_MESSAGE,
    })
  })

  it('cancels the first-frame watchdog once a binary JPEG frame arrives', async () => {
    upstream.mode = 'send-frame'
    const viewer = openViewer()
    await new Promise((resolve) => setTimeout(resolve, 260))
    expect(viewer.binaries.length).toBeGreaterThanOrEqual(1)
    expect(viewer.texts).toEqual([])
    expect(viewer.ws.readyState).toBe(WebSocket.OPEN)
    viewer.ws.close(1000, 'done')
    await viewer.closed
  })

  it('forwards a sanitized upstream non-normal close reason before first frame', async () => {
    upstream.mode = 'close-reason'
    const viewer = openViewer()
    const closed = await viewer.closed
    expect(closed.code).toBe(1011)
    expect(viewer.texts.length).toBeGreaterThanOrEqual(1)
    const parsed = JSON.parse(viewer.texts[0]!) as { type: string; message: string }
    expect(parsed.type).toBe('error')
    expect(parsed.message).toContain('Windows Session 0 has no interactive display')
    expect(parsed.message).not.toContain(FAKE_TOKEN)
  })
})
