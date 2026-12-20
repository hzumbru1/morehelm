/**
 * Device-read auditing and sharee computer-use redaction (#72).
 *
 * Directory browsing, git status/diff, and desktop status used to
 * write no audit rows at all, while a conversation sharee watching a
 * live run could read the literal text the agent typed into the
 * owner's desktop. The audit half drives the real routes (a real
 * local repo, a fake Open Terminal desktop) and checks the
 * coalescing in both directions: polls fold, distinct reads don't.
 * The redaction half runs a real ACP agent that types a secret, with
 * the owner and a sharee subscribed to the same run.
 */
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { StreamEvent } from '@overseeker/shared'
import { buildApp } from '../src/app.js'
import { computerUseToolName, createShareeEventRedactor } from '../src/computer-use.js'
import type { Db } from '../src/db.js'
import {
  clearDeviceReadAuditCoalescing,
  writeCoalescedDeviceReadAudit,
} from '../src/device-access.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'

const execFileAsync = promisify(execFile)
const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const TYPED = 'typed-secret-hunter2'

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

interface User {
  id: string
  orgId: string
  cookie: string
}

async function waitFor<T>(get: () => T | undefined | null, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = get()
    if (value !== undefined && value !== null) return value
    if (Date.now() > deadline) throw new Error('timed out waiting for SSE')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function openEvents(baseUrl: string, user: User, conversationId: string) {
  const controller = new AbortController()
  const response = await fetch(`${baseUrl}/api/conversations/${conversationId}/events`, {
    headers: { cookie: user.cookie, accept: 'text/event-stream' },
    signal: controller.signal,
  })
  expect(response.status).toBe(200)
  const reader = response.body!.getReader()
  const decoder = new TextDecoder()
  const events: StreamEvent[] = []
  let raw = ''
  let buffer = ''
  const done = (async () => {
    try {
      for (;;) {
        const { value, done: ended } = await reader.read()
        if (ended) break
        const text = decoder.decode(value, { stream: true })
        raw += text
        buffer += text
        let boundary: number
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, boundary)
          buffer = buffer.slice(boundary + 2)
          for (const line of block.split('\n')) {
            if (line.startsWith('data:')) {
              events.push(JSON.parse(line.slice(5).trim()) as StreamEvent)
            }
          }
        }
      }
    } catch {
      /* aborted by the test */
    }
  })()
  return { events, done, raw: () => raw, close: () => controller.abort() }
}

describe('device read auditing (#72)', () => {
  let db: Db
  let app: FastifyInstance
  let alice: User
  let repoDir: string
  let ot: Server | null = null
  const saved = { ...process.env }

  async function register(email: string, name: string): Promise<User> {
    resetRateLimits()
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, name, password: 'Password123!', orgName: `${name} Corp` },
    })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { user: { id: string }; org: { id: string } }
    return { id: body.user.id, orgId: body.org.id, cookie: cookieOf(res) }
  }

  async function auditRows(action: string) {
    return db.all<{ metadata_json: string | null; actor_user_id: string | null }>(
      'SELECT metadata_json, actor_user_id FROM audit_events WHERE org_id = $1 AND action = $2 ORDER BY created_at ASC',
      [alice.orgId, action],
    )
  }

  beforeEach(async () => {
    process.env.ALLOW_REGISTRATION = 'true'
    process.env.INSTANCE_SECRET_KEY = 'cd'.repeat(32)
    clearDeviceReadAuditCoalescing()
    db = await createTestDb()
    app = buildApp(db)
    await app.ready()
    alice = await register('alice72@example.com', 'Alice')
    repoDir = await mkdtemp(join(tmpdir(), 'overseeker-audit72-'))
    const git = (args: string[]) => execFileAsync('git', args, { cwd: repoDir })
    await git(['init', '-b', 'main'])
    await git(['config', 'user.email', 'a@example.com'])
    await git(['config', 'user.name', 'A'])
    await writeFile(join(repoDir, 'one.txt'), 'one\n')
    await writeFile(join(repoDir, 'two.txt'), 'two\n')
    await git(['add', '.'])
    await git(['commit', '-m', 'initial'])
    await writeFile(join(repoDir, 'one.txt'), 'one changed\n')
    await writeFile(join(repoDir, 'two.txt'), 'two changed\n')
  })

  afterEach(async () => {
    if (ot) await new Promise<void>((resolve) => ot!.close(() => resolve()))
    ot = null
    await app.close()
    await db.close()
    await rm(repoDir, { recursive: true, force: true })
    clearDeviceReadAuditCoalescing()
    for (const key of ['ALLOW_REGISTRATION', 'INSTANCE_SECRET_KEY', 'ACP_COMMAND']) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })

  it('audits directory browsing, git status, and each distinct diff, folding polls of the same thing', async () => {
    const dev = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: { name: 'local', kind: 'local' },
    })
    const deviceId = (dev.json() as { id: string }).id
    const get = async (url: string) => {
      const res = await app.inject({ method: 'GET', url, headers: { cookie: alice.cookie } })
      expect(res.statusCode, url).toBe(200)
      return res
    }
    const q = encodeURIComponent(repoDir)
    // A pane polling the same directory and repo, plus two real diffs.
    for (let i = 0; i < 5; i += 1) await get(`/api/devices/${deviceId}/dirs?path=${q}`)
    for (let i = 0; i < 5; i += 1) await get(`/api/devices/${deviceId}/git?path=${q}`)
    await get(`/api/devices/${deviceId}/git/diff?path=${q}&file=one.txt`)
    await get(`/api/devices/${deviceId}/git/diff?path=${q}&file=one.txt`)
    await get(`/api/devices/${deviceId}/git/diff?path=${q}&file=two.txt`)
    // Staged is a different read of the same file, so it gets its own row.
    await get(`/api/devices/${deviceId}/git/diff?path=${q}&file=one.txt&staged=true`)

    const dirs = await auditRows('device.directory_list')
    expect(dirs).toHaveLength(1)
    expect(dirs[0]!.actor_user_id).toBe(alice.id)
    expect(JSON.parse(dirs[0]!.metadata_json!)).toMatchObject({ deviceId })
    expect(await auditRows('device.git_status')).toHaveLength(1)
    const diffs = await auditRows('device.git_diff')
    expect(diffs).toHaveLength(3)
    expect(diffs.map((r) => JSON.parse(r.metadata_json!).file)).toEqual([
      'one.txt',
      'two.txt',
      'one.txt',
    ])
  })

  it('audits desktop status polls as one row per window, while screenshots keep their own', async () => {
    ot = createServer((req, res) => {
      if (req.url === '/desktop') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ width: 1280, height: 800 }))
      } else if (req.url === '/desktop/screenshot') {
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    await new Promise<void>((resolve) => ot!.listen(0, '127.0.0.1', resolve))
    const baseUrl = `http://127.0.0.1:${(ot.address() as AddressInfo).port}`
    const dev = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: { name: 'box', kind: 'open-terminal', baseUrl, token: 'tok' },
    })
    const deviceId = (dev.json() as { id: string }).id
    for (let i = 0; i < 6; i += 1) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/devices/${deviceId}/desktop/status`,
        headers: { cookie: alice.cookie },
      })
      expect(res.statusCode).toBe(200)
    }
    for (let i = 0; i < 2; i += 1) {
      await app.inject({
        method: 'GET',
        url: `/api/devices/${deviceId}/desktop/screenshot`,
        headers: { cookie: alice.cookie },
      })
    }
    const rows = await auditRows('device.desktop_access')
    const surfaces = rows.map((r) => JSON.parse(r.metadata_json!).surface)
    expect(surfaces.filter((s) => s === 'status')).toHaveLength(1)
    expect(surfaces.filter((s) => s === 'screenshot')).toHaveLength(2)
  })

  it('carries the folded count onto the next row and never coalesces across actors or forged separators', async () => {
    const base = {
      orgId: alice.orgId,
      actorUserId: alice.id,
      action: 'device.git_status',
      deviceId: 'dev-1',
      ownerUserId: alice.id,
      coalesceKey: '/repo',
      metadata: { path: '/repo' },
    }
    expect(await writeCoalescedDeviceReadAudit(db, base, { now: 0, windowMs: 1_000 })).toBe(true)
    expect(await writeCoalescedDeviceReadAudit(db, base, { now: 100, windowMs: 1_000 })).toBe(false)
    expect(await writeCoalescedDeviceReadAudit(db, base, { now: 200, windowMs: 1_000 })).toBe(false)
    // Another actor reading the same thing is another row, always.
    expect(
      await writeCoalescedDeviceReadAudit(db, { ...base, actorUserId: 'someone-else' }, { now: 200, windowMs: 1_000 }),
    ).toBe(true)
    // A path crafted to look like a different key's separator isn't one.
    expect(
      await writeCoalescedDeviceReadAudit(db, { ...base, coalesceKey: '/repo|1:x' }, { now: 200, windowMs: 1_000 }),
    ).toBe(true)
    expect(await writeCoalescedDeviceReadAudit(db, base, { now: 1_500, windowMs: 1_000 })).toBe(true)
    const rows = await auditRows('device.git_status')
    expect(rows).toHaveLength(4)
    expect(JSON.parse(rows.at(-1)!.metadata_json!)).toMatchObject({ coalescedReads: 2 })
  })

  it('gives a sharee the conversation but not what was typed into the owner\u2019s desktop', async () => {
    process.env.ACP_COMMAND = `${process.execPath} ${FIXTURE} --scenario=desktop-type`
    const bobRaw = await register('bob72@example.com', 'Bob')
    await db.run('DELETE FROM memberships WHERE user_id = $1', [bobRaw.id])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      alice.orgId,
      bobRaw.id,
      'member',
    ])
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'bob72@example.com', password: 'Password123!' },
    })
    const bob: User = { id: bobRaw.id, orgId: alice.orgId, cookie: cookieOf(login) }

    const dev = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: { name: 'local', kind: 'local' },
    })
    const conv = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: (dev.json() as { id: string }).id, harness: 'opencode', cwd: repoDir },
    })
    expect(conv.statusCode).toBe(200)
    const conversationId = (conv.json() as { id: string }).id
    const share = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversationId}/share`,
      headers: { cookie: alice.cookie },
      payload: { userId: bob.id },
    })
    expect(share.statusCode).toBe(200)

    await app.listen({ port: 0, host: '127.0.0.1' })
    const address = app.server.address() as AddressInfo
    const baseUrl = `http://127.0.0.1:${address.port}`
    const owner = await openEvents(baseUrl, alice, conversationId)
    const sharee = await openEvents(baseUrl, bob, conversationId)
    try {
      const posted = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/prompt`,
        headers: { cookie: alice.cookie },
        payload: { text: 'type it in for me' },
      })
      expect(posted.statusCode).toBe(202)
      const request = await waitFor(() =>
        owner.events.find((e) => e.type === 'permission.request'),
      )
      // The owner can see exactly what they're approving.
      expect(JSON.stringify(request)).toContain(TYPED)
      const answered = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/permissions/${(request as { id: string }).id}`,
        headers: { cookie: alice.cookie },
        payload: { optionId: 'allow_once' },
      })
      expect(answered.statusCode).toBe(200)
      await waitFor(() => sharee.events.find((e) => e.type === 'done'))
      await waitFor(() => owner.events.find((e) => e.type === 'done'))
    } finally {
      owner.close()
      sharee.close()
      await Promise.all([owner.done, sharee.done])
    }

    expect(owner.raw()).toContain(TYPED)
    expect(owner.raw()).toContain('SCREENSHOT-BYTES-MARKER')
    // Nothing typed, no screenshot, not even inside a tool title.
    expect(sharee.raw()).not.toContain(TYPED)
    expect(sharee.raw()).not.toContain('SCREENSHOT-BYTES-MARKER')
    // The shared transcript still reads as a transcript: the desktop
    // call is there and marked redacted, and ordinary tools are whole.
    const call = sharee.events.find((e) => e.type === 'tool.call' && e.id === 'tool-1')
    expect(call).toMatchObject({ name: 'desktop_type', args: { redacted: true } })
    expect(sharee.events.find((e) => e.type === 'tool.call' && e.id === 'tool-2')).toMatchObject({
      name: 'read_file',
      args: { path: 'README.md' },
    })
    expect(sharee.events.find((e) => e.type === 'tool.result' && e.id === 'tool-2')).toMatchObject({
      ok: true,
      result: { path: 'README.md', bytes: 1024 },
    })

    // A late sharee replaying the recent buffer gets the same view.
    const late = await openEvents(baseUrl, bob, conversationId)
    try {
      await waitFor(() => late.events.find((e) => e.type === 'done'))
      expect(late.raw()).not.toContain(TYPED)
      expect(late.raw()).not.toContain('SCREENSHOT-BYTES-MARKER')
    } finally {
      late.close()
      await late.done
    }
  })
})

describe('sharee event redactor shapes (#72)', () => {
  it('recognises the desktop tools however an agent spells them', () => {
    for (const name of [
      'desktop_type',
      'overseeker-desktop_desktop_type',
      'mcp__overseeker-desktop__desktop_key',
      'overseeker-desktop/desktop_click',
      'Desktop_Screenshot',
      'desktop_type: "hunter2"',
    ]) {
      expect(computerUseToolName(name), name).not.toBeNull()
    }
    for (const name of ['read_file', 'edit', 'bash', 'desktops', 'type']) {
      expect(computerUseToolName(name), name).toBeNull()
    }
  })

  it('redacts key sequences and results, frees a reused call id, and leaves unseen results alone', () => {
    const redact = createShareeEventRedactor()
    expect(
      redact({ type: 'tool.call', id: '1', name: 'desktop_key', args: { key: 'h' } }),
    ).toMatchObject({ name: 'desktop_key', args: { redacted: true } })
    expect(redact({ type: 'tool.result', id: '1', ok: false, result: 'h failed' })).toMatchObject({
      ok: false,
      result: { redacted: true },
    })
    // The next run reuses id 1 for an ordinary tool.
    expect(redact({ type: 'tool.call', id: '1', name: 'read', args: { p: 1 } })).toMatchObject({
      name: 'read',
      args: { p: 1 },
    })
    expect(redact({ type: 'tool.result', id: '1', ok: true, result: 'contents' })).toMatchObject({
      result: 'contents',
    })
    expect(redact({ type: 'tool.result', id: 'never-seen', ok: true, result: 42 })).toMatchObject({
      result: 42,
    })
    expect(
      redact({
        type: 'permission.request',
        id: 'p1',
        tool: 'desktop_type: "hunter2"',
        options: [],
        toolCallId: '9',
        args: { text: 'hunter2' },
      }),
    ).toMatchObject({ tool: 'desktop_type', args: { redacted: true } })
    expect(redact({ type: 'tool.result', id: '9', ok: true, result: 'shot' })).toMatchObject({
      result: { redacted: true },
    })
  })
})
