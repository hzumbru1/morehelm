/** Races and failures in the Hub Workspaces container lifecycle (#185). */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHubWorkspaceManager, type HubWorkspaceCommandRunner } from '../src/hub-workspaces.js'

type Result = { exitCode: number; stdout: string; stderr: string; killed?: boolean }
const OK: Result = { exitCode: 0, stdout: 'ok', stderr: '' }

const gate = () => {
  let open!: () => void
  const wait = new Promise<void>((resolve) => (open = resolve))
  return { wait, open }
}

function fake(on: Partial<Record<string, (args: string[]) => Promise<Result>>> = {}) {
  const calls: string[][] = []
  const runner: HubWorkspaceCommandRunner = {
    async run(_file, args) {
      calls.push([...args])
      return (await on[args[0]!]?.([...args])) ?? OK
    },
  }
  return { runner, calls, count: (verb: string) => calls.filter((c) => c[0] === verb).length }
}

describe('hub workspace lifecycle', () => {
  let baseDir: string
  beforeEach(async () => {
    baseDir = await mkdtemp(join(tmpdir(), 'morehelm-ws-'))
  })
  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true })
  })
  const make = (runner: HubWorkspaceCommandRunner, extra: object = {}) =>
    createHubWorkspaceManager({ baseDir, image: 'ubuntu:24.04', runner, sweepIntervalMs: 0, ...extra })

  it('starts one container when two calls arrive while capacity is being reclaimed', async () => {
    let time = 0
    const f = fake()
    const ws = make(f.runner, { maxConcurrent: 1, idleTimeoutMs: 10, now: () => time })
    await ws.ensureRunning('o', 'a')
    time = 100
    await Promise.all([ws.ensureRunning('o', 'b'), ws.ensureRunning('o', 'b')])
    expect(f.count('run')).toBe(2)
  })

  it('does not put a workspace to sleep while a command is running', async () => {
    let time = 0
    const running = gate()
    const f = fake({ exec: async () => (await running.wait, OK) })
    const ws = make(f.runner, { idleTimeoutMs: 10, now: () => time })
    const command = ws.exec('o', 'a', ['sleep', '60'])
    await new Promise((r) => setTimeout(r, 20))
    time = 1000
    expect(await ws.sleepIdle()).toBe(0)
    running.open()
    await command
  })

  it('leaves nothing running when a user is stopped during startup', async () => {
    const starting = gate()
    const f = fake({ run: async () => (await starting.wait, OK) })
    const ws = make(f.runner)
    const start = ws.ensureRunning('o', 'a').catch(() => undefined)
    await new Promise((r) => setTimeout(r, 20))
    const stop = ws.stopUser('o', 'a')
    starting.open()
    await Promise.all([start, stop])
    expect(ws.listActive()).toHaveLength(0)
    expect(f.calls.at(-1)?.[0]).toBe('rm')
  })

  it('stops the container when a command is cut off, since docker exec leaves it running', async () => {
    const f = fake({ exec: async () => ({ exitCode: 1, stdout: '', stderr: 'timeout', killed: true }) })
    const ws = make(f.runner)
    await ws.exec('o', 'a', ['yes'])
    expect(f.calls.at(-1)?.[0]).toBe('rm')
    expect(ws.listActive()).toHaveLength(0)
  })

  it('starts again when the container died underneath it', async () => {
    let dead = true
    const f = fake({
      exec: async () => {
        if (!dead) return OK
        dead = false
        return { exitCode: 1, stdout: '', stderr: 'Error response from daemon: No such container: x' }
      },
    })
    const ws = make(f.runner)
    await ws.ensureRunning('o', 'a')
    expect((await ws.exec('o', 'a', ['ls'])).exitCode).toBe(0)
    expect(f.count('run')).toBe(2)
  })

  it('runs the container as the owner of the workspace folder', async () => {
    const f = fake()
    await make(f.runner).ensureRunning('o', 'a')
    const run = f.calls.find((c) => c[0] === 'run')!
    const uid = process.getuid?.() ?? 0
    const expected = uid > 0 ? `${uid}:${process.getgid!()}` : '1000:1000'
    expect(run[run.indexOf('--user') + 1]).toBe(expected)
  })
})
