/**
 * Shared-checkout active-run guard + per-checkout git lock tests (Wave 5A).
 *
 * Covers:
 *   - Canonical checkout root resolution across subdirectories, symlinks, and
 *     separate git worktrees (both sibling and nested inside the main repo)
 *   - Active-run conflict detection (409 Conflict naming the active chat and
 *     suggesting a worktree, while hiding foreign users' titles on shared devices)
 *   - Keyed per-checkout FIFO mutex serialization + error recovery + parallelism
 *     across distinct checkouts
 *   - Route integration on POST /api/devices/:id/git/branch and
 *     POST /api/devices/:id/git/pull
 */
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Device } from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import { ALLOW_LOCAL_TERMINAL_ENV } from '../src/device/local.js'
import {
  GitCheckoutLock,
  assertCheckoutIdle,
  resolveCanonicalCheckoutRoot,
} from '../src/git/shared-checkout-guard.js'
import { createRunRegistry, type ActiveRun, type RunRegistry } from '../src/runs.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { ConflictError } from '../src/tenancy.js'
import { createTestDb } from './helpers/db.js'

const execFileAsync = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

function makeActiveRun(overrides: Partial<ActiveRun> = {}): ActiveRun {
  return {
    runId: 'run-1',
    conversationId: 'conv-1',
    orgId: 'org-1',
    userId: 'user-alice',
    userName: 'Alice',
    deviceId: 'dev-1',
    deviceName: 'Workstation',
    conversationTitle: 'Refactor auth middleware',
    cwd: '/tmp/repo',
    model: 'mock/default',
    harness: 'mock',
    scheduledTaskName: null,
    startedAt: new Date().toISOString(),
    pendingApprovals: () => [],
    isFinished: () => false,
    outcome: () => null,
    answerPermission: () => false,
    cancel: () => {},
    hasSettled: () => false,
    hasRecorded: () => false,
    ...overrides,
  }
}

describe('shared-checkout guard & per-checkout lock', () => {
  let tmpBase: string
  let repoDir: string
  let subDir: string
  let symlinkDir: string
  let siblingWorktreeDir: string
  let nestedWorktreeDir: string

  beforeEach(async () => {
    tmpBase = await mkdtemp(join(tmpdir(), 'morehelm-checkout-guard-'))
    repoDir = join(tmpBase, 'main-repo')
    await mkdir(repoDir, { recursive: true })
    await git(repoDir, ['init', '-b', 'main'])
    await git(repoDir, ['config', 'user.email', 'alice@example.com'])
    await git(repoDir, ['config', 'user.name', 'Alice'])
    subDir = join(repoDir, 'packages', 'api')
    await mkdir(subDir, { recursive: true })
    await writeFile(join(subDir, 'index.ts'), 'export const ok = true\n', 'utf8')
    await git(repoDir, ['add', '-A'])
    await git(repoDir, ['commit', '-m', 'initial'])
    await git(repoDir, ['branch', 'feature-a'])
    await git(repoDir, ['branch', 'feature-b'])

    symlinkDir = join(tmpBase, 'repo-symlink')
    await symlink(subDir, symlinkDir)

    siblingWorktreeDir = join(tmpBase, 'sibling-wt')
    await git(repoDir, ['worktree', 'add', '-b', 'wt-sibling', siblingWorktreeDir, 'main'])

    nestedWorktreeDir = join(repoDir, '.worktrees', 'nested-wt')
    await mkdir(join(repoDir, '.worktrees'), { recursive: true })
    await git(repoDir, ['worktree', 'add', '-b', 'wt-nested', nestedWorktreeDir, 'main'])
  })

  afterEach(async () => {
    await rm(tmpBase, { recursive: true, force: true })
  })

  it('resolves subdirectories and symlinks to the same canonical root, but keeps worktrees distinct', async () => {
    const realMain = await realpath(repoDir)
    const realSibling = await realpath(siblingWorktreeDir)
    const realNested = await realpath(nestedWorktreeDir)

    const rootFromMain = await resolveCanonicalCheckoutRoot({ kind: 'local', path: repoDir })
    const rootFromSub = await resolveCanonicalCheckoutRoot({ kind: 'local', path: subDir })
    const rootFromSymlink = await resolveCanonicalCheckoutRoot({ kind: 'local', path: symlinkDir })
    const rootFromSiblingWt = await resolveCanonicalCheckoutRoot({ kind: 'local', path: siblingWorktreeDir })
    const rootFromNestedWt = await resolveCanonicalCheckoutRoot({ kind: 'local', path: nestedWorktreeDir })

    expect(rootFromMain).toBe(realMain)
    expect(rootFromSub).toBe(realMain)
    expect(rootFromSymlink).toBe(realMain)
    expect(rootFromSiblingWt).toBe(realSibling)
    expect(rootFromNestedWt).toBe(realNested)
    expect(rootFromSiblingWt).not.toBe(rootFromMain)
    expect(rootFromNestedWt).not.toBe(rootFromMain)
  })

  it('blocks checkout mutations when another live chat uses the same repo via subdir or symlink, naming the chat and suggesting a worktree', async () => {
    const runs = createRunRegistry()
    runs.register(
      makeActiveRun({
        conversationId: 'conv-active',
        conversationTitle: 'Fix billing race',
        cwd: symlinkDir,
      }),
    )

    await expect(
      assertCheckoutIdle({
        runs,
        orgId: 'org-1',
        actorUserId: 'user-alice',
        deviceId: 'dev-1',
        kind: 'local',
        path: repoDir,
        operation: 'switch branches',
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ConflictError)
      const message = (err as Error).message
      expect(message).toContain('Fix billing race')
      expect(message.toLowerCase()).toContain('worktree')
      return true
    })
  })

  it('hides another user chat title on a shared device while still returning 409 and suggesting a worktree', async () => {
    const runs = createRunRegistry()
    runs.register(
      makeActiveRun({
        conversationId: 'conv-bob',
        userId: 'user-bob',
        conversationTitle: 'Confidential Bob Review',
        cwd: subDir,
      }),
    )

    await expect(
      assertCheckoutIdle({
        runs,
        orgId: 'org-1',
        actorUserId: 'user-alice',
        deviceId: 'dev-1',
        kind: 'local',
        path: repoDir,
        operation: 'pull changes',
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(ConflictError)
      const message = (err as Error).message
      expect(message).not.toContain('Confidential Bob Review')
      expect(message.toLowerCase()).toContain('worktree')
      return true
    })
  })

  it('allows operations when active runs are on a separate worktree, finished, or match excludeConversationId', async () => {
    const runs = createRunRegistry()
    runs.register(
      makeActiveRun({
        conversationId: 'conv-wt',
        cwd: siblingWorktreeDir,
      }),
    )
    runs.register(
      makeActiveRun({
        conversationId: 'conv-nested-wt',
        cwd: nestedWorktreeDir,
      }),
    )
    runs.register(
      makeActiveRun({
        conversationId: 'conv-finished',
        cwd: repoDir,
        isFinished: () => true,
      }),
    )

    await expect(
      assertCheckoutIdle({
        runs,
        orgId: 'org-1',
        actorUserId: 'user-alice',
        deviceId: 'dev-1',
        kind: 'local',
        path: repoDir,
        operation: 'switch branches',
      }),
    ).resolves.toBeDefined()

    runs.register(
      makeActiveRun({
        conversationId: 'conv-self',
        cwd: repoDir,
      }),
    )
    await expect(
      assertCheckoutIdle({
        runs,
        orgId: 'org-1',
        actorUserId: 'user-alice',
        deviceId: 'dev-1',
        kind: 'local',
        path: repoDir,
        excludeConversationId: 'conv-self',
        operation: 'switch branches',
      }),
    ).resolves.toBeDefined()
  })

  it('serializes concurrent mutating git ops on the same checkout while allowing different checkouts in parallel', async () => {
    const lock = new GitCheckoutLock()
    const events: string[] = []

    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))

    const op1 = lock.run('dev-1', '/repo/a', async () => {
      events.push('a1:start')
      await delay(35)
      events.push('a1:end')
      return 'one'
    })
    const op2 = lock.run('dev-1', '/repo/a', async () => {
      events.push('a2:start')
      throw new Error('boom')
    }).catch((err: Error) => err.message)
    const op3 = lock.run('dev-1', '/repo/a', async () => {
      events.push('a3:start')
      events.push('a3:end')
      return 'three'
    })
    const opParallel = lock.run('dev-1', '/repo/b', async () => {
      events.push('b1:start')
      await delay(10)
      events.push('b1:end')
      return 'parallel'
    })

    const results = await Promise.all([op1, op2, op3, opParallel])
    expect(results).toEqual(['one', 'boom', 'three', 'parallel'])
    expect(events.indexOf('a1:end')).toBeLessThan(events.indexOf('a2:start'))
    expect(events.indexOf('a2:start')).toBeLessThan(events.indexOf('a3:start'))
    // b1 started while a1 was still running
    expect(events.indexOf('b1:start')).toBeLessThan(events.indexOf('a1:end'))
    expect(lock.activeLockCount()).toBe(0)
  })
})

describe('shared-checkout guard HTTP routes (/git/branch and /git/pull)', () => {
  let prevLocal: string | undefined
  let prevReg: string | undefined
  let prevKey: string | undefined
  let tmpBase: string
  let remoteBare: string
  let repoDir: string
  let worktreeDir: string
  let runs: RunRegistry

  beforeEach(async () => {
    prevLocal = process.env[ALLOW_LOCAL_TERMINAL_ENV]
    prevReg = process.env[ALLOW_REGISTRATION_ENV]
    prevKey = process.env[INSTANCE_SECRET_KEY_ENV]
    process.env[ALLOW_LOCAL_TERMINAL_ENV] = '1'
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    process.env[INSTANCE_SECRET_KEY_ENV] = '44'.repeat(32)

    tmpBase = await mkdtemp(join(tmpdir(), 'morehelm-git-routes-'))
    remoteBare = join(tmpBase, 'origin.git')
    repoDir = join(tmpBase, 'repo')
    await mkdir(remoteBare, { recursive: true })
    await git(remoteBare, ['init', '--bare', '-b', 'main'])

    await mkdir(repoDir, { recursive: true })
    await git(repoDir, ['init', '-b', 'main'])
    await git(repoDir, ['config', 'user.email', 'alice@example.com'])
    await git(repoDir, ['config', 'user.name', 'Alice'])
    await writeFile(join(repoDir, 'README.md'), 'v1\n', 'utf8')
    await git(repoDir, ['add', 'README.md'])
    await git(repoDir, ['commit', '-m', 'init'])
    await git(repoDir, ['remote', 'add', 'origin', remoteBare])
    await git(repoDir, ['push', '-u', 'origin', 'main'])
    await git(repoDir, ['branch', 'dev'])

    worktreeDir = join(tmpBase, 'repo-wt')
    await git(repoDir, ['worktree', 'add', '-b', 'wt-branch', worktreeDir, 'main'])

    runs = createRunRegistry()
  })

  afterEach(async () => {
    await rm(tmpBase, { recursive: true, force: true })
    if (prevLocal === undefined) delete process.env[ALLOW_LOCAL_TERMINAL_ENV]
    else process.env[ALLOW_LOCAL_TERMINAL_ENV] = prevLocal
    if (prevReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = prevReg
    if (prevKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = prevKey
  })

  it('blocks /git/branch and /git/pull with 409 when a live chat uses the same checkout, and allows them on a separate worktree or when idle', async () => {
    const db = await createTestDb()
    const app = buildApp(db, {
      runs,
      scheduledTasksScheduler: false,
      offlineQueueScheduler: false,
    })
    await app.ready()

    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'alice-guard@example.com', name: 'Alice', password: 'password12345' },
      })
      expect(reg.statusCode).toBe(200)
      const cookie = reg.cookies.map((c) => `${c.name}=${c.value}`).join('; ')
      const { user, org } = reg.json() as { user: { id: string }; org: { id: string } }

      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie },
        payload: { name: 'local-mac', kind: 'local' },
      })
      expect(devRes.statusCode).toBe(200)
      const device = devRes.json() as Device

      // Register a live run in the main checkout
      const liveRun = makeActiveRun({
        conversationId: 'conv-live',
        orgId: org.id,
        userId: user.id,
        deviceId: device.id,
        conversationTitle: 'Investigate checkout lock',
        cwd: repoDir,
      })
      runs.register(liveRun)

      // Branch switch in main checkout -> 409 naming the chat and suggesting worktree
      const blockedBranch = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/git/branch`,
        headers: { cookie },
        payload: { path: repoDir, name: 'dev' },
      })
      expect(blockedBranch.statusCode).toBe(409)
      expect(blockedBranch.json().error).toContain('Investigate checkout lock')
      expect(blockedBranch.json().error.toLowerCase()).toContain('worktree')

      // Pull in main checkout -> 409
      const blockedPull = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/git/pull`,
        headers: { cookie },
        payload: { path: repoDir },
      })
      expect(blockedPull.statusCode).toBe(409)
      expect(blockedPull.json().error).toContain('Investigate checkout lock')

      // Switching branch inside the separate worktree is NOT blocked!
      const wtBranch = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/git/branch`,
        headers: { cookie },
        payload: { path: worktreeDir, name: 'wt-next', create: true },
      })
      expect(wtBranch.statusCode).toBe(200)

      // Once live run ends, branch switch and pull succeed
      runs.unregisterIf('conv-live', liveRun)
      const okPull = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/git/pull`,
        headers: { cookie },
        payload: { path: repoDir },
      })
      expect(okPull.statusCode).toBe(200)
      expect(okPull.json().ok).toBe(true)

      const okBranch = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/git/branch`,
        headers: { cookie },
        payload: { path: repoDir, name: 'dev' },
      })
      expect(okBranch.statusCode).toBe(200)

      // Unauthenticated pull -> 401
      const anonPull = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/git/pull`,
        payload: { path: repoDir },
      })
      expect(anonPull.statusCode).toBe(401)
    } finally {
      await app.close()
      await db.close()
    }
  })
})
