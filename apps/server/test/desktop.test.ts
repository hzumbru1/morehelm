/**
 * Desktop proxy streaming byte-cap tests (NEW-18).
 *
 * Verifies that `device/open-terminal.ts` and `routes/desktop.ts` enforce
 * streaming byte caps (20 MiB for PNG screenshots/actions, 2 MiB for JSON
 * status) both when `Content-Length` is declared and when a compromised device
 * streams chunked bytes without `Content-Length`, returning HTTP 413.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import {
  MAX_OPEN_TERMINAL_IMAGE_BYTES,
  MAX_OPEN_TERMINAL_JSON_BYTES,
} from '../src/device/open-terminal.js'

const TOKEN = 'desktop-cap-token'
const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

interface FakeDesktopServer {
  baseUrl: string
  mode: 'ok' | 'huge-image-chunked' | 'huge-image-header' | 'huge-json-chunked'
  close(): Promise<void>
}

async function startFakeDesktopServer(): Promise<FakeDesktopServer> {
  const state: FakeDesktopServer = {
    baseUrl: '',
    mode: 'ok',
    close: async () => undefined,
  }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401)
      res.end()
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/desktop') {
      if (state.mode === 'huge-json-chunked') {
        res.writeHead(200, { 'content-type': 'application/json' })
        // Stream > 2 MiB in chunks with no Content-Length header
        const chunk = Buffer.alloc(256 * 1024, 'a')
        res.write('{"data":"')
        const needed = Math.ceil((MAX_OPEN_TERMINAL_JSON_BYTES + 64 * 1024) / chunk.length)
        for (let i = 0; i < needed; i += 1) {
          if (res.destroyed) break
          res.write(chunk)
        }
        if (!res.destroyed) res.end('"}')
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ width: 1280, height: 800, transport: 'png' }))
      return
    }

    if (
      (req.method === 'GET' && url.pathname === '/desktop/screenshot') ||
      (req.method === 'POST' && url.pathname === '/desktop/action')
    ) {
      // Drain request body for POST
      req.resume()
      req.on('end', () => {
        if (state.mode === 'huge-image-header') {
          res.writeHead(200, {
            'content-type': 'image/png',
            'content-length': String(MAX_OPEN_TERMINAL_IMAGE_BYTES + 1024),
          })
          res.write(TINY_PNG)
          res.end()
          return
        }
        if (state.mode === 'huge-image-chunked') {
          res.writeHead(200, { 'content-type': 'image/png' })
          const chunk = Buffer.alloc(1024 * 1024, 0x41)
          const needed = Math.ceil((MAX_OPEN_TERMINAL_IMAGE_BYTES + 1024 * 1024) / chunk.length)
          for (let i = 0; i < needed; i += 1) {
            if (res.destroyed) break
            res.write(chunk)
          }
          if (!res.destroyed) res.end()
          return
        }
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(TINY_PNG)
      })
      return
    }

    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  state.baseUrl = `http://127.0.0.1:${port}`
  state.close = () => new Promise<void>((resolve) => server.close(() => resolve()))
  return state
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function signup(app: FastifyInstance, email: string) {
  resetRateLimits()
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, name: 'Alice', password: 'Password123!', orgName: 'Desktop Org' },
  })
  expect(res.statusCode).toBe(200)
  return { cookie: sessionCookie(res) }
}

describe('desktop proxy streaming byte caps (NEW-18)', () => {
  let fake: FakeDesktopServer
  const prevSecret = process.env.INSTANCE_SECRET_KEY

  beforeAll(async () => {
    process.env.INSTANCE_SECRET_KEY = 'd'.repeat(64)
    fake = await startFakeDesktopServer()
  })

  afterAll(async () => {
    await fake.close()
    if (prevSecret === undefined) delete process.env.INSTANCE_SECRET_KEY
    else process.env.INSTANCE_SECRET_KEY = prevSecret
  })

  it('allows normal responses and rejects >20 MiB images and >2 MiB JSON with 413', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const user = await signup(app, 'desk-cap@example.com')
      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: user.cookie },
        payload: { name: 'Desktop Box', kind: 'open-terminal', baseUrl: fake.baseUrl, token: TOKEN },
      })
      expect(devRes.statusCode).toBe(200)
      const device = devRes.json() as { id: string }

      // Happy paths
      fake.mode = 'ok'
      const statusOk = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/desktop/status`,
        headers: { cookie: user.cookie },
      })
      expect(statusOk.statusCode).toBe(200)
      expect(statusOk.json()).toMatchObject({ width: 1280, height: 800 })

      const shotOk = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/desktop/screenshot`,
        headers: { cookie: user.cookie },
      })
      expect(shotOk.statusCode).toBe(200)
      expect(shotOk.rawPayload).toEqual(TINY_PNG)

      // Oversized image with Content-Length header -> 413
      fake.mode = 'huge-image-header'
      const shotHeaderTooLarge = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/desktop/screenshot`,
        headers: { cookie: user.cookie },
      })
      expect(shotHeaderTooLarge.statusCode).toBe(413)

      // Oversized chunked image (no Content-Length) -> 413
      fake.mode = 'huge-image-chunked'
      const shotChunkedTooLarge = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/desktop/screenshot`,
        headers: { cookie: user.cookie },
      })
      expect(shotChunkedTooLarge.statusCode).toBe(413)

      const actionChunkedTooLarge = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/desktop/actions`,
        headers: { cookie: user.cookie },
        payload: { actions: [{ type: 'click', x: 10, y: 10 }] },
      })
      expect(actionChunkedTooLarge.statusCode).toBe(413)

      // Oversized chunked JSON (> 2 MiB) -> 413
      fake.mode = 'huge-json-chunked'
      const statusTooLarge = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/desktop/status`,
        headers: { cookie: user.cookie },
      })
      expect(statusTooLarge.statusCode).toBe(413)
    } finally {
      await app.close()
      await db.close()
    }
  })
})
