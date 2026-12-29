/** A hub with one user, and a fake Open Terminal device that really reads, writes and runs in a temp folder. */
import { exec, execFileSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Device } from '@morehelm/shared'
import { buildApp, type BuildAppOptions } from '../../src/app.js'
import { resetRateLimits } from '../../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../../src/routes/auth.js'
import { INSTANCE_SECRET_KEY_ENV } from '../../src/settings.js'
import { createTestDb } from './db.js'

export async function codeToolsHub(options: BuildAppOptions = {}) {
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  process.env[INSTANCE_SECRET_KEY_ENV] = '33'.repeat(32)
  resetRateLimits()
  const db = await createTestDb()
  const app = buildApp(db, options)
  await app.ready()
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'morehelm-code-')))

  const ot = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => (raw += chunk))
    req.on('end', async () => {
      const url = new URL(req.url ?? '/', 'http://x')
      const send = (code: number, body: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      try {
        if (url.pathname === '/agents') {
          return send(200, { agents: [{ id: 'opencode', name: 'OpenCode', available: true, models: [{ id: 'local/some-model' }] }] })
        }
        if (url.pathname === '/files/list') {
          const directory = resolve(dir, url.searchParams.get('directory') ?? '.')
          await readdir(directory)
          return send(200, { dir: directory, entries: [] })
        }
        if (url.pathname === '/files/read') {
          const content = await readFile(resolve(dir, url.searchParams.get('path')!), 'utf8')
          return send(200, { content })
        }
        if (url.pathname === '/files/write') {
          const body = JSON.parse(raw)
          await writeFile(resolve(dir, body.path), body.content)
          return send(200, {})
        }
        if (url.pathname === '/execute') {
          const body = JSON.parse(raw)
          exec(body.command, { cwd: dir, env: { ...process.env, ...body.env } }, (error, stdout, stderr) =>
            send(200, {
              id: 'c1',
              status: 'done',
              exit_code: error ? (error.code ?? 1) : 0,
              output: [
                { type: 'stdout', data: stdout },
                { type: 'stderr', data: stderr },
              ],
            }),
          )
          return
        }
        send(404, { detail: 'not found' })
      } catch {
        send(404, { detail: 'not found' })
      }
    })
  })
  await new Promise<void>((done) => ot.listen(0, '127.0.0.1', done))

  const register = async (email: string) => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, name: 'Test', password: 'password12345' },
    })
    return { cookie: String(([] as unknown[]).concat(res.headers['set-cookie'])[0]).split(';')[0]! }
  }
  const alice = await register('alice-code@example.com')
  const bob = await register('bob-code@example.com')
  const added = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: alice,
    payload: {
      name: 'box',
      kind: 'open-terminal',
      baseUrl: `http://127.0.0.1:${(ot.address() as AddressInfo).port}`,
      token: 't',
    },
  })
  const device = added.json() as Device

  return {
    db,
    app,
    dir,
    device,
    alice,
    bob,
    git: (...args: string[]) => execFileSync('git', ['-C', dir, ...args]).toString().trim(),
    call: (method: 'GET' | 'PUT' | 'POST', path: string, payload?: object, user = alice) =>
      app.inject({ method, url: `/api/devices/${device.id}${path}`, headers: user, ...(payload ? { payload } : {}) }),
    async close() {
      await new Promise<void>((done) => ot.close(() => done()))
      await rm(dir, { recursive: true, force: true })
      await app.close()
      await db.close()
    },
  }
}
