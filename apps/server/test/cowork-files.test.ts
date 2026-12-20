/**
 * Cowork file-tree tests (see docs/cowork-ux.md §1): the device files proxy
 * the ConversationFiles tree is built on.
 *
 * Scoping model, as built (and as these tests pin down):
 *
 *   - The tree is rooted at the conversation's cwd and expands only
 *     downwards: the hub builds every entry's path by joining the listed
 *     directory with the entry's name (`joinRemotePath` in
 *     src/device/open-terminal.ts), so a listing can never contain a
 *     parent (`..`) entry or a path outside the directory that was listed.
 *     The tests assert that invariant end-to-end against a fake Open
 *     Terminal backed by a real temporary directory tree.
 *   - The device resolves paths the way Open Terminal's `UserFS` does:
 *     relative paths join onto the session root and are normalised
 *     (`os.path.normpath`), so `sub/../file` stays a plain in-tree read.
 *     The fake below implements the same resolution against its jail
 *     root and refuses anything that would land outside it — the tree
 *     itself never produces such a path (it only ever follows entry
 *     paths), and the final test shows a hand-crafted traversal attempt
 *     through the hub is refused by the device side and surfaces as a
 *     client error, never as file contents.
 *   - Tenancy/kind gates on the proxy itself: anonymous = 401, foreign
 *     device = 404, local device = 400, directory read = 400,
 *     missing file = 404.
 *
 * The fake device serves a real temp tree:
 *
 *   <root>/                  (the conversation workspace)
 *     hello.txt
 *     sub/nested.txt
 *   <outside>/secret.txt     (a sibling the tree must never reach)
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, normalize, resolve, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Device } from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'

interface SessionUserBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string; slug: string }
  role: string
}

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

interface FileEntry {
  name: string
  path: string
  type: 'file' | 'directory'
  size?: number
}

async function buildApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  await app.ready()
  return app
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
    payload: { email, password: 'password12345', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function addDevice(
  app: FastifyInstance,
  user: TestUser,
  payload: Record<string, unknown>,
): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload,
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Device
}

/**
 * Fake Open Terminal with UserFS-style resolution jailed to `root`:
 * absolute paths are normalised in place, relative ones join onto the
 * root, and a resolved path outside the root is a 404 (the device never
 * serves it). Directory listings carry bare entry names, exactly like
 * the real `/files/list`.
 */
function startFakeDevice(root: string): Promise<{ server: Server; baseUrl: string }> {
  const jail = (candidate: string): string | null => {
    const resolved = normalize(
      candidate.startsWith(sep) || /^[A-Za-z]:/.test(candidate)
        ? candidate
        : join(root, candidate),
    )
    return resolved === root || resolved.startsWith(root + sep) ? resolved : null
  }
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const sendJson = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (url.pathname === '/files/list' && req.method === 'GET') {
      const directory = url.searchParams.get('directory') ?? '.'
      const target = jail(directory)
      if (target === null || !existsSync(target)) {
        return sendJson(404, { detail: 'Directory not found' })
      }
      // Synchronous readdir is fine for a test double over a tiny tree.
      let names: string[]
      try {
        names = readdirSync(target).sort()
      } catch {
        return sendJson(404, { detail: 'Directory not found' })
      }
      const entries = names.map((name) => {
        const stat = statSync(join(target, name))
        return {
          name,
          type: stat.isDirectory() ? 'directory' : 'file',
          size: stat.size,
        }
      })
      return sendJson(200, { dir: target, writable: true, entries })
    }
    if (url.pathname === '/files/read' && req.method === 'GET') {
      const path = url.searchParams.get('path') ?? ''
      const target = jail(path)
      if (target === null || !existsSync(target)) {
        return sendJson(404, { detail: 'File not found' })
      }
      if (statSync(target).isDirectory()) {
        return sendJson(404, { detail: 'File not found' })
      }
      return sendJson(200, { path: target, content: readFileSync(target, 'utf8') })
    }
    return sendJson(404, { detail: 'not found' })
  })
  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => {
      done({ server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
    })
  })
}

describe('cowork file tree (device files proxy)', () => {
  let db: Db
  let app: FastifyInstance
  let alice: TestUser
  let device: Device
  let fake: Server
  let base: string
  let workspace: string
  let outsideFile: string

  beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), 'overseeker-cowork-files-'))
    workspace = join(base, 'workspace')
    const outside = join(base, 'outside')
    await mkdir(join(workspace, 'sub'), { recursive: true })
    await mkdir(outside, { recursive: true })
    await writeFile(join(workspace, 'hello.txt'), 'hello from the workspace')
    await writeFile(join(workspace, 'sub', 'nested.txt'), 'nested file body')
    outsideFile = join(outside, 'secret.txt')
    await writeFile(outsideFile, 'OUTSIDE SECRET')

    const started = await startFakeDevice(workspace)
    fake = started.server

    db = await createTestDb()
    app = await buildApp(db)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
    device = await addDevice(app, alice, {
      name: 'remote',
      kind: 'open-terminal',
      baseUrl: started.baseUrl,
      token: 'device-token',
    })
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    await new Promise<void>((done) => fake.close(() => done()))
    await rm(base, { recursive: true, force: true })
  })

  async function list(path?: string): Promise<{ status: number; body: { path: string; entries: FileEntry[] } }> {
    const query = path ? `?path=${encodeURIComponent(path)}` : ''
    const res = await app.inject({
      method: 'GET',
      url: `/api/devices/${device.id}/files${query}`,
      headers: { cookie: alice.cookie },
    })
    return { status: res.statusCode, body: res.json() as { path: string; entries: FileEntry[] } }
  }

  async function read(path: string): Promise<{ status: number; body: { content?: string; error?: string } }> {
    const res = await app.inject({
      method: 'GET',
      url: `/api/devices/${device.id}/files/content?path=${encodeURIComponent(path)}`,
      headers: { cookie: alice.cookie },
    })
    return { status: res.statusCode, body: res.json() as { content?: string; error?: string } }
  }

  it('lists the workspace root with every entry path inside the listed directory', async () => {
    const { status, body } = await list(workspace)
    expect(status).toBe(200)
    expect(body.path).toBe(workspace)
    expect(body.entries.map((entry) => entry.name).sort()).toEqual(['hello.txt', 'sub'])
    for (const entry of body.entries) {
      // The tree expands only through these paths, so this invariant is
      // what "cannot browse above the workspace" rests on.
      expect(dirname(entry.path)).toBe(workspace)
      expect(entry.path.startsWith(workspace + sep)).toBe(true)
      expect(entry.name).not.toBe('..')
      expect(entry.name).not.toContain(sep)
    }
    const sub = body.entries.find((entry) => entry.name === 'sub')
    expect(sub?.type).toBe('directory')
    const file = body.entries.find((entry) => entry.name === 'hello.txt')
    expect(file?.type).toBe('file')
    expect(file?.size).toBe(Buffer.byteLength('hello from the workspace'))
  })

  it('expands a subdirectory and reads files inside the workspace', async () => {
    const { status, body } = await list(join(workspace, 'sub'))
    expect(status).toBe(200)
    expect(body.entries.map((entry) => entry.path)).toEqual([join(workspace, 'sub', 'nested.txt')])

    const nested = await read(join(workspace, 'sub', 'nested.txt'))
    expect(nested.status).toBe(200)
    expect(nested.body.content).toBe('nested file body')

    const hello = await read(join(workspace, 'hello.txt'))
    expect(hello.status).toBe(200)
    expect(hello.body.content).toBe('hello from the workspace')
  })

  it('resolves in-tree dot segments without leaving the workspace', async () => {
    const viaDots = await read(join(workspace, 'sub', '..', 'hello.txt'))
    expect(viaDots.status).toBe(200)
    expect(viaDots.body.content).toBe('hello from the workspace')
  })

  it('refuses traversal attempts above the workspace: no contents are ever served', async () => {
    for (const attempt of [
      join(workspace, '..', 'outside', 'secret.txt'),
      join(workspace, 'sub', '..', '..', 'outside', 'secret.txt'),
      outsideFile,
      resolve(workspace, '../../etc/passwd'),
    ]) {
      const res = await read(attempt)
      expect(res.status, attempt).not.toBe(200)
      expect(JSON.stringify(res.body)).not.toContain('OUTSIDE SECRET')
    }
    const listing = await list(join(workspace, '..'))
    expect(listing.status).not.toBe(200)
    expect(JSON.stringify(listing.body)).not.toContain('secret.txt')
  })

  it('answers 400 for a directory read and 404 for a missing file', async () => {
    const directory = await read(join(workspace, 'sub'))
    expect(directory.status).toBe(400)
    const missing = await read(join(workspace, 'nope.txt'))
    expect(missing.status).toBe(404)
  })

  it('gates the proxy: anonymous 401, foreign device 404, local device 400', async () => {
    const anonymous = await app.inject({
      method: 'GET',
      url: `/api/devices/${device.id}/files?path=${encodeURIComponent(workspace)}`,
    })
    expect(anonymous.statusCode).toBe(401)

    const bob = await registerUser(app, 'bob@example.com', 'Bob')
    const foreign = await app.inject({
      method: 'GET',
      url: `/api/devices/${device.id}/files?path=${encodeURIComponent(workspace)}`,
      headers: { cookie: bob.cookie },
    })
    expect(foreign.statusCode).toBe(404)

    const local = await addDevice(app, alice, { name: 'local', kind: 'local' })
    const localRes = await app.inject({
      method: 'GET',
      url: `/api/devices/${local.id}/files`,
      headers: { cookie: alice.cookie },
    })
    expect(localRes.statusCode).toBe(400)
  })
})
