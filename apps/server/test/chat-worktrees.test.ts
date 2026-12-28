/**
 * A git worktree per chat: against a real repository, on a local device and
 * through a fake Open Terminal that runs `/execute` in a real shell.
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Conversation, Device } from '@morehelm/shared'
import type { Db } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'

const execFileAsync = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

/** The Open Terminal endpoints this feature uses, backed by this machine. */
async function fakeOpenTerminal(): Promise<Server> {
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => (raw += d))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const send = (code: number, body: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      const body = raw ? JSON.parse(raw) : {}
      if (url.pathname === '/execute') {
        execFile('sh', ['-c', body.command], (err, stdout, stderr) => {
          send(200, {
            id: 'c1',
            status: 'done',
            exit_code: err ? Number((err as { code?: number }).code ?? 1) : 0,
            output: [{ type: 'output', data: `${stdout}${stderr}`.replace(/\n/g, '\r\n') }],
            next_offset: 1,
          })
        })
        return
      }
      if (url.pathname === '/files/write') {
        void writeFile(body.path, body.content).then(() => send(200, {}))
        return
      }
      if (url.pathname === '/files/list') {
        const dir = url.searchParams.get('directory') ?? url.searchParams.get('path') ?? ''
        void realpath(dir).then(
          (path) => send(200, { dir: path, path, entries: [] }),
          () => send(404, { detail: 'not found' }),
        )
        return
      }
      send(200, { status: true })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return server
}

describe.each(['local', 'open-terminal'] as const)('chat worktrees on a %s device', (kind) => {
  let db: Db
  let app: FastifyInstance
  let cookie: string
  let device: Device
  let repo: string
  let fake: Server | null = null

  beforeEach(async () => {
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    process.env[INSTANCE_SECRET_KEY_ENV] = '33'.repeat(32)
    resetRateLimits()
    db = await createTestDb()
    app = buildApp(db)
    await app.ready()
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'alice-wt@example.com', name: 'Alice', password: 'password12345' },
    })
    cookie = String([reg.headers['set-cookie']].flat()[0]).split(';')[0]!
    if (kind === 'open-terminal') fake = await fakeOpenTerminal()
    const res = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie },
      payload:
        kind === 'local'
          ? { name: 'box', kind }
          : {
              name: 'box',
              kind,
              baseUrl: `http://127.0.0.1:${(fake!.address() as AddressInfo).port}`,
              token: 't',
            },
    })
    expect(res.statusCode).toBe(200)
    device = res.json() as Device

    repo = await realpath(await mkdtemp(join(tmpdir(), 'morehelm-wt-')))
    await git(repo, ['init', '-b', 'main'])
    await git(repo, ['config', 'user.email', 'alice@example.com'])
    await git(repo, ['config', 'user.name', 'Alice'])
    await mkdir(join(repo, 'sub'))
    await writeFile(join(repo, '.gitignore'), '*.env\n')
    await writeFile(join(repo, 'sub', 'a.txt'), 'one\n')
    await git(repo, ['add', '-A'])
    await git(repo, ['commit', '-m', 'first'])
  })

  afterEach(async () => {
    if (fake) await new Promise<void>((resolve) => fake!.close(() => resolve()))
    fake = null
    await rm(repo, { recursive: true, force: true })
    await app.close()
    await db.close()
  })

  async function chat(cwd: string): Promise<Conversation> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie },
      payload: { deviceId: device.id, harness: 'mock', cwd },
    })
    expect(res.statusCode, res.body).toBe(200)
    return res.json() as Conversation
  }
  const add = (id: string) =>
    app.inject({ method: 'POST', url: `/api/conversations/${id}/worktree`, headers: { cookie } })
  const remove = (id: string, query = '') =>
    app.inject({ method: 'DELETE', url: `/api/conversations/${id}/worktree${query}`, headers: { cookie } })

  it('gives a chat its own folder and branch, and only removes it when nothing is lost', async () => {
    const c = await chat(join(repo, 'sub'))
    const made = await add(c.id)
    expect(made.statusCode, made.body).toBe(200)
    const cwd = (made.json() as Conversation).cwd!
    const tree = join(cwd, '..')
    expect(tree).toContain(join(repo, '.worktrees', 'morehelm-'))
    const branch = await git(tree, ['branch', '--show-current'])
    expect(branch).toMatch(/^morehelm\//)
    expect(await git(repo, ['branch', '--show-current'])).toBe('main')
    // The main checkout stays clean, so `git add -A` there cannot pick the worktree up.
    expect(await git(repo, ['status', '--porcelain', '-uall'])).toBe('')
    expect((await add(c.id)).statusCode).toBe(409)

    await writeFile(join(cwd, 'new.txt'), 'uncommitted\n')
    const dirty = await remove(c.id, '?discardIgnored=1')
    expect(dirty.statusCode).toBe(409)
    expect(dirty.json().error).toContain('new.txt')
    expect(existsSync(join(cwd, 'new.txt'))).toBe(true)

    await git(tree, ['add', '-A'])
    await git(tree, ['commit', '-m', 'work'])
    await writeFile(join(cwd, 'secret.env'), 'x\n')
    const ignored = await remove(c.id)
    expect(ignored.statusCode).toBe(409)
    expect(ignored.json().ignored).toEqual(['sub/secret.env'])
    expect(existsSync(join(cwd, 'secret.env'))).toBe(true)

    const gone = await remove(c.id, '?discardIgnored=1')
    expect(gone.statusCode, gone.body).toBe(200)
    expect(gone.json().conversation.cwd).toBe(join(repo, 'sub'))
    expect(gone.json().keptBranch).toBe(branch)
    await expect(stat(tree)).rejects.toThrow()
    expect(await git(repo, ['log', '-1', '--pretty=%s', branch])).toBe('work')
  })

  it('deletes a merged branch, and refuses a detached commit or a folder another chat uses', async () => {
    const c = await chat(repo)
    const cwd = ((await add(c.id)).json() as Conversation).cwd!
    const branch = await git(cwd, ['branch', '--show-current'])

    const other = await chat(cwd)
    const shared = await remove(c.id)
    expect(shared.statusCode).toBe(409)
    expect(shared.json().error).toContain('other chat')
    await app.inject({ method: 'DELETE', url: `/api/conversations/${other.id}`, headers: { cookie } })

    await git(cwd, ['checkout', '--detach'])
    await git(cwd, ['commit', '--allow-empty', '-m', 'loose'])
    const loose = await remove(c.id)
    expect(loose.statusCode).toBe(409)
    expect(loose.json().error).toContain('not on any branch')

    await git(cwd, ['checkout', branch])
    const gone = await remove(c.id)
    expect(gone.statusCode, gone.body).toBe(200)
    expect(gone.json().keptBranch).toBeUndefined()
    expect(await git(repo, ['branch', '--list', branch])).toBe('')
  })

  it('keeps the worktree when the chat cannot be moved back, so removing works later', async () => {
    const c = await chat(repo)
    const tree = ((await add(c.id)).json() as Conversation).cwd!
    const run = db.run.bind(db)
    const failing = vi.spyOn(db, 'run').mockImplementation((sql, params) => {
      if (sql.startsWith('UPDATE conversations SET cwd')) return Promise.reject(new Error('database is down'))
      return run(sql, params)
    })
    expect((await remove(c.id)).statusCode).toBe(500)
    failing.mockRestore()
    expect(existsSync(tree)).toBe(true)
    expect((await remove(c.id)).statusCode).toBe(200)
    expect(existsSync(tree)).toBe(false)
  })

  it('refuses a folder that is not a repository', async () => {
    const plain = await realpath(await mkdtemp(join(tmpdir(), 'morehelm-plain-')))
    try {
      const c = await chat(plain)
      expect((await add(c.id)).statusCode).toBe(400)
      expect((await remove(c.id)).statusCode).toBe(400)
    } finally {
      await rm(plain, { recursive: true, force: true })
    }
  })

  it.runIf(kind === 'open-terminal')('follows the computer sandbox rules', async () => {
    const c = await chat(repo)
    await db.run("UPDATE devices SET sandbox_mode = 'read-only' WHERE id = $1", [device.id])
    expect((await add(c.id)).statusCode).toBe(403)
    await db.run(
      "UPDATE devices SET sandbox_mode = 'workspace', sandbox_workspace_root = $2 WHERE id = $1",
      [device.id, join(repo, 'sub')],
    )
    expect((await add(c.id)).statusCode).toBe(403)
    await db.run('UPDATE devices SET sandbox_workspace_root = $2 WHERE id = $1', [device.id, repo])
    expect((await add(c.id)).statusCode).toBe(200)
  })
})
