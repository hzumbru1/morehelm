/**
 * Regression & concurrency tests for conversation routes (#736):
 *  - #8 [P2]: Atomic partial-field `PATCH /api/conversations/:id` so overlapping
 *    slow `cwd` probes never revert concurrent `planMode`, `approvalMode`,
 *    `computerUse`, or `title` updates.
 *  - #9 [P2]: Preserving an existing user queue hold across `POST /api/conversations/:id/worktree`
 *    (on success, on error, with/without reason, and when paused mid-flight),
 *    while still clearing temporary worktree-setup holds when no user pause exists.
 */
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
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
import { drainQueuedPrompts } from '../src/offline-queue.js'
import { createRunRegistry } from '../src/runs.js'

const execFileAsync = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

interface Deferred {
  promise: Promise<void>
  resolve: () => void
}

function createDeferred(): Deferred {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

interface ControllableOpenTerminal {
  server: Server
  baseUrl: string
  holdNextList: () => { entered: Promise<void>; release: () => void }
  holdNextExecute: () => { entered: Promise<void>; release: () => void }
}

async function createControllableOpenTerminal(): Promise<ControllableOpenTerminal> {
  let listGate: { entered: Deferred; release: Deferred } | null = null
  let execGate: { entered: Deferred; release: Deferred } | null = null

  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const send = (code: number, body: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}

      if (url.pathname === '/files/list') {
        const dir = url.searchParams.get('directory') ?? url.searchParams.get('path') ?? ''
        const gate = listGate
        listGate = null
        const finish = () => {
          void realpath(dir).then(
            (resolved) => send(200, { dir: resolved, path: resolved, entries: [] }),
            () => send(404, { detail: 'not found' }),
          )
        }
        if (gate) {
          gate.entered.resolve()
          void gate.release.promise.then(finish)
        } else {
          finish()
        }
        return
      }

      if (url.pathname === '/execute') {
        const command = String(body.command ?? '')
        const gate = execGate
        execGate = null
        const runExec = () => {
          execFile('sh', ['-c', command], (err, stdout, stderr) => {
            send(200, {
              id: 'exec-1',
              status: 'done',
              exit_code: err ? Number((err as { code?: number }).code ?? 1) : 0,
              output: [{ type: 'output', data: `${stdout}${stderr}`.replace(/\n/g, '\r\n') }],
              next_offset: 1,
            })
          })
        }
        if (gate) {
          gate.entered.resolve()
          void gate.release.promise.then(runExec)
        } else {
          runExec()
        }
        return
      }

      if (url.pathname === '/files/write') {
        void writeFile(String(body.path ?? ''), String(body.content ?? '')).then(() => send(200, {}))
        return
      }

      send(200, { status: true })
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    holdNextList() {
      const entered = createDeferred()
      const release = createDeferred()
      listGate = { entered, release }
      return { entered: entered.promise, release: release.resolve }
    },
    holdNextExecute() {
      const entered = createDeferred()
      const release = createDeferred()
      execGate = { entered, release }
      return { entered: entered.promise, release: release.resolve }
    },
  }
}

describe('conversation PATCH atomicity (#8) and worktree queue-hold preservation (#9)', () => {
  let db: Db
  let app: FastifyInstance
  let cookie: string
  let device: Device
  let repo: string
  let altDir: string
  let plainDir: string
  let fake: ControllableOpenTerminal

  beforeEach(async () => {
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    process.env[INSTANCE_SECRET_KEY_ENV] = '44'.repeat(32)
    resetRateLimits()

    db = await createTestDb()
    fake = await createControllableOpenTerminal()
    app = buildApp(db, { enforceLegalAcceptance: false })
    await app.ready()

    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'alice-races@example.com', name: 'Alice', password: 'password12345' },
    })
    expect(reg.statusCode).toBe(200)
    cookie = String([reg.headers['set-cookie']].flat()[0]).split(';')[0]!

    const devRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie },
      payload: {
        name: 'Alice Workstation',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: 'test-token',
      },
    })
    expect(devRes.statusCode).toBe(200)
    device = devRes.json() as Device

    repo = await realpath(await mkdtemp(join(tmpdir(), 'morehelm-race-repo-')))
    altDir = await realpath(await mkdtemp(join(tmpdir(), 'morehelm-race-alt-')))
    plainDir = await realpath(await mkdtemp(join(tmpdir(), 'morehelm-race-plain-')))
    await git(repo, ['init', '-b', 'main'])
    await git(repo, ['config', 'user.email', 'alice@example.com'])
    await git(repo, ['config', 'user.name', 'Alice'])
    await mkdir(join(repo, 'sub'))
    await writeFile(join(repo, 'sub', 'file.txt'), 'hello\n')
    await git(repo, ['add', '-A'])
    await git(repo, ['commit', '-m', 'init'])
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => fake.server.close(() => resolve()))
    await rm(repo, { recursive: true, force: true })
    await rm(altDir, { recursive: true, force: true })
    await rm(plainDir, { recursive: true, force: true })
    await app.close()
    await db.close()
  })

  async function createConv(cwd: string): Promise<Conversation> {
    const res = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie },
      payload: { deviceId: device.id, harness: 'mock', cwd, title: 'Initial Title' },
    })
    expect(res.statusCode, res.body).toBe(200)
    return res.json() as Conversation
  }

  it('#8: overlapping slow cwd PATCH does not revert concurrent planMode, approvalMode, computerUse, or title updates', async () => {
    const conv = await createConv(repo)
    expect(conv.planMode).toBeFalsy()
    expect(conv.approvalMode).toBe('ask')
    expect(conv.computerUse).toBeFalsy()

    // Hold the remote /files/list probe so the cwd PATCH pauses mid-flight.
    const gate = fake.holdNextList()
    const slowCwdPromise = app.inject({
      method: 'PATCH',
      url: `/api/conversations/${conv.id}`,
      headers: { cookie },
      payload: { cwd: altDir },
    })

    // Wait until slow PATCH has read the initial conversation row and is awaiting /files/list.
    await gate.entered

    // Concurrent fast PATCH flips planMode, approvalMode, computerUse, and title while slow PATCH is suspended.
    const fastRes = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${conv.id}`,
      headers: { cookie },
      payload: {
        planMode: true,
        approvalMode: 'auto_edits',
        computerUse: true,
        title: 'Concurrent Plan Update',
      },
    })
    expect(fastRes.statusCode, fastRes.body).toBe(200)
    const fastBody = fastRes.json() as Conversation
    expect(fastBody.planMode).toBe(true)
    expect(fastBody.approvalMode).toBe('auto_edits')
    expect(fastBody.computerUse).toBe(true)
    expect(fastBody.title).toBe('Concurrent Plan Update')

    // Resume the slow cwd PATCH and verify it writes ONLY cwd without clobbering the fast PATCH.
    gate.release()
    const slowRes = await slowCwdPromise
    expect(slowRes.statusCode, slowRes.body).toBe(200)
    const slowBody = slowRes.json() as Conversation
    expect(slowBody.cwd).toBe(altDir)
    expect(slowBody.planMode).toBe(true)
    expect(slowBody.approvalMode).toBe('auto_edits')
    expect(slowBody.computerUse).toBe(true)
    expect(slowBody.title).toBe('Concurrent Plan Update')

    const freshRes = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conv.id}`,
      headers: { cookie },
    })
    expect(freshRes.statusCode).toBe(200)
    const fresh = freshRes.json() as Conversation
    expect(fresh.cwd).toBe(altDir)
    expect(fresh.planMode).toBe(true)
    expect(fresh.approvalMode).toBe('auto_edits')
    expect(fresh.computerUse).toBe(true)
    expect(fresh.title).toBe('Concurrent Plan Update')
  })

  it('#8: overlapping slow no-op cwd PATCH returns fresh state without reverting concurrent planMode', async () => {
    const conv = await createConv(repo)
    const gate = fake.holdNextList()
    const slowNoopPromise = app.inject({
      method: 'PATCH',
      url: `/api/conversations/${conv.id}`,
      headers: { cookie },
      payload: { cwd: repo },
    })
    await gate.entered

    const fastRes = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${conv.id}`,
      headers: { cookie },
      payload: { planMode: true },
    })
    expect(fastRes.statusCode).toBe(200)
    expect((fastRes.json() as Conversation).planMode).toBe(true)

    gate.release()
    const slowNoopRes = await slowNoopPromise
    expect(slowNoopRes.statusCode).toBe(200)
    expect((slowNoopRes.json() as Conversation).planMode).toBe(true)
  })

  it('#9: worktree setup preserves an existing user queue hold on success and does NOT auto-dispatch queued prompts', async () => {
    const conv = await createConv(join(repo, 'sub'))

    // User explicitly pauses the conversation queue with a custom reason.
    const holdRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/queue/hold`,
      headers: { cookie },
      payload: { held: true, reason: 'paused by user for review' },
    })
    expect(holdRes.statusCode, holdRes.body).toBe(200)
    expect(holdRes.json().queueHeld).toBe(true)
    expect(holdRes.json().queueHeldReason).toBe('paused by user for review')

    // Enqueue a prompt while the queue is held.
    const promptRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/prompt`,
      headers: { cookie },
      payload: { text: 'wait until I unpause' },
    })
    expect(promptRes.statusCode, promptRes.body).toBe(202)
    expect(promptRes.json().queued).toBe(true)
    const queuedId = promptRes.json().queuedPrompt.id as string

    // Run worktree setup -> succeeds and moves cwd, but MUST preserve the user's paused hold.
    const wtRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/worktree`,
      headers: { cookie },
    })
    expect(wtRes.statusCode, wtRes.body).toBe(200)
    const wtConv = wtRes.json() as Conversation
    expect(wtConv.cwd).toContain(join(repo, '.worktrees', 'morehelm-'))
    expect(wtConv.queueHeld).toBe(true)
    expect(wtConv.queueHeldReason).toBe('paused by user for review')

    // Give any accidental async queue release a tick to fire, then assert the queued prompt was NOT dispatched.
    await new Promise((r) => setTimeout(r, 80))
    const queueAfterWt = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conv.id}/queue`,
      headers: { cookie },
    })
    expect(queueAfterWt.statusCode).toBe(200)
    expect(queueAfterWt.json().queueHeld).toBe(true)
    expect(queueAfterWt.json().queueHeldReason).toBe('paused by user for review')
    expect(
      (queueAfterWt.json().items as Array<{ id: string; status: string }>).find(
        (p) => p.id === queuedId,
      )?.status,
    ).toBe('queued')

    // Explicit drain must also defer the prompt (never auto-dispatched while user hold is active).
    const startRun = vi.fn()
    const drained = await drainQueuedPrompts(db, {
      startRun,
      runs: createRunRegistry(),
    })
    expect(startRun).not.toHaveBeenCalled()
    expect(drained.started).toEqual([])
    expect(drained.deferred).toContain(queuedId)
  })

  it('#9: worktree setup preserves a user queue hold with no custom reason and keeps prior hold intact on error', async () => {
    // Case A: Prior user hold with no reason survives successful worktree setup.
    const convOk = await createConv(repo)
    const holdNoReason = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convOk.id}/queue/hold`,
      headers: { cookie },
      payload: { held: true },
    })
    expect(holdNoReason.statusCode).toBe(200)
    expect(holdNoReason.json().queueHeld).toBe(true)

    const queuedNoReason = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convOk.id}/prompt`,
      headers: { cookie },
      payload: { text: 'stay queued without custom reason' },
    })
    expect(queuedNoReason.statusCode).toBe(202)
    const queuedNoReasonId = queuedNoReason.json().queuedPrompt.id as string

    const wtOk = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convOk.id}/worktree`,
      headers: { cookie },
    })
    expect(wtOk.statusCode, wtOk.body).toBe(200)
    expect((wtOk.json() as Conversation).queueHeld).toBe(true)
    await new Promise((r) => setTimeout(r, 80))
    const queueNoReasonAfter = await app.inject({
      method: 'GET',
      url: `/api/conversations/${convOk.id}/queue`,
      headers: { cookie },
    })
    expect(queueNoReasonAfter.json().queueHeld).toBe(true)
    expect(
      (queueNoReasonAfter.json().items as Array<{ id: string; status: string }>).find(
        (p) => p.id === queuedNoReasonId,
      )?.status,
    ).toBe('queued')

    // Case B: Prior user hold with custom reason survives a FAILED worktree setup on a non-git dir.
    const convFail = await createConv(plainDir)
    const holdBeforeFail = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convFail.id}/queue/hold`,
      headers: { cookie },
      payload: { held: true, reason: 'keep paused until deploy' },
    })
    expect(holdBeforeFail.statusCode).toBe(200)

    const wtFail = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convFail.id}/worktree`,
      headers: { cookie },
    })
    expect(wtFail.statusCode).toBe(400)

    const afterFail = (
      await app.inject({
        method: 'GET',
        url: `/api/conversations/${convFail.id}`,
        headers: { cookie },
      })
    ).json() as Conversation
    expect(afterFail.queueHeld).toBe(true)
    expect(afterFail.queueHeldReason).toBe('keep paused until deploy')
  })

  it('#9: pausing queue mid-flight during worktree setup is preserved on completion, while unpaused setup still releases', async () => {
    // Subcase 1: User pauses mid-flight while worktree command is executing.
    const convMid = await createConv(repo)
    const execGate = fake.holdNextExecute()
    const wtMidPromise = app.inject({
      method: 'POST',
      url: `/api/conversations/${convMid.id}/worktree`,
      headers: { cookie },
    })
    await execGate.entered

    const midHold = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convMid.id}/queue/hold`,
      headers: { cookie },
      payload: { held: true, reason: 'paused during worktree' },
    })
    expect(midHold.statusCode).toBe(200)

    const queuedMid = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convMid.id}/prompt`,
      headers: { cookie },
      payload: { text: 'stay queued after mid-flight pause' },
    })
    expect(queuedMid.statusCode).toBe(202)
    const queuedMidId = queuedMid.json().queuedPrompt.id as string

    execGate.release()
    const wtMidRes = await wtMidPromise
    expect(wtMidRes.statusCode, wtMidRes.body).toBe(200)
    const midConv = wtMidRes.json() as Conversation
    expect(midConv.queueHeld).toBe(true)
    expect(midConv.queueHeldReason).toBe('paused during worktree')
    await new Promise((r) => setTimeout(r, 80))
    const queueMidAfter = await app.inject({
      method: 'GET',
      url: `/api/conversations/${convMid.id}/queue`,
      headers: { cookie },
    })
    expect(queueMidAfter.json().queueHeld).toBe(true)
    expect(
      (queueMidAfter.json().items as Array<{ id: string; status: string }>).find(
        (p) => p.id === queuedMidId,
      )?.status,
    ).toBe('queued')

    // Subcase 2: Normal unpaused worktree setup releases the temporary hold cleanly.
    const convNormal = await createConv(repo)
    const wtNormal = await app.inject({
      method: 'POST',
      url: `/api/conversations/${convNormal.id}/worktree`,
      headers: { cookie },
    })
    expect(wtNormal.statusCode, wtNormal.body).toBe(200)
    expect((wtNormal.json() as Conversation).queueHeld).toBeUndefined()
  })
})
