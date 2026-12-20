/**
 * Diff / PR pane tests.
 *
 * Covers:
 *   - Real local git repository: status, unified diff (file + whole tree),
 *     stage-and-commit flow, validation errors
 *   - Remote Open Terminal git proxy: diff, stage+commit, push+PR create
 *   - Strict per-user device isolation (colleague gets 404, anon gets 401)
 */
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Device, GitDiffResult, GitPrResult, GitStatus } from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { buildGitChildEnv, GIT_INHERIT_CREDS_ENV } from '../src/device/git-local.js'
import { ALLOW_LOCAL_TERMINAL_ENV, WORKSPACE_ROOT_ENV } from '../src/device/local.js'

const execFileAsync = promisify(execFile)

interface TestUser {
  id: string
  orgId: string
  cookie: string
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
    payload: { email, name, password: 'password12345' },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

describe('diff / PR pane git routes (#4)', () => {
  let db: Db
  let app: FastifyInstance
  let alice: TestUser
  let bob: TestUser
  let localDevice: Device
  let repoDir: string
  let fakeOt: Server | null = null

  beforeEach(async () => {
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    process.env[INSTANCE_SECRET_KEY_ENV] = '33'.repeat(32)
    resetRateLimits()
    db = await createTestDb()
    app = buildApp(db)
    await app.ready()

    alice = await registerUser(app, 'alice-git@example.com', 'Alice')
    const bobRaw = await registerUser(app, 'bob-git@example.com', 'Bob')
    await db.run('DELETE FROM memberships WHERE user_id = $1', [bobRaw.id])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      alice.orgId,
      bobRaw.id,
      'member',
    ])
    const bobLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'bob-git@example.com', password: 'password12345' },
    })
    bob = { id: bobRaw.id, orgId: alice.orgId, cookie: sessionCookie(bobLogin) }

    const devRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: { name: 'local-mac', kind: 'local' },
    })
    expect(devRes.statusCode).toBe(200)
    localDevice = devRes.json() as Device

    repoDir = await mkdtemp(join(tmpdir(), 'overseeker-git-pane-'))
    await git(repoDir, ['init', '-b', 'main'])
    await git(repoDir, ['config', 'user.email', 'alice@example.com'])
    await git(repoDir, ['config', 'user.name', 'Alice'])
    await writeFile(join(repoDir, 'hello.txt'), 'line 1\nline 2\n', 'utf8')
    await git(repoDir, ['add', 'hello.txt'])
    await git(repoDir, ['commit', '-m', 'initial commit'])
  })

  afterEach(async () => {
    if (fakeOt) {
      await new Promise<void>((resolve) => fakeOt!.close(() => resolve()))
      fakeOt = null
    }
    await rm(repoDir, { recursive: true, force: true })
    await app.close()
    await db.close()
  })

  it('serves local git status, unified diff, and stage+commit on a local device', async () => {
    await writeFile(join(repoDir, 'hello.txt'), 'line 1\nline 2 updated\nline 3\n', 'utf8')
    await writeFile(join(repoDir, 'newfile.txt'), 'brand new\n', 'utf8')

    // Status
    const statusRes = await app.inject({
      method: 'GET',
      url: `/api/devices/${localDevice.id}/git?path=${encodeURIComponent(repoDir)}`,
      headers: { cookie: alice.cookie },
    })
    expect(statusRes.statusCode).toBe(200)
    const status = statusRes.json() as GitStatus
    expect(status.isRepo).toBe(true)
    expect(status.branch).toBe('main')
    expect(status.files.map((f) => f.path).sort()).toEqual(['hello.txt', 'newfile.txt'])

    // File diff
    const diffRes = await app.inject({
      method: 'GET',
      url: `/api/devices/${localDevice.id}/git/diff?path=${encodeURIComponent(repoDir)}&file=hello.txt`,
      headers: { cookie: alice.cookie },
    })
    expect(diffRes.statusCode).toBe(200)
    const diff = diffRes.json() as GitDiffResult
    expect(diff.diff).toContain('-line 2')
    expect(diff.diff).toContain('+line 2 updated')

    // Untracked file diff
    const untrackedDiffRes = await app.inject({
      method: 'GET',
      url: `/api/devices/${localDevice.id}/git/diff?path=${encodeURIComponent(repoDir)}&file=newfile.txt&untracked=true`,
      headers: { cookie: alice.cookie },
    })
    expect(untrackedDiffRes.statusCode).toBe(200)
    expect((untrackedDiffRes.json() as GitDiffResult).diff).toContain('+brand new')

    // Empty commit message rejected with 400
    const badCommit = await app.inject({
      method: 'POST',
      url: `/api/devices/${localDevice.id}/git/commit`,
      headers: { cookie: alice.cookie },
      payload: { path: repoDir, message: '   ', stageAll: true },
    })
    expect(badCommit.statusCode).toBe(400)

    // Stage all & commit
    const commitRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${localDevice.id}/git/commit`,
      headers: { cookie: alice.cookie },
      payload: { path: repoDir, message: 'feat: update hello and add newfile', stageAll: true },
    })
    expect(commitRes.statusCode).toBe(200)
    expect((commitRes.json() as { ok: boolean; commit?: string }).ok).toBe(true)
    expect(await git(repoDir, ['log', '-1', '--pretty=%s'])).toBe('feat: update hello and add newfile')

    // Working tree is now clean
    const afterStatus = await app.inject({
      method: 'GET',
      url: `/api/devices/${localDevice.id}/git?path=${encodeURIComponent(repoDir)}`,
      headers: { cookie: alice.cookie },
    })
    expect((afterStatus.json() as GitStatus).files).toHaveLength(0)
  })

  it('enforces per-user device isolation on git diff, commit, and pr routes', async () => {
    for (const [method, url, payload] of [
      ['GET', `/api/devices/${localDevice.id}/git/diff?path=${encodeURIComponent(repoDir)}&file=hello.txt`, undefined],
      ['POST', `/api/devices/${localDevice.id}/git/commit`, { path: repoDir, message: 'nope' }],
      ['POST', `/api/devices/${localDevice.id}/git/pr`, { path: repoDir, title: 'nope' }],
    ] as const) {
      const anon = await app.inject({ method, url, payload })
      expect(anon.statusCode, `anon ${method} ${url}`).toBe(401)
      const col = await app.inject({ method, url, headers: { cookie: bob.cookie }, payload })
      expect(col.statusCode, `colleague ${method} ${url}`).toBe(404)
    }
  })

  it('proxies git diff, stage+commit, and push+PR create to an Open Terminal device', async () => {
    const calls: string[] = []
    fakeOt = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        calls.push(`${req.method} ${url.pathname}`)
        res.writeHead(200, { 'content-type': 'application/json' })
        if (url.pathname === '/git/diff') {
          res.end(JSON.stringify({ diff: '@@ -1 +1 @@\n-old\n+new\n' }))
          return
        }
        if (url.pathname === '/git/commit') {
          res.end(JSON.stringify({ ok: true, commit: 'abc1234' }))
          return
        }
        if (url.pathname === '/git/pr/create') {
          res.end(JSON.stringify({ url: 'https://github.com/example/repo/pull/42', number: 42 }))
          return
        }
        res.end(JSON.stringify({ ok: true }))
      })
    })
    await new Promise<void>((resolve) => fakeOt!.listen(0, '127.0.0.1', resolve))
    const { port } = fakeOt.address() as AddressInfo

    const otRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: {
        name: 'remote-box',
        kind: 'open-terminal',
        baseUrl: `http://127.0.0.1:${port}`,
        token: 'ot-git-secret',
      },
    })
    expect(otRes.statusCode).toBe(200)
    const otDevice = otRes.json() as Device

    const diffRes = await app.inject({
      method: 'GET',
      url: `/api/devices/${otDevice.id}/git/diff?path=/work/repo&file=app.ts`,
      headers: { cookie: alice.cookie },
    })
    expect(diffRes.statusCode).toBe(200)
    expect((diffRes.json() as GitDiffResult).diff).toContain('+new')

    const commitRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${otDevice.id}/git/commit`,
      headers: { cookie: alice.cookie },
      payload: { path: '/work/repo', message: 'fix: remote change', stageAll: true },
    })
    expect(commitRes.statusCode).toBe(200)

    const prRes = await app.inject({
      method: 'POST',
      url: `/api/devices/${otDevice.id}/git/pr`,
      headers: { cookie: alice.cookie },
      payload: {
        path: '/work/repo',
        title: 'Add remote change',
        body: 'Summary',
        base: 'main',
        draft: true,
        push: true,
      },
    })
    expect(prRes.statusCode).toBe(200)
    const pr = prRes.json() as GitPrResult
    expect(pr.ok).toBe(true)
    expect(pr.url).toBe('https://github.com/example/repo/pull/42')
    expect(calls).toContain('GET /git/diff')
    expect(calls).toContain('POST /git/stage')
    expect(calls).toContain('POST /git/commit')
    expect(calls).toContain('POST /git/push')
    expect(calls).toContain('POST /git/pr/create')
  })

  it('strips SSH_AUTH_SOCK and GH_CONFIG_DIR by default unless OVERSEEKER_GIT_INHERIT_CREDS=1 (NEW-1)', () => {
    const sampleEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      HOME: '/home/hub',
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      GH_CONFIG_DIR: '/home/hub/.config/gh',
      INSTANCE_SECRET_KEY: 'top-secret',
    }
    const stripped = buildGitChildEnv(sampleEnv)
    expect(stripped.SSH_AUTH_SOCK).toBeUndefined()
    expect(stripped.GH_CONFIG_DIR).toBeUndefined()
    expect(stripped.INSTANCE_SECRET_KEY).toBeUndefined()
    expect(stripped.GIT_TERMINAL_PROMPT).toBe('0')

    const inherited = buildGitChildEnv({ ...sampleEnv, [GIT_INHERIT_CREDS_ENV]: '1' }, 'network')
    expect(inherited.SSH_AUTH_SOCK).toBe('/tmp/ssh-agent.sock')
    expect(inherited.GH_CONFIG_DIR).toBe('/home/hub/.config/gh')
    expect(inherited.INSTANCE_SECRET_KEY).toBeUndefined()
  })

  it('jails local /dirs and /git/* to OVERSEEKER_WORKSPACE_ROOT and blocks local routes in production without opt-in (NEW-1)', async () => {
    const jailDir = await mkdtemp(join(tmpdir(), 'overseeker-jail-'))
    const prevJail = process.env[WORKSPACE_ROOT_ENV]
    const prevNodeEnv = process.env.NODE_ENV
    const prevAllowLocal = process.env[ALLOW_LOCAL_TERMINAL_ENV]
    try {
      process.env[WORKSPACE_ROOT_ENV] = jailDir

      // repoDir is outside jailDir -> 403 on both /dirs and /git
      const outsideDirs = await app.inject({
        method: 'GET',
        url: `/api/devices/${localDevice.id}/dirs?path=${encodeURIComponent(repoDir)}`,
        headers: { cookie: alice.cookie },
      })
      expect(outsideDirs.statusCode).toBe(403)

      const outsideGit = await app.inject({
        method: 'GET',
        url: `/api/devices/${localDevice.id}/git?path=${encodeURIComponent(repoDir)}`,
        headers: { cookie: alice.cookie },
      })
      expect(outsideGit.statusCode).toBe(403)

      // Inside jailDir succeeds and clamps parent to null at root
      const insideDirs = await app.inject({
        method: 'GET',
        url: `/api/devices/${localDevice.id}/dirs`,
        headers: { cookie: alice.cookie },
      })
      expect(insideDirs.statusCode).toBe(200)
      expect(insideDirs.json().parent).toBeNull()

      // In production without OVERSEEKER_ALLOW_LOCAL_TERMINAL=1, local /dirs & /git return 403
      process.env.NODE_ENV = 'production'
      delete process.env[ALLOW_LOCAL_TERMINAL_ENV]
      const prodDirs = await app.inject({
        method: 'GET',
        url: `/api/devices/${localDevice.id}/dirs`,
        headers: { cookie: alice.cookie },
      })
      expect(prodDirs.statusCode).toBe(403)

      const prodGit = await app.inject({
        method: 'GET',
        url: `/api/devices/${localDevice.id}/git?path=${encodeURIComponent(jailDir)}`,
        headers: { cookie: alice.cookie },
      })
      expect(prodGit.statusCode).toBe(403)
    } finally {
      if (prevJail === undefined) delete process.env[WORKSPACE_ROOT_ENV]
      else process.env[WORKSPACE_ROOT_ENV] = prevJail
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = prevNodeEnv
      if (prevAllowLocal === undefined) delete process.env[ALLOW_LOCAL_TERMINAL_ENV]
      else process.env[ALLOW_LOCAL_TERMINAL_ENV] = prevAllowLocal
      await rm(jailDir, { recursive: true, force: true })
    }
  })
})
