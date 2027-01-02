import http from 'node:http'
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import { buildAttachmentDisposition } from '../src/routes/device-file-download.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { createTestDb } from './helpers/db.js'

const TEST_SECRET = '42'.repeat(32)

async function registerUser(app: FastifyInstance, email: string, orgName: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'correct-horse-battery-staple', name: email, orgName },
  })
  expect([200, 201]).toContain(res.statusCode)
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  if (!first) throw new Error('missing session cookie')
  return first.split(';')[0] ?? ''
}

describe('GET /api/devices/:id/files/download', () => {
  let db: Db
  let app: FastifyInstance
  let upstream: http.Server
  let upstreamUrl: string
  let savedSecret: string | undefined
  let savedReg: string | undefined
  const binaryPayload = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xde, 0xad, 0xbe, 0xef])

  beforeAll(async () => {
    savedSecret = process.env[INSTANCE_SECRET_KEY_ENV]
    savedReg = process.env[ALLOW_REGISTRATION_ENV]
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_SECRET
    process.env[ALLOW_REGISTRATION_ENV] = 'true'

    db = await createTestDb()
    app = Fastify({ logger: false })
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerDeviceRoutes(app, db)
    await app.ready()

    upstream = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const reqPath = url.searchParams.get('path') ?? ''
      if (url.pathname === '/files/view' && reqPath === '/workspace/part.3mf') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(binaryPayload)
        return
      }
      if (url.pathname === '/files/list' && url.searchParams.get('directory') === '/workspace/dir') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ dir: '/workspace/dir', entries: [] }))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ detail: 'not found' }))
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const addr = upstream.address()
    if (!addr || typeof addr === 'string') throw new Error('failed to bind mock upstream')
    upstreamUrl = `http://127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    await app.close()
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
    await db.close()
    if (savedSecret === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = savedSecret
    if (savedReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = savedReg
  })

  async function addDevice(sessionCookie: string, name: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: sessionCookie },
      payload: { name, kind: 'open-terminal', baseUrl: upstreamUrl, token: 'dev-secret-token' },
    })
    expect([200, 201]).toContain(res.statusCode)
    const body = res.json() as { id?: string; device?: { id?: string } }
    const id = body.id ?? body.device?.id
    if (!id) throw new Error(`missing device id in ${JSON.stringify(body)}`)
    return id
  }

  it('streams raw binary bytes with attachment headers for the device owner', async () => {
    const ownerCookie = await registerUser(app, 'owner-dl@example.com', 'Download Org')
    const deviceId = await addDevice(ownerCookie, 'Workshop Mac')

    const res = await app.inject({
      method: 'GET',
      url: `/api/devices/${deviceId}/files/download?path=${encodeURIComponent('/workspace/part.3mf')}`,
      headers: { cookie: ownerCookie },
    })

    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toBe('application/octet-stream')
    expect(res.headers['x-content-type-options']).toBe('nosniff')
    expect(res.headers['cache-control']).toBe('private, no-store')
    expect(res.headers['content-disposition']).toContain('attachment; filename="part.3mf"')
    expect(Buffer.compare(res.rawPayload, binaryPayload)).toBe(0)
  })

  it('enforces auth, owner isolation, path validation, and directory rejection', async () => {
    const ownerCookie = await registerUser(app, 'owner-iso@example.com', 'Isolation Org')
    const otherCookie = await registerUser(app, 'other-iso@example.com', 'Other Org')
    const deviceId = await addDevice(ownerCookie, 'Private Mac')

    const unauthed = await app.inject({
      method: 'GET',
      url: `/api/devices/${deviceId}/files/download?path=/workspace/part.3mf`,
    })
    expect(unauthed.statusCode).toBe(401)

    const foreign = await app.inject({
      method: 'GET',
      url: `/api/devices/${deviceId}/files/download?path=/workspace/part.3mf`,
      headers: { cookie: otherCookie },
    })
    expect(foreign.statusCode).toBe(404)

    const missingPath = await app.inject({
      method: 'GET',
      url: `/api/devices/${deviceId}/files/download`,
      headers: { cookie: ownerCookie },
    })
    expect(missingPath.statusCode).toBe(400)

    const dirRes = await app.inject({
      method: 'GET',
      url: `/api/devices/${deviceId}/files/download?path=/workspace/dir`,
      headers: { cookie: ownerCookie },
    })
    expect(dirRes.statusCode).toBe(400)
  })

  it('sanitizes Content-Disposition filenames against CRLF and quotes', () => {
    const header = buildAttachmentDisposition('/tmp/weird"name\r\nX-Evil: 1.3mf')
    expect(header).not.toMatch(/[\r\n]/)
    expect(header).toContain('attachment; filename="weird_nameX-Evil: 1.3mf"')
    expect(buildAttachmentDisposition('/only/trailing/')).toContain('filename="trailing"')
    expect(buildAttachmentDisposition('/')).toContain('filename="download"')
  })
})
