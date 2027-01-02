import { existsSync } from 'node:fs'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildDockerRunArgs,
  createHubWorkspaceManager,
  hubWorkspaceContainerName,
  resolveUserWorkspaceDir,
  type HubWorkspaceCommandRunner,
} from '../src/hub-workspaces.js'

interface RecordedCall {
  file: string
  args: string[]
}

function createFakeRunner(delayRunMs = 0): {
  runner: HubWorkspaceCommandRunner
  calls: RecordedCall[]
} {
  const calls: RecordedCall[] = []
  const runner: HubWorkspaceCommandRunner = {
    async run(file, args) {
      calls.push({ file, args: [...args] })
      if (delayRunMs > 0 && args[0] === 'run') {
        await new Promise((r) => setTimeout(r, delayRunMs))
      }
      if (args[0] === 'exec') {
        return { exitCode: 0, stdout: `exec:${args.slice(1).join(' ')}`, stderr: '' }
      }
      return { exitCode: 0, stdout: 'ok', stderr: '' }
    },
  }
  return { runner, calls }
}

describe('hub-workspaces runtime (#185)', () => {
  let baseDir: string

  beforeEach(async () => {
    baseDir = await mkdtemp(join(tmpdir(), 'morehelm-hub-ws-'))
  })

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true })
  })

  it('enforces strict per-org/per-user workspace directory isolation', () => {
    const dirA = resolveUserWorkspaceDir(baseDir, 'org-1', 'user-a')
    const dirB = resolveUserWorkspaceDir(baseDir, 'org-1', 'user-b')
    expect(dirA).not.toBe(dirB)
    expect(dirA.startsWith(baseDir)).toBe(true)

    expect(() => resolveUserWorkspaceDir(baseDir, '../etc', 'user-a')).toThrow(/Invalid workspace orgId/)
    expect(() => resolveUserWorkspaceDir(baseDir, 'org-1', 'a/../../passwd')).toThrow(/Invalid workspace userId/)
    expect(() => resolveUserWorkspaceDir(baseDir, '', 'user-a')).toThrow(/Invalid workspace orgId/)
  })

  it('builds hardened docker run args with cap-drop, no-new-privileges, resource caps, and network=none', () => {
    const args = buildDockerRunArgs({
      orgId: 'org-1',
      userId: 'user-a',
      containerName: hubWorkspaceContainerName('org-1', 'user-a'),
      workspaceDir: '/tmp/ws/org-1/user-a',
      image: 'ubuntu:24.04',
      memoryMb: 2048,
      cpus: 2,
      pidsLimit: 256,
      networkMode: 'none',
      containerUser: '1000:1000',
    })
    expect(args).toContain('--rm')
    expect(args).toContain('--cap-drop=ALL')
    expect(args).toContain('--security-opt=no-new-privileges:true')
    expect(args).toContain('--network')
    expect(args).toContain('none')
    expect(args).toContain('--memory')
    expect(args).toContain('2048m')
    expect(args).toContain('--pids-limit')
    expect(args).toContain('256')
    expect(args).toContain('type=bind,source=/tmp/ws/org-1/user-a,target=/workspace')

    expect(() =>
      buildDockerRunArgs({
        orgId: 'org-1',
        userId: 'user-a',
        containerName: 'morehelm-ws-1',
        workspaceDir: '/tmp/ws',
        image: 'bad image; rm -rf /',
        memoryMb: 1024,
        cpus: 1,
        pidsLimit: 128,
        networkMode: 'none',
        containerUser: '1000:1000',
      }),
    ).toThrow(/Invalid workspace container image/)
  })

  it('deduplicates concurrent starts, auto-sleeps idle containers while preserving files, and cleans up on offboarding', async () => {
    let clock = 1_000_000
    const { runner, calls } = createFakeRunner(25)
    const mgr = createHubWorkspaceManager({
      baseDir,
      image: 'ubuntu:24.04',
      idleTimeoutMs: 60_000,
      now: () => clock,
      runner,
    })

    // Concurrent ensureRunning for the same user spawns only ONE container.
    const [first, second] = await Promise.all([
      mgr.ensureRunning('org-1', 'user-a'),
      mgr.ensureRunning('org-1', 'user-a'),
    ])
    expect(first.containerName).toBe(second.containerName)
    const runCalls = calls.filter((c) => c.args[0] === 'run')
    expect(runCalls).toHaveLength(1)
    expect(mgr.listActive()).toHaveLength(1)

    // Persistent workspace folder exists with 0700 permissions on POSIX.
    const sentinel = join(first.workspaceDir, 'notes.txt')
    await writeFile(sentinel, 'persisted across sleep', 'utf8')
    if (process.platform !== 'win32') {
      const mode = (await stat(first.workspaceDir)).mode & 0o777
      expect(mode).toBe(0o700)
    }

    // Exec refreshes lastUsedAt and runs inside the user's container.
    clock += 30_000
    const execRes = await mgr.exec('org-1', 'user-a', ['ls', '-la'])
    expect(execRes.exitCode).toBe(0)
    expect(execRes.stdout).toContain(first.containerName)

    // Not idle yet at +59s after exec; idle at +60s.
    clock += 59_000
    expect(await mgr.sleepIdle()).toBe(0)
    expect(mgr.listActive()).toHaveLength(1)

    clock += 1_000
    expect(await mgr.sleepIdle()).toBe(1)
    expect(mgr.listActive()).toHaveLength(0)
    // Files persist on disk after container auto-sleeps!
    expect(existsSync(sentinel)).toBe(true)

    // Waking back up reuses the exact same persistent workspace folder.
    const woke = await mgr.ensureRunning('org-1', 'user-a')
    expect(woke.workspaceDir).toBe(first.workspaceDir)
    expect(existsSync(sentinel)).toBe(true)

    // Offboarding deleteUserWorkspace stops container AND removes workspace files.
    await mgr.deleteUserWorkspace('org-1', 'user-a')
    expect(mgr.listActive()).toHaveLength(0)
    expect(existsSync(first.workspaceDir)).toBe(false)

    await mgr.disposeAll()
  })

  it('enforces maxConcurrent capacity after attempting idle reclamation', async () => {
    let clock = 10_000
    const { runner } = createFakeRunner(0)
    const mgr = createHubWorkspaceManager({
      baseDir,
      image: 'ubuntu:24.04',
      idleTimeoutMs: 5_000,
      maxConcurrent: 1,
      now: () => clock,
      runner,
    })

    await mgr.ensureRunning('org-1', 'user-a')
    await expect(mgr.ensureRunning('org-1', 'user-b')).rejects.toThrow(/capacity reached/)

    // Once user-a becomes idle, starting user-b automatically reclaims user-a's container.
    clock += 5_000
    const b = await mgr.ensureRunning('org-1', 'user-b')
    expect(b.userId).toBe('user-b')
    expect(mgr.listActive().map((x) => x.userId)).toEqual(['user-b'])

    await mgr.disposeAll()
  })
})
