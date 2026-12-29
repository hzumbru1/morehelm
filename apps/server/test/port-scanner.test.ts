/**
 * Dev-server port auto-discovery, safe stop, and worktree setup status tests (Wave 5A).
 *
 * Covers:
 *   - Cross-platform socket parsers (macOS/Linux lsof, Linux ss, Windows netstat+tasklist)
 *   - Safe stop protection (never killing hub, parent, shells, agents, or unverified PIDs;
 *     process-group safety when sharing hub PGID)
 *   - Bounded org-scoped WorktreeSetupStore (idle / running / succeeded / failed)
 *   - Authenticated routes:
 *       GET  /api/devices/:id/preview/ports
 *       POST /api/devices/:id/preview/ports/stop
 *       GET  /api/conversations/:id/worktree/setup
 *       PUT  /api/conversations/:id/worktree/setup
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Device } from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import { ALLOW_LOCAL_TERMINAL_ENV } from '../src/device/local.js'
import {
  createWorktreeSetupStore,
} from '../src/git/worktree-setup-status.js'
import {
  assertSafeProcessToStop,
  discoverLocalDevPorts,
  parseLsofListeningPorts,
  parseSsListeningPorts,
  parseWindowsNetstatPorts,
  stopLocalDevServer,
  stopOpenTerminalDevServer,
  type OpenTerminalCommandFn,
  type PortCommandRunner,
} from '../src/preview/port-scanner.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { ForbiddenError } from '../src/tenancy.js'
import { createTestDb } from './helpers/db.js'

describe('dev-server port discovery parsers', () => {
  it('parses macOS/Linux lsof -F pcn output, keeping localhost/wildcard dev ports and deduplicating dual-stack', () => {
    const lsofOut = [
      'p1234',
      'cnode',
      'n127.0.0.1:5173',
      'n[::1]:5173',
      'p2200',
      'cpython3',
      'n*:8000',
      'p3300',
      'cnginx',
      'n127.0.0.1:80', // privileged port < 1024 -> ignored
      'p4400',
      'cnode',
      'n192.168.1.42:3001', // non-loopback LAN IP -> ignored
      'p5500',
      'copencode',
      'n127.0.0.1:4096', // agent process -> discovered but NOT stoppable
    ].join('\n')

    const ports = parseLsofListeningPorts(lsofOut, { currentPid: 9999, parentPid: 1 })
    expect(ports).toEqual([
      {
        port: 4096,
        pid: 5500,
        command: 'opencode',
        address: '127.0.0.1',
        url: 'http://127.0.0.1:4096',
        cwd: null,
        stoppable: false,
      },
      {
        port: 5173,
        pid: 1234,
        command: 'node',
        address: '127.0.0.1',
        url: 'http://127.0.0.1:5173',
        cwd: null,
        stoppable: true,
      },
      {
        port: 8000,
        pid: 2200,
        command: 'python3',
        address: '127.0.0.1',
        url: 'http://127.0.0.1:8000',
        cwd: null,
        stoppable: true,
      },
    ])
  })

  it('parses Linux ss -tlnpH output cleanly', () => {
    const ssOut = [
      'LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("next-server",pid=7101,fd=20))',
      'LISTEN 0 128 [::1]:5173 [::]:* users:(("node",pid=7102,fd=18))',
      'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=99,fd=3))',
    ].join('\n')

    const ports = parseSsListeningPorts(ssOut, { currentPid: 9999, parentPid: 1 })
    expect(ports.map((p) => ({ port: p.port, pid: p.pid, command: p.command, stoppable: p.stoppable }))).toEqual([
      { port: 3000, pid: 7101, command: 'next-server', stoppable: true },
      { port: 5173, pid: 7102, command: 'node', stoppable: true },
    ])
  })

  it('parses Windows netstat -ano + tasklist CSV output and flags shells as non-stoppable', () => {
    const netstatOut = [
      '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       4100',
      '  TCP    [::1]:3000             [::]:0                 LISTENING       4200',
      '  TCP    127.0.0.1:4000         0.0.0.0:0              ESTABLISHED     4300',
    ].join('\r\n')
    const tasklistOut = [
      '"node.exe","4100","Console","1","48,000 K"',
      '"pwsh.exe","4200","Console","1","22,000 K"',
    ].join('\r\n')

    const ports = parseWindowsNetstatPorts(netstatOut, tasklistOut, {
      currentPid: 9999,
      parentPid: 1,
    })
    expect(ports).toEqual([
      {
        port: 3000,
        pid: 4200,
        command: 'pwsh.exe',
        address: '127.0.0.1',
        url: 'http://127.0.0.1:3000',
        cwd: null,
        stoppable: false,
      },
      {
        port: 5173,
        pid: 4100,
        command: 'node.exe',
        address: '127.0.0.1',
        url: 'http://127.0.0.1:5173',
        cwd: null,
        stoppable: true,
      },
    ])
  })
})

describe('safe dev-server stop guard', () => {
  it('refuses hub PID, parent PID, PID <= 1, shells, and agent/infra processes', () => {
    for (const bad of [
      { pid: 0, command: 'node' },
      { pid: 1, command: 'node' },
      { pid: 5000, command: 'node' }, // current hub PID
      { pid: 4999, command: 'node' }, // parent PID
      { pid: 6001, command: 'zsh' },
      { pid: 6002, command: 'bash' },
      { pid: 6003, command: 'cmd.exe' },
      { pid: 6004, command: 'powershell.exe' },
      { pid: 6005, command: 'opencode' },
      { pid: 6006, command: 'claude' },
      { pid: 6007, command: 'codex' },
      { pid: 6008, command: 'open-terminal' },
      { pid: 6009, command: 'sshd' },
      { pid: 6010, command: 'tailscaled' },
    ]) {
      expect(
        () => assertSafeProcessToStop(bad.pid, bad.command, { currentPid: 5000, parentPid: 4999 }),
        `expected refusal for pid=${bad.pid} cmd=${bad.command}`,
      ).toThrow()
    }
  })

  it('signals process group only when target is its own non-hub PGID, otherwise signals PID directly', async () => {
    const signals: Array<{ target: number; signal: string }> = []
    const lsofPorts = 'p7001\ncnode\nn127.0.0.1:5173\np7002\ncvite\nn127.0.0.1:3000\n'
    const lsofCwds = 'p7001\nn/workspace/app\np7002\nn/workspace/app\n'

    const runner: PortCommandRunner = async (cmd, args) => {
      if (cmd === 'lsof' && args.includes('-sTCP:LISTEN')) {
        return { code: 0, stdout: lsofPorts, stderr: '' }
      }
      if (cmd === 'lsof' && args.includes('cwd')) {
        return { code: 0, stdout: lsofCwds, stderr: '' }
      }
      if (cmd === 'ps') {
        const pid = args[args.length - 1]
        if (pid === '5000') return { code: 0, stdout: '5000\n', stderr: '' } // hub PGID
        if (pid === '7001') return { code: 0, stdout: '7001\n', stderr: '' } // own PGID -> signal -7001
        if (pid === '7002') return { code: 0, stdout: '5000\n', stderr: '' } // shares hub PGID -> signal +7002 only!
      }
      return { code: 1, stdout: '', stderr: '' }
    }

    const killFn = (target: number, signal: NodeJS.Signals) => {
      signals.push({ target, signal })
    }

    const res1 = await stopLocalDevServer({
      pid: 7001,
      port: 5173,
      workspacePath: '/workspace/app',
      platform: 'darwin',
      currentPid: 5000,
      parentPid: 4999,
      runner,
      killFn,
    })
    expect(res1).toMatchObject({ ok: true, pid: 7001, port: 5173, signaledProcessGroup: true })

    const res2 = await stopLocalDevServer({
      pid: 7002,
      port: 3000,
      workspacePath: '/workspace/app',
      platform: 'darwin',
      currentPid: 5000,
      parentPid: 4999,
      runner,
      killFn,
    })
    expect(res2).toMatchObject({ ok: true, pid: 7002, port: 3000, signaledProcessGroup: false })

    expect(signals).toEqual([
      { target: -7001, signal: 'SIGTERM' },
      { target: 7002, signal: 'SIGTERM' },
    ])

    // Unverified PID (not listening on declared port) must be refused
    await expect(
      stopLocalDevServer({
        pid: 8888,
        port: 5173,
        platform: 'darwin',
        currentPid: 5000,
        parentPid: 4999,
        runner,
        killFn,
      }),
    ).rejects.toThrow()

    // Process outside requested workspacePath must be refused
    await expect(
      stopLocalDevServer({
        pid: 7001,
        port: 5173,
        workspacePath: '/other/project',
        platform: 'darwin',
        currentPid: 5000,
        parentPid: 4999,
        runner,
        killFn,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
  })

  it('associates discovered local ports with workspacePath when cwd is available', async () => {
    const runner: PortCommandRunner = async (cmd, args) => {
      if (cmd === 'lsof' && args.includes('-sTCP:LISTEN')) {
        return {
          code: 0,
          stdout: 'p7001\ncnode\nn127.0.0.1:5173\np7002\ncnode\nn127.0.0.1:3000\n',
          stderr: '',
        }
      }
      if (cmd === 'lsof' && args.includes('cwd')) {
        return {
          code: 0,
          stdout: 'p7001\nn/workspace/app/frontend\np7002\nn/other/repo\n',
          stderr: '',
        }
      }
      return { code: 1, stdout: '', stderr: '' }
    }

    const ports = await discoverLocalDevPorts({
      workspacePath: '/workspace/app',
      platform: 'darwin',
      currentPid: 5000,
      parentPid: 4999,
      runner,
    })
    expect(ports.map((p) => p.port)).toEqual([5173])
    expect(ports[0]?.cwd).toBe('/workspace/app/frontend')
  })

  it('enforces workspacePath containment on Open Terminal stopOpenTerminalDevServer', async () => {
    const executed: Array<{ command: string; env?: Record<string, string> }> = []
    const fakeOtCommand: OpenTerminalCommandFn = async (_config, command, env) => {
      executed.push({ command, env })
      if (command.includes('-sTCP:LISTEN')) {
        return {
          output: '__LSOF__\np8101\ncnode\nn127.0.0.1:5173\np8102\ncnode\nn127.0.0.1:3000\n',
          exitCode: 0,
          running: false,
        }
      }
      if (command.includes('-d cwd')) {
        return {
          output: 'p8101\nn/workspace/app/frontend\np8102\nn/other/project\n',
          exitCode: 0,
          running: false,
        }
      }
      if (command.includes('kill -TERM')) {
        return { output: '', exitCode: 0, running: false }
      }
      return { output: '', exitCode: 1, running: false }
    }
    const otConfig = { baseUrl: 'http://127.0.0.1:9999', token: 'test-ot-token' }

    // Process 8102 lives in /other/project -> MUST be refused with ForbiddenError and never killed!
    await expect(
      stopOpenTerminalDevServer(otConfig, {
        pid: 8102,
        port: 3000,
        workspacePath: '/workspace/app',
        runCommand: fakeOtCommand,
      }),
    ).rejects.toBeInstanceOf(ForbiddenError)
    expect(executed.some((c) => c.command.includes('kill -TERM'))).toBe(false)

    // Process 8101 lives inside /workspace/app -> allowed and killed cleanly!
    const ok = await stopOpenTerminalDevServer(otConfig, {
      pid: 8101,
      port: 5173,
      workspacePath: '/workspace/app',
      runCommand: fakeOtCommand,
    })
    expect(ok).toMatchObject({ ok: true, pid: 8101, port: 5173, command: 'node' })
    expect(executed.some((c) => c.command.includes('kill -TERM') && c.env?.MH_PID === '8101')).toBe(
      true,
    )
  })
})

describe('WorktreeSetupStore', () => {
  it('tracks running/succeeded/failed states, enforces org isolation, and bounds memory', () => {
    const store = createWorktreeSetupStore({ maxEntries: 3, maxOutputChars: 16 })

    expect(store.get('org-1', 'conv-1')).toMatchObject({
      conversationId: 'conv-1',
      status: 'idle',
      exitCode: null,
    })
    expect(store.isRunning('org-1', 'conv-1')).toBe(false)

    store.markRunning({
      orgId: 'org-1',
      userId: 'user-1',
      conversationId: 'conv-1',
      worktreePath: '/tmp/wt-1',
      command: 'npm ci',
    })
    expect(store.isRunning('org-1', 'conv-1')).toBe(true)
    // Different org cannot observe org-1's running state
    expect(store.isRunning('org-2', 'conv-1')).toBe(false)
    expect(store.get('org-2', 'conv-1').status).toBe('idle')

    store.markCompleted({
      orgId: 'org-1',
      userId: 'user-1',
      conversationId: 'conv-1',
      exitCode: 0,
      outputTail: '0123456789abcdefghij',
    })
    const done = store.get('org-1', 'conv-1')
    expect(done.status).toBe('succeeded')
    expect(done.exitCode).toBe(0)
    expect(done.outputTail).toBe('456789abcdefghij')
    expect(store.isRunning('org-1', 'conv-1')).toBe(false)

    // Non-zero exit code -> failed
    store.markCompleted({
      orgId: 'org-1',
      userId: 'user-1',
      conversationId: 'conv-2',
      exitCode: 2,
      error: 'install exited with code 2',
    })
    expect(store.get('org-1', 'conv-2')).toMatchObject({
      status: 'failed',
      exitCode: 2,
      error: 'install exited with code 2',
    })

    // Evicts oldest entries beyond maxEntries
    store.markCompleted({ orgId: 'org-1', userId: 'u', conversationId: 'conv-3', exitCode: 0 })
    store.markCompleted({ orgId: 'org-1', userId: 'u', conversationId: 'conv-4', exitCode: 0 })
    expect(store.size()).toBeLessThanOrEqual(3)
  })
})

describe('preview ports and worktree setup HTTP routes', () => {
  let prevLocal: string | undefined
  let prevReg: string | undefined
  let prevKey: string | undefined

  beforeEach(() => {
    prevLocal = process.env[ALLOW_LOCAL_TERMINAL_ENV]
    prevReg = process.env[ALLOW_REGISTRATION_ENV]
    prevKey = process.env[INSTANCE_SECRET_KEY_ENV]
    process.env[ALLOW_LOCAL_TERMINAL_ENV] = '1'
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    process.env[INSTANCE_SECRET_KEY_ENV] = '55'.repeat(32)
  })

  afterEach(() => {
    if (prevLocal === undefined) delete process.env[ALLOW_LOCAL_TERMINAL_ENV]
    else process.env[ALLOW_LOCAL_TERMINAL_ENV] = prevLocal
    if (prevReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = prevReg
    if (prevKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = prevKey
  })

  it('serves preview port discovery/safe-stop and worktree setup status with strict authz', async () => {
    const killed: Array<{ pid: number; signal: string }> = []
    const portRunner: PortCommandRunner = async (cmd, args) => {
      if (cmd === 'lsof' && args.includes('-sTCP:LISTEN')) {
        return {
          code: 0,
          stdout: 'p7123\ncnode\nn127.0.0.1:5173\np7124\ncopencode\nn127.0.0.1:4096\n',
          stderr: '',
        }
      }
      if (cmd === 'lsof' && args.includes('cwd')) {
        return { code: 0, stdout: 'p7123\nn/tmp/demo-repo\np7124\nn/tmp/demo-repo\n', stderr: '' }
      }
      if (cmd === 'ps') {
        const pid = args[args.length - 1]
        if (pid === String(process.pid)) return { code: 0, stdout: `${process.pid}\n`, stderr: '' }
        return { code: 0, stdout: `${pid}\n`, stderr: '' }
      }
      return { code: 1, stdout: '', stderr: '' }
    }

    const db = await createTestDb()
    const app = buildApp(db, {
      scheduledTasksScheduler: false,
      offlineQueueScheduler: false,
      portScanner: {
        platform: 'darwin',
        runner: portRunner,
        killFn: (pid, signal) => {
          killed.push({ pid, signal })
        },
      },
    })
    await app.ready()

    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'alice-ports@example.com', name: 'Alice', password: 'password12345' },
      })
      const cookie = reg.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      const bobRes = await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie },
        payload: { email: 'bob-ports@example.com', name: 'Bob', password: 'password12345', role: 'member' },
      })
      expect(bobRes.statusCode).toBe(200)
      const bobLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'bob-ports@example.com', password: 'password12345' },
      })
      const bobCookie = bobLogin.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie },
        payload: { name: 'local-host', kind: 'local' },
      })
      const device = devRes.json() as Device

      // Anonymous -> 401
      expect((await app.inject({ method: 'GET', url: `/api/devices/${device.id}/preview/ports` })).statusCode).toBe(401)
      // Bob cannot access Alice's device -> 404
      expect(
        (await app.inject({ method: 'GET', url: `/api/devices/${device.id}/preview/ports`, headers: { cookie: bobCookie } }))
          .statusCode,
      ).toBe(404)

      // Alice lists discovered ports
      const listRes = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/preview/ports?path=${encodeURIComponent('/tmp/demo-repo')}`,
        headers: { cookie },
      })
      expect(listRes.statusCode).toBe(200)
      const body = listRes.json() as { ports: Array<{ port: number; pid: number; stoppable: boolean }> }
      expect(body.ports.map((p) => ({ port: p.port, pid: p.pid, stoppable: p.stoppable }))).toEqual([
        { port: 4096, pid: 7124, stoppable: false },
        { port: 5173, pid: 7123, stoppable: true },
      ])

      // Attempting to stop protected agent process -> 403
      const stopAgent = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/preview/ports/stop`,
        headers: { cookie },
        payload: { pid: 7124, port: 4096 },
      })
      expect(stopAgent.statusCode).toBe(403)
      expect(killed).toHaveLength(0)

      // Stopping verified dev server -> 200
      const stopDev = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/preview/ports/stop`,
        headers: { cookie },
        payload: { pid: 7123, port: 5173, path: '/tmp/demo-repo' },
      })
      expect(stopDev.statusCode).toBe(200)
      expect(stopDev.json()).toMatchObject({ ok: true, pid: 7123, port: 5173 })
      expect(killed).toEqual([{ pid: -7123, signal: 'SIGTERM' }])

      // Worktree setup status routes
      const convRes = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie },
        payload: { deviceId: device.id, title: 'Setup test', harness: 'mock' },
      })
      expect(convRes.statusCode).toBe(200)
      const convId = (convRes.json() as { id: string }).id

      // Initial state is idle
      const idleRes = await app.inject({
        method: 'GET',
        url: `/api/conversations/${convId}/worktree/setup`,
        headers: { cookie },
      })
      expect(idleRes.statusCode).toBe(200)
      expect(idleRes.json()).toMatchObject({ conversationId: convId, status: 'idle', exitCode: null })

      // Bob cannot read or mutate Alice's private conversation setup status -> 404
      expect(
        (await app.inject({ method: 'GET', url: `/api/conversations/${convId}/worktree/setup`, headers: { cookie: bobCookie } }))
          .statusCode,
      ).toBe(404)
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/api/conversations/${convId}/worktree/setup`,
            headers: { cookie: bobCookie },
            payload: { status: 'running', command: 'npm ci' },
          })
        ).statusCode,
      ).toBe(404)

      // Alice marks setup running -> succeeded
      const runRes = await app.inject({
        method: 'PUT',
        url: `/api/conversations/${convId}/worktree/setup`,
        headers: { cookie },
        payload: { status: 'running', command: 'npm ci', worktreePath: '/tmp/demo-wt' },
      })
      expect(runRes.statusCode).toBe(200)
      expect(runRes.json()).toMatchObject({ status: 'running', command: 'npm ci', exitCode: null })

      const okRes = await app.inject({
        method: 'PUT',
        url: `/api/conversations/${convId}/worktree/setup`,
        headers: { cookie },
        payload: { status: 'succeeded', exitCode: 0, outputTail: 'added 42 packages' },
      })
      expect(okRes.statusCode).toBe(200)
      expect(okRes.json()).toMatchObject({ status: 'succeeded', exitCode: 0, outputTail: 'added 42 packages' })
    } finally {
      await app.close()
      await db.close()
    }
  })
})
