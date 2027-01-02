import http from 'node:http'
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import {
  MAX_DEVICE_FILE_UPLOAD_BYTES,
  validateAbsoluteDevicePath,
  validateEntryName,
} from '../src/routes/device-file-ops.js'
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

describe('device-file-ops routes (upload, mkdir, rename, delete)', () => {
  let db: Db
  let app: FastifyInstance
  let upstream: http.Server
  let upstreamUrl: string
  let savedSecret: string | undefined
  let savedReg: string | undefined

  const uploadedFiles = new Map<string, Buffer>()
  const existingPaths = new Set<string>(['/workspace', '/workspace/notes.txt', '/workspace/folder'])
  const symlinkPaths = new Set<string>(['/workspace/escape-link'])
  const executedCommands: Array<{ command: string; env: Record<string, string> }> = []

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

    upstream = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      const rawBody = Buffer.concat(chunks)

      if (req.method === 'POST' && url.pathname === '/files/upload') {
        const dir = url.searchParams.get('directory') ?? ''
        const text = rawBody.toString('latin1')
        const nameMatch = text.match(/filename="([^"]+)"/)
        const filename = nameMatch?.[1] ?? 'unknown'
        const fullPath = `${dir.replace(/\/+$/, '')}/${filename}`
        uploadedFiles.set(fullPath, rawBody)
        existingPaths.add(fullPath)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, path: fullPath }))
        return
      }

      if (req.method === 'GET' && url.pathname === '/files/list') {
        const dir = (url.searchParams.get('directory') ?? '').replace(/\/+$/, '')
        const entries = [...existingPaths]
          .filter((path) => path.slice(0, path.lastIndexOf('/')) === dir)
          .map((path) => ({ name: path.slice(dir.length + 1), type: 'file', size: 1 }))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ dir, entries }))
        return
      }

      if (req.method === 'DELETE' && url.pathname === '/files/delete') {
        const target = url.searchParams.get('path') ?? ''
        if (!existingPaths.has(target)) {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ detail: 'not found' }))
          return
        }
        existingPaths.delete(target)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ deleted: true }))
        return
      }

      if (req.method === 'POST' && url.pathname === '/execute') {
        const body = JSON.parse(rawBody.toString('utf8')) as {
          command?: string
          env?: Record<string, string>
        }
        const command = body.command ?? ''
        const env = body.env ?? {}
        executedCommands.push({ command, env })

        // Mock realpath for sandbox checks
        if (command.startsWith('realpath -- "$MH_ROOT" "$MH_DIR"')) {
          const root = env.MH_ROOT ?? ''
          const dir = env.MH_DIR ?? ''
          const resolvedDir =
            dir === '/workspace/symlink-out' ? '/etc' : dir === '/workspace/git-link' ? '/workspace/.git/hooks' : dir
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              id: 'cmd-rp',
              status: 'done',
              exit_code: 0,
              output: [{ data: `${root}\n${resolvedDir}\n` }],
            }),
          )
          return
        }

        // Mock symlink check on upload
        if (command.includes('[ -L "$MH_TARGET" ]; then exit 18')) {
          const exitCode = symlinkPaths.has(env.MH_TARGET ?? '') ? 18 : 0
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ id: 'cmd-sym', status: 'done', exit_code: exitCode, output: [] }))
          return
        }

        // Mock target realpath check for rename/delete
        if (command.includes('if [ -L "$MH_TARGET" ]; then printf')) {
          const target = env.MH_TARGET ?? ''
          if (!existingPaths.has(target) && !symlinkPaths.has(target)) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ id: 'cmd-t', status: 'done', exit_code: 1, output: [] }))
            return
          }
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              id: 'cmd-t',
              status: 'done',
              exit_code: 0,
              output: [{ data: `${target}\n` }],
            }),
          )
          return
        }

        // Mock mkdir
        if (command.includes('mkdir -- "$MH_TARGET"')) {
          const target = env.MH_TARGET ?? ''
          if (existingPaths.has(target)) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ id: 'cmd-mk', status: 'done', exit_code: 17, output: [] }))
            return
          }
          existingPaths.add(target)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ id: 'cmd-mk', status: 'done', exit_code: 0, output: [] }))
          return
        }

        // Mock mv
        if (command.includes('mv -- "$MH_SRC" "$MH_DST"')) {
          const src = env.MH_SRC ?? ''
          const dst = env.MH_DST ?? ''
          if (!existingPaths.has(src)) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ id: 'cmd-mv', status: 'done', exit_code: 44, output: [] }))
            return
          }
          if (existingPaths.has(dst)) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ id: 'cmd-mv', status: 'done', exit_code: 17, output: [] }))
            return
          }
          existingPaths.delete(src)
          existingPaths.add(dst)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ id: 'cmd-mv', status: 'done', exit_code: 0, output: [] }))
          return
        }

        // Mock rm -rf
        if (command.includes('rm -rf -- "$MH_TARGET"')) {
          const target = env.MH_TARGET ?? ''
          if (!existingPaths.has(target)) {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ id: 'cmd-rm', status: 'done', exit_code: 44, output: [] }))
            return
          }
          existingPaths.delete(target)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ id: 'cmd-rm', status: 'done', exit_code: 0, output: [] }))
          return
        }
      }

      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ detail: 'not found' }))
    })
    await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
    const addr = upstream.address()
    if (!addr || typeof addr === 'string') throw new Error('failed to bind mock upstream')
    upstreamUrl = `http://127.0.0.1:${addr.port}`
  })

  beforeEach(() => {
    resetRateLimits()
    executedCommands.length = 0
    uploadedFiles.clear()
    existingPaths.clear()
    existingPaths.add('/workspace')
    existingPaths.add('/workspace/notes.txt')
    existingPaths.add('/workspace/folder')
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

  it('uploads, creates folders, renames, and deletes items with audit logging', async () => {
    const ownerCookie = await registerUser(app, 'fileops-owner@example.com', 'FileOps Org')
    const deviceId = await addDevice(ownerCookie, 'Dev Box')

    // Upload
    const payload = Buffer.from('hello world\n', 'utf8').toString('base64')
    const upRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/files/upload`,
      headers: { cookie: ownerCookie },
      payload: { directory: '/workspace', filename: 'hello.txt', contentBase64: payload },
    })
    expect(upRes.statusCode).toBe(201)
    expect(upRes.json()).toEqual({ path: '/workspace/hello.txt', bytes: 12 })
    expect(uploadedFiles.has('/workspace/hello.txt')).toBe(true)

    // Mkdir
    const mkRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/files/mkdir`,
      headers: { cookie: ownerCookie },
      payload: { directory: '/workspace', name: 'sub' },
    })
    expect(mkRes.statusCode).toBe(201)
    expect(mkRes.json()).toEqual({ path: '/workspace/sub' })

    // Duplicate mkdir -> 409
    const dupMkRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/files/mkdir`,
      headers: { cookie: ownerCookie },
      payload: { directory: '/workspace', name: 'sub' },
    })
    expect(dupMkRes.statusCode).toBe(409)

    // Rename
    const rnRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/files/rename`,
      headers: { cookie: ownerCookie },
      payload: { path: '/workspace/notes.txt', newName: 'renamed.txt' },
    })
    expect(rnRes.statusCode).toBe(200)
    expect(rnRes.json()).toEqual({ path: '/workspace/renamed.txt' })

    // Delete file
    const delFileRes = await app.inject({
      method: 'DELETE',
      url: `/api/devices/${deviceId}/files?path=${encodeURIComponent('/workspace/renamed.txt')}`,
      headers: { cookie: ownerCookie },
    })
    expect(delFileRes.statusCode).toBe(200)
    expect(delFileRes.json()).toEqual({ deleted: true, path: '/workspace/renamed.txt' })

    // Delete folder recursively
    const delDirRes = await app.inject({
      method: 'DELETE',
      url: `/api/devices/${deviceId}/files?path=${encodeURIComponent('/workspace/folder')}&recursive=1`,
      headers: { cookie: ownerCookie },
    })
    expect(delDirRes.statusCode).toBe(200)
    expect(delDirRes.json()).toEqual({ deleted: true, path: '/workspace/folder' })

    // Verify audit entries were recorded
    const auditRows = await db.all<{ action: string; metadata_json: string }>(
      `SELECT action, metadata_json FROM audit_events WHERE action = 'device.file_write'`,
    )
    expect(auditRows.length).toBeGreaterThanOrEqual(5)
  })

  it('enforces auth, owner isolation, read-only & workspace sandboxes, size caps, and path guards', async () => {
    const ownerCookie = await registerUser(app, 'fileops-sec@example.com', 'Sec Org')
    const otherCookie = await registerUser(app, 'fileops-other@example.com', 'Other Sec Org')
    const deviceId = await addDevice(ownerCookie, 'Guarded Box')

    // Unauthenticated
    const unauth = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/files/mkdir`,
      payload: { directory: '/workspace', name: 'x' },
    })
    expect(unauth.statusCode).toBe(401)

    // Foreign user
    const foreign = await app.inject({
      method: 'DELETE',
      url: `/api/devices/${deviceId}/files?path=/workspace/notes.txt`,
      headers: { cookie: otherCookie },
    })
    expect(foreign.statusCode).toBe(404)

    // Oversized upload -> 413
    const tooBig = Buffer.alloc(MAX_DEVICE_FILE_UPLOAD_BYTES + 16, 0x41).toString('base64')
    const bigRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/files/upload`,
      headers: { cookie: ownerCookie },
      payload: { directory: '/workspace', filename: 'big.bin', contentBase64: tooBig },
    })
    expect(bigRes.statusCode).toBe(413)

    // .git protection & traversal & top-level recursive delete
    const gitRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/files/mkdir`,
      headers: { cookie: ownerCookie },
      payload: { directory: '/workspace/.git', name: 'hooks' },
    })
    expect(gitRes.statusCode).toBe(403)

    const topDel = await app.inject({
      method: 'DELETE',
      url: `/api/devices/${deviceId}/files?path=/etc&recursive=1`,
      headers: { cookie: ownerCookie },
    })
    expect(topDel.statusCode).toBe(403)

    // Read-only sandbox blocks mutations
    await db.run(`UPDATE devices SET sandbox_mode = 'read-only' WHERE id = $1`, [deviceId])
    const roRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/files/mkdir`,
      headers: { cookie: ownerCookie },
      payload: { directory: '/workspace', name: 'blocked' },
    })
    expect(roRes.statusCode).toBe(403)

    // Workspace sandbox blocks escapes and symlink overwrites
    await db.run(
      `UPDATE devices SET sandbox_mode = 'workspace', sandbox_workspace_root = '/workspace' WHERE id = $1`,
      [deviceId],
    )
    const escapeRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/files/mkdir`,
      headers: { cookie: ownerCookie },
      payload: { directory: '/etc', name: 'pwn' },
    })
    expect(escapeRes.statusCode).toBe(403)

    const symlinkOverwrite = await app.inject({
      method: 'POST',
      url: `/api/devices/${deviceId}/files/upload`,
      headers: { cookie: ownerCookie },
      payload: { directory: '/workspace', filename: 'escape-link', contentBase64: 'YWJj' },
    })
    expect(symlinkOverwrite.statusCode).toBe(403)

    const rootDelete = await app.inject({
      method: 'DELETE',
      url: `/api/devices/${deviceId}/files?path=/workspace&recursive=1`,
      headers: { cookie: ownerCookie },
    })
    expect(rootDelete.statusCode).toBe(403)
  })

  it('never replaces an existing file, or follows a link into .git', async () => {
    const ownerCookie = await registerUser(app, 'fileops-keep@example.com', 'Keep Org')
    const deviceId = await addDevice(ownerCookie, 'Keep Box')
    existingPaths.add('/workspace')
    existingPaths.add('/workspace/notes.txt')
    const upload = (directory: string, filename: string) =>
      app.inject({
        method: 'POST',
        url: `/api/devices/${deviceId}/files/upload`,
        headers: { cookie: ownerCookie },
        payload: { directory, filename, contentBase64: 'YWJj' },
      })
    const before = uploadedFiles.size
    await db.run(`UPDATE devices SET sandbox_mode = 'workspace', sandbox_workspace_root = '/workspace' WHERE id = $1`, [deviceId])
    expect((await upload('/workspace', 'notes.txt')).statusCode).toBe(409)
    expect((await upload('/workspace/git-link', 'pre-commit')).statusCode).toBe(403)
    expect(uploadedFiles.size).toBe(before)
  })

  it('validates absolute paths and entry names strictly', () => {
    expect(validateAbsoluteDevicePath('/workspace/sub/')).toBe('/workspace/sub')
    expect(() => validateAbsoluteDevicePath('relative/path')).toThrow()
    expect(() => validateAbsoluteDevicePath('/workspace/../etc')).toThrow()
    expect(() => validateAbsoluteDevicePath('/workspace/.git/config')).toThrow()
    expect(validateEntryName('report.pdf')).toBe('report.pdf')
    expect(() => validateEntryName('../evil')).toThrow()
    expect(() => validateEntryName('a/b')).toThrow()
    expect(() => validateEntryName('.git')).toThrow()
  })
})
