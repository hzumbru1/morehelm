/**
 * Checkpoint tests (see docs/checkpoints.md).
 *
 * Three layers:
 *  - tracker unit tests against an in-memory CheckpointFileAccess
 *    (capture bookkeeping for edit/write/patch, dedupe, size caps,
 *    no-files-API devices, git reconciliation);
 *  - HTTP tests against a fake Open Terminal device (an in-memory file
 *    map speaking /files/list|read|write|delete + /git/status): list
 *    shape (never any pre-image content), rewind restoring modified
 *    files, resurrecting deleted ones, removing created ones, undoing
 *    later checkpoints too, flagging messages, recomputing the flags on
 *    a second rewind, uncheckpointed reporting, tenancy 404s, and the
 *    live-run 409;
 *  - one chat integration test: a mock-harness run creates and finalizes
 *    a checkpoint through the real run path.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  ChatMessage,
  Conversation,
  ConversationCheckpoint,
  Device,
  GitStatus,
  RewindResult,
} from '@morehelm/shared'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import {
  insertMessage,
  registerConversationRoutes,
  requireConversationRow,
} from '../src/routes/conversations.js'
import { registerChatRoutes, type ChatRoutesHandle } from '../src/routes/chat.js'
import { registerCheckpointRoutes } from '../src/routes/checkpoints.js'
import { createRunRegistry, type ActiveRun, type RunRegistry } from '../src/runs.js'
import {
  CheckpointTracker,
  NO_FILES_API_REASON,
  buildCheckpointSnapshot,
  type CheckpointListEntry,
  type CheckpointSnapshot,
  createCheckpointRow,
  localCheckpointAccess,
  openTerminalCheckpointAccess,
  parsePatchPaths,
  resolveCheckpointPath,
  saveCheckpointEntries,
  type CheckpointEntry,
  type CheckpointFileAccess,
} from '../src/checkpoints.js'
import { MOCK_PERMISSION_ID } from '../src/acp/mock.js'

/* ------------------------------------------------------------------ fakes */

class FakeAccess implements CheckpointFileAccess {
  readonly files = new Map<string, string>()
  async read(path: string) {
    const content = this.files.get(path)
    return content === undefined ? { status: 'missing' as const } : { status: 'ok' as const, content }
  }
  async write(path: string, content: string): Promise<void> {
    this.files.set(path, content)
  }
  async remove(path: string): Promise<void> {
    this.files.delete(path)
  }
  async gitStatus(): Promise<GitStatus | null> {
    return null
  }
}

interface FakeDevice {
  baseUrl: string
  files: Map<string, string>
  close(): Promise<void>
}

/** In-memory Open Terminal stand-in: the four file routes + git status. */
async function startFakeDevice(): Promise<FakeDevice> {
  const files = new Map<string, string>()
  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const send = (status: number, body: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      if (url.pathname === '/files/list') {
        const dir = url.searchParams.get('directory') ?? '.'
        const prefix = dir.endsWith('/') ? dir : `${dir}/`
        const entries: { name: string; type: string; size: number }[] = []
        const seen = new Set<string>()
        for (const [path, content] of files) {
          if (!path.startsWith(prefix)) continue
          const rest = path.slice(prefix.length)
          const name = rest.split('/')[0] ?? ''
          if (!name || seen.has(name)) continue
          seen.add(name)
          entries.push({ name, type: rest.includes('/') ? 'directory' : 'file', size: content.length })
        }
        send(200, { dir, entries })
        return
      }
      if (url.pathname === '/files/read') {
        const path = url.searchParams.get('path') ?? ''
        const content = files.get(path)
        if (content === undefined) return send(404, { detail: 'File not found' })
        return send(200, { path, content })
      }
      if (url.pathname === '/files/write' && req.method === 'POST') {
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer))
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          path: string
          content: string
        }
        files.set(body.path, body.content)
        return send(200, { path: body.path })
      }
      if (url.pathname === '/files/delete' && req.method === 'DELETE') {
        const path = url.searchParams.get('path') ?? ''
        if (!files.delete(path)) return send(404, { detail: 'Path not found' })
        return send(200, { path })
      }
      if (url.pathname === '/git/status') {
        return send(200, { is_repo: false, branch: '', upstream: '', ahead: 0, behind: 0, files: [] })
      }
      return send(404, { detail: 'not found' })
    })().catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ detail: 'fake failure' }))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    files,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/* ---------------------------------------------------------------- helpers */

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

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function buildApp(db: Db): Promise<{ app: FastifyInstance; runs: RunRegistry; chat: ChatRoutesHandle }> {
  const app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  registerConversationRoutes(app, db)
  const runs = createRunRegistry()
  const chat = registerChatRoutes(app, db, { runs })
  registerCheckpointRoutes(app, db, { runs })
  await app.ready()
  return { app, runs, chat }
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
  baseUrl: string,
): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload: { name: 'dev', kind: 'open-terminal', baseUrl, token: 'fake-token' },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Device
}

async function createConversation(
  app: FastifyInstance,
  user: TestUser,
  deviceId: string,
): Promise<Conversation> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations',
    headers: { cookie: user.cookie },
    payload: { deviceId, harness: 'mock', cwd: '/work' },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation
}

async function getCheckpoints(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
): Promise<{ status: number; body: ConversationCheckpoint[] }> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/conversations/${conversationId}/checkpoints`,
    headers: { cookie: user.cookie },
  })
  return { status: res.statusCode, body: res.json() as ConversationCheckpoint[] }
}

async function getMessages(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
): Promise<ChatMessage[]> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/conversations/${conversationId}/messages`,
    headers: { cookie: user.cookie },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as ChatMessage[]
}

async function postRewind(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
  checkpointId: string,
): Promise<{ status: number; body: RewindResult & { error?: string } }> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/checkpoints/${checkpointId}/rewind`,
    headers: { cookie: user.cookie },
  })
  return { status: res.statusCode, body: res.json() as RewindResult & { error?: string } }
}

async function waitFor<T>(get: () => Promise<T | undefined>, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await get()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

/* ------------------------------------------------------- tracker (unit) */

describe('CheckpointTracker capture', () => {
  it('records an edit of an existing file as modified with its pre-image', async () => {
    const access = new FakeAccess()
    access.files.set('/work/a.txt', 'before')
    const tracker = new CheckpointTracker(access, '/work')
    await tracker.observe('edit', { path: 'a.txt', oldString: 'before', newString: 'after' })
    const entries = tracker.finalEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      path: '/work/a.txt',
      kind: 'modified',
      existedBefore: true,
      preimage: 'before',
      captured: true,
    })
  })

  it('records a write to a missing file as created, and to an existing file as modified', async () => {
    const access = new FakeAccess()
    access.files.set('/work/existing.txt', 'old')
    const tracker = new CheckpointTracker(access, '/work')
    await tracker.observe('write', { path: '/work/new.txt', content: 'fresh' })
    // Claude's spelling of the same tool.
    await tracker.observe('Write', { file_path: '/work/existing.txt', content: 'replaced' })
    const entries = tracker.finalEntries()
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({ path: '/work/new.txt', kind: 'created', existedBefore: false, captured: true })
    expect(entries[1]).toMatchObject({ path: '/work/existing.txt', kind: 'modified', existedBefore: true, preimage: 'old', captured: true })
  })

  it('parses patch headers into add/update/delete captures', async () => {
    const access = new FakeAccess()
    access.files.set('/work/up.txt', 'up-old')
    access.files.set('/work/del.txt', 'del-old')
    const tracker = new CheckpointTracker(access, '/work')
    await tracker.observe('patch', {
      patchText: [
        '*** Add File: added.txt',
        '*** Update File: up.txt',
        '*** Delete File: del.txt',
      ].join('\n'),
    })
    const entries = tracker.finalEntries()
    expect(entries.map((e) => [e.path, e.kind, e.captured])).toEqual([
      ['/work/added.txt', 'created', true],
      ['/work/up.txt', 'modified', true],
      ['/work/del.txt', 'deleted', true],
    ])
    expect(entries[2]?.preimage).toBe('del-old')
  })

  it('keeps the first observation of a path (the true pre-image)', async () => {
    const access = new FakeAccess()
    access.files.set('/work/a.txt', 'first')
    const tracker = new CheckpointTracker(access, '/work')
    await tracker.observe('edit', { path: '/work/a.txt', oldString: 'first', newString: 'second' })
    access.files.set('/work/a.txt', 'second')
    // The permission request for the same edit observes it again.
    await tracker.observe('edit', { path: '/work/a.txt', oldString: 'second', newString: 'third' })
    const entries = tracker.finalEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]?.preimage).toBe('first')
  })

  it('marks oversized files and over-cap checkpoints as uncheckpointed, never failing', async () => {
    const access = new FakeAccess()
    access.files.set('/work/big.txt', 'x'.repeat(64))
    access.files.set('/work/one.txt', 'y'.repeat(20))
    access.files.set('/work/two.txt', 'z'.repeat(20))
    const tracker = new CheckpointTracker(access, '/work', {
      perFileBytes: 32,
      totalBytes: 30,
      maxFiles: 200,
    })
    await tracker.observe('write', { path: '/work/big.txt', content: 'new' })
    await tracker.observe('write', { path: '/work/one.txt', content: 'new' })
    await tracker.observe('write', { path: '/work/two.txt', content: 'new' })
    const entries = tracker.finalEntries()
    expect(entries).toHaveLength(3)
    expect(entries[0]).toMatchObject({ captured: false })
    expect(entries[0]?.reason).toContain('per-file checkpoint cap')
    expect(entries[1]).toMatchObject({ captured: true, preimage: 'y'.repeat(20) })
    expect(entries[2]).toMatchObject({ captured: false })
    expect(entries[2]?.reason).toContain('checkpoint size cap')
  })

  it('records changes on a device without a files API as uncheckpointed', async () => {
    const tracker = new CheckpointTracker(null, '/work')
    await tracker.observe('edit', { path: '/work/a.txt', oldString: 'a', newString: 'b' })
    const entries = tracker.finalEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ captured: false, existedBefore: null, reason: NO_FILES_API_REASON })
  })

  it('ignores non-file tools', async () => {
    const tracker = new CheckpointTracker(new FakeAccess(), '/work')
    await tracker.observe('read_file', { path: '/work/a.txt' })
    await tracker.observe('bash', { command: 'echo hi > /work/a.txt' })
    expect(tracker.finalEntries()).toHaveLength(0)
  })

  it('reconciles git changes as post-hoc uncheckpointed entries', async () => {
    const access = new FakeAccess()
    access.files.set('/repo/seen.txt', 'seen-old')
    const tracker = new CheckpointTracker(access, '/repo')
    await tracker.observe('edit', { path: '/repo/seen.txt', oldString: 'seen-old', newString: 'x' })
    const before: GitStatus = {
      isRepo: true,
      branch: 'main',
      upstream: '',
      ahead: 0,
      behind: 0,
      root: '/repo',
      files: [{ path: 'dirty.txt', status: 'modified', staged: false, unstaged: true, additions: 1, deletions: 0 }],
    }
    const after: GitStatus = {
      ...before,
      files: [
        ...before.files,
        { path: 'seen.txt', status: 'modified', staged: false, unstaged: true, additions: 1, deletions: 1 },
        { path: 'shell-made.txt', status: 'modified', staged: false, unstaged: true, additions: 3, deletions: 0 },
        { path: 'shell-new.txt', status: 'untracked', staged: false, unstaged: false, additions: 0, deletions: 0 },
      ],
    }
    tracker.reconcile(before, after)
    const entries = tracker.finalEntries()
    // seen.txt stays the single captured entry; dirty.txt predates the run;
    // the two shell files arrive as post-hoc uncheckpointed entries.
    expect(entries.map((e) => e.path)).toEqual(['/repo/seen.txt', '/repo/shell-made.txt', '/repo/shell-new.txt'])
    expect(entries[0]).toMatchObject({ captured: true, capture: 'pre' })
    expect(entries[1]).toMatchObject({ captured: false, capture: 'posthoc', kind: 'modified' })
    expect(entries[2]).toMatchObject({ captured: false, capture: 'posthoc', kind: 'created' })
  })
})

/* ------------------------------------------------- run-start snapshot */

class SnapshotAccess extends FakeAccess {
  async list(path: string): Promise<CheckpointListEntry[] | null> {
    const prefix = path.endsWith('/') ? path : `${path}/`
    const entries: CheckpointListEntry[] = []
    const seen = new Set<string>()
    for (const [filePath, content] of this.files) {
      if (!filePath.startsWith(prefix)) continue
      const rest = filePath.slice(prefix.length)
      const name = rest.split('/')[0] ?? ''
      if (!name || seen.has(name)) continue
      seen.add(name)
      const isDirectory = rest.includes('/')
      entries.push({
        path: `${prefix}${name}`,
        isDirectory,
        ...(isDirectory ? {} : { size: content.length }),
      })
    }
    return entries
  }
}

describe('run-start snapshot', () => {
  it('walks the tree, skips .git, and records contents within caps', async () => {
    const access = new SnapshotAccess()
    access.files.set('/work/a.txt', 'alpha')
    access.files.set('/work/sub/b.txt', 'beta')
    access.files.set('/work/.git/config', 'git-internal')
    const snapshot = await buildCheckpointSnapshot(access, '/work')
    expect(snapshot).not.toBeNull()
    expect(snapshot?.complete).toBe(true)
    expect(snapshot?.files.get('/work/a.txt')).toBe('alpha')
    expect(snapshot?.files.get('/work/sub/b.txt')).toBe('beta')
    expect(snapshot?.knownFiles.has('/work/.git/config')).toBe(false)
    expect(snapshot?.skippedPrefixes).toEqual(['/work/.git'])
  })

  it('prefers the snapshot pre-image over a live read that already lost the race', async () => {
    const access = new SnapshotAccess()
    access.files.set('/work/a.txt', 'run-start content')
    const snapshot = await buildCheckpointSnapshot(access, '/work')
    // The agent's write lands before the hub observes the tool call.
    access.files.set('/work/a.txt', 'post-edit content')
    const tracker = new CheckpointTracker(access, '/work', undefined, Promise.resolve(snapshot))
    await tracker.observe('write', { path: 'a.txt', content: 'post-edit content' })
    const entries = tracker.finalEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      path: '/work/a.txt',
      kind: 'modified',
      existedBefore: true,
      preimage: 'run-start content',
      captured: true,
    })
  })

  it('proves absence from a complete snapshot without a live read', async () => {
    const access = new SnapshotAccess()
    const snapshot = await buildCheckpointSnapshot(access, '/work')
    // A file appearing at this path now must not fool capture into
    // calling it modified: at run start it did not exist.
    access.files.set('/work/new.txt', 'created mid-run')
    const tracker = new CheckpointTracker(access, '/work', undefined, Promise.resolve(snapshot))
    await tracker.observe('write', { path: 'new.txt', content: 'created mid-run' })
    const entries = tracker.finalEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ path: '/work/new.txt', kind: 'created', existedBefore: false, captured: true })
  })

  it('falls back to a live read when the snapshot is incomplete', async () => {
    const access = new SnapshotAccess()
    access.files.set('/work/a.txt', 'live content')
    const partial: CheckpointSnapshot = {
      complete: false,
      files: new Map(),
      knownFiles: new Set(),
      skippedPrefixes: [],
      listedDirs: new Set(),
      names: new Set(),
    }
    const tracker = new CheckpointTracker(access, '/work', undefined, Promise.resolve(partial))
    await tracker.observe('write', { path: 'a.txt', content: 'newer' })
    const entries = tracker.finalEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ kind: 'modified', preimage: 'live content', captured: true })
  })
})

describe('checkpoint path helpers', () => {
  it('resolves tool paths against the cwd and parses patch headers', () => {
    expect(resolveCheckpointPath('/work', 'src/a.ts')).toBe('/work/src/a.ts')
    expect(resolveCheckpointPath('/work', '../escape.txt')).toBe('/work/escape.txt')
    expect(resolveCheckpointPath('/work', '/abs/b.ts')).toBe('/abs/b.ts')
    expect(resolveCheckpointPath(null, 'rel.ts')).toBe('rel.ts')
    expect(parsePatchPaths('*** Add File: a.txt\n*** Delete File: b.txt\nnoise')).toEqual([
      { path: 'a.txt', kind: 'created' },
      { path: 'b.txt', kind: 'deleted' },
    ])
  })

  it('strips only complete dot segments, never a filename leading dot', () => {
    // Dotfiles keep their dot: a character-class strip turned `.env`
    // into `env`, so the dotfile was never captured and a rewind could
    // delete or overwrite the unrelated file at the mangled path.
    expect(resolveCheckpointPath('/work', '.env')).toBe('/work/.env')
    expect(resolveCheckpointPath('/work', '.gitignore')).toBe('/work/.gitignore')
    expect(resolveCheckpointPath('/work', '.github/workflows/ci.yml')).toBe(
      '/work/.github/workflows/ci.yml',
    )
    expect(resolveCheckpointPath('/work', './x.ts')).toBe('/work/x.ts')
    expect(resolveCheckpointPath('/work', './.env')).toBe('/work/.env')
    expect(resolveCheckpointPath('/work', './../x.ts')).toBe('/work/x.ts')
    expect(resolveCheckpointPath('/work', '../.env')).toBe('/work/.env')
    expect(resolveCheckpointPath('/work', '../../etc/passwd')).toBe('/work/etc/passwd')
  })
})

/* ------------------------------------------------------- persistence */

describe('checkpoint persistence', () => {
  let db: Db

  beforeEach(async () => {
    db = await createTestDb()
  })

  afterEach(async () => {
    await db.close()
  })

  function makeEntry(path: string, preimage: string | null): CheckpointEntry {
    return {
      path,
      kind: preimage === null ? 'created' : 'modified',
      existedBefore: preimage !== null,
      preimage,
      captured: true,
      capture: 'pre',
      reason: null,
    }
  }

  async function makeCheckpoint(): Promise<string> {
    return createCheckpointRow(db, {
      orgId: 'org-1',
      conversationId: 'conv-1',
      deviceId: 'dev-1',
      userMessageId: null,
      cwd: '/work',
      createdAt: new Date().toISOString(),
    })
  }

  async function storedCount(checkpointId: string): Promise<number> {
    const rows = await db.all('SELECT id FROM checkpoint_files WHERE checkpoint_id = $1', [
      checkpointId,
    ])
    return rows.length
  }

  async function finishedAt(checkpointId: string): Promise<string | null> {
    const row = await db.get<{ finished_at: string | null }>(
      'SELECT finished_at FROM checkpoints WHERE id = $1',
      [checkpointId],
    )
    return row?.finished_at ?? null
  }

  it('rolls the whole save back when an insert fails partway, and a retry stores exactly the full set', async () => {
    const id = await makeCheckpoint()
    const entries = [
      makeEntry('/work/a.txt', 'a'),
      makeEntry('/work/b.txt', 'b'),
      makeEntry('/work/c.txt', 'c'),
    ]
    // Fail the second insert (position 1) from inside the database, so
    // the failure lands mid-save exactly like a transient DB error.
    // Without a transaction the first entry would stay stored with
    // finished_at NULL — a checkpoint that can never be rewound.
    await db.exec(
      `CREATE OR REPLACE FUNCTION fail_checkpoint_file_insert() RETURNS trigger AS $$
       BEGIN
         IF NEW.position = 1 THEN RAISE EXCEPTION 'injected save failure'; END IF;
         RETURN NEW;
       END;
       $$ LANGUAGE plpgsql`,
    )
    await db.exec(
      'CREATE TRIGGER fail_checkpoint_file_insert BEFORE INSERT ON checkpoint_files FOR EACH ROW EXECUTE FUNCTION fail_checkpoint_file_insert()',
    )
    try {
      await expect(saveCheckpointEntries(db, id, entries)).rejects.toThrow('injected save failure')
    } finally {
      await db.exec('DROP TRIGGER fail_checkpoint_file_insert ON checkpoint_files')
      await db.exec('DROP FUNCTION fail_checkpoint_file_insert()')
    }
    expect(await storedCount(id)).toBe(0)
    expect(await finishedAt(id)).toBeNull()

    // A clean retry stores exactly the three entries — not the partial
    // row plus three more.
    await saveCheckpointEntries(db, id, entries)
    expect(await storedCount(id)).toBe(3)
    expect(await finishedAt(id)).not.toBeNull()
  })

  it('stores each entry once even when the save is invoked twice', async () => {
    const id = await makeCheckpoint()
    const entries = [makeEntry('/work/a.txt', 'a'), makeEntry('/work/b.txt', 'b')]
    await saveCheckpointEntries(db, id, entries)
    await saveCheckpointEntries(db, id, entries)
    expect(await storedCount(id)).toBe(2)
    expect(await finishedAt(id)).not.toBeNull()
  })
})

/* ------------------------------------------------------------ HTTP tests */

describe('checkpoints over HTTP', () => {
  let db: Db
  let fake: FakeDevice

  beforeEach(async () => {
    db = await createTestDb()
    fake = await startFakeDevice()
  })

  afterEach(async () => {
    await fake.close()
    await db.close()
  })

  /** Seed one finished checkpoint by driving the tracker against the fake device. */
  async function seedRun(
    user: TestUser,
    conversation: Conversation,
    deviceId: string,
    userMessageId: string,
    observations: [string, unknown][],
  ): Promise<string> {
    const access = openTerminalCheckpointAccess({ baseUrl: fake.baseUrl, token: 'fake-token' })
    const tracker = new CheckpointTracker(access, '/work')
    for (const [tool, args] of observations) await tracker.observe(tool, args)
    const id = await createCheckpointRow(db, {
      orgId: user.orgId,
      conversationId: conversation.id,
      deviceId,
      userMessageId,
      cwd: '/work',
      createdAt: new Date().toISOString(),
    })
    await saveCheckpointEntries(db, id, tracker.finalEntries())
    return id
  }

  it('lists checkpoints without ever exposing pre-image content', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addDevice(app, user, fake.baseUrl)
      const conversation = await createConversation(app, user, device.id)
      fake.files.set('/work/a.txt', 'PREIMAGE-CONTENT-A')
      const userMessage = await insertMessage(db, {
        conversationId: conversation.id,
        role: 'user',
        content: 'change a',
      })
      await seedRun(user, conversation, device.id, userMessage.id, [
        ['edit', { path: '/work/a.txt', oldString: 'PREIMAGE-CONTENT-A', newString: 'changed' }],
        ['write', { path: '/work/new.txt', content: 'fresh' }],
      ])

      const { status, body } = await getCheckpoints(app, user, conversation.id)
      expect(status).toBe(200)
      expect(body).toHaveLength(1)
      expect(body[0]?.summary).toEqual({ modified: 1, created: 1, deleted: 0, uncheckpointed: 0 })
      expect(body[0]?.files.map((f) => [f.path, f.kind, f.captured])).toEqual([
        ['/work/a.txt', 'modified', true],
        ['/work/new.txt', 'created', true],
      ])
      expect(JSON.stringify(body)).not.toContain('PREIMAGE-CONTENT-A')
    } finally {
      await app.close()
    }
  })

  it('rewinds: restores modified, resurrects deleted, removes created, undoes later runs, flags messages', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addDevice(app, user, fake.baseUrl)
      const conversation = await createConversation(app, user, device.id)

      fake.files.set('/work/a.txt', 'v1')
      fake.files.set('/work/gone.txt', 'keep me')
      const m1 = await insertMessage(db, { conversationId: conversation.id, role: 'user', content: 'run one' })
      const cp1 = await seedRun(user, conversation, device.id, m1.id, [
        ['edit', { path: '/work/a.txt', oldString: 'v1', newString: 'v2' }],
        ['write', { path: '/work/created.txt', content: 'hello' }],
        ['patch', { patchText: '*** Delete File: /work/gone.txt' }],
      ])
      // The agent's run applies its changes.
      fake.files.set('/work/a.txt', 'v2')
      fake.files.set('/work/created.txt', 'hello')
      fake.files.delete('/work/gone.txt')
      await insertMessage(db, { conversationId: conversation.id, role: 'assistant', content: 'done one' })

      const m3 = await insertMessage(db, { conversationId: conversation.id, role: 'user', content: 'run two' })
      const cp2 = await seedRun(user, conversation, device.id, m3.id, [
        ['edit', { path: '/work/a.txt', oldString: 'v2', newString: 'v3' }],
      ])
      fake.files.set('/work/a.txt', 'v3')
      await insertMessage(db, { conversationId: conversation.id, role: 'assistant', content: 'done two' })

      const { status, body } = await postRewind(app, user, conversation.id, cp1)
      expect(status).toBe(200)
      expect(body.restored.sort()).toEqual(['/work/a.txt', '/work/gone.txt'])
      expect(body.deleted).toEqual(['/work/created.txt'])
      expect(body.notRestored).toEqual([])
      expect(body.messagesRewound).toBe(3)
      expect(fake.files.get('/work/a.txt')).toBe('v1')
      expect(fake.files.get('/work/gone.txt')).toBe('keep me')
      expect(fake.files.has('/work/created.txt')).toBe(false)

      let messages = await getMessages(app, user, conversation.id)
      expect(messages.map((m) => [m.content, m.rewound ?? false])).toEqual([
        ['run one', false],
        ['done one', true],
        ['run two', true],
        ['done two', true],
      ])

      // Rewinding to the later checkpoint recomputes the flags: only the
      // messages after run two's prompt stay rewound, and a.txt returns
      // to run two's pre-image (v2), not run one's.
      const second = await postRewind(app, user, conversation.id, cp2)
      expect(second.status).toBe(200)
      expect(second.body.messagesRewound).toBe(1)
      expect(fake.files.get('/work/a.txt')).toBe('v2')
      messages = await getMessages(app, user, conversation.id)
      expect(messages.map((m) => m.rewound ?? false)).toEqual([false, false, false, true])
    } finally {
      await app.close()
    }
  })

  it('captures and rewinds a dotfile under its real name, leaving a same-stem file untouched', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addDevice(app, user, fake.baseUrl)
      const conversation = await createConversation(app, user, device.id)

      // The run writes `.env` by relative path. A genuine file named
      // `env` (no dot) sits beside it and must never be captured,
      // restored, or deleted: the pre-fix path resolution mangled
      // `.env` to `env` and did exactly that.
      fake.files.set('/work/.env', 'SECRET=old')
      fake.files.set('/work/env', 'genuine unrelated file')
      const m1 = await insertMessage(db, {
        conversationId: conversation.id,
        role: 'user',
        content: 'rotate the secret',
      })
      const cp = await seedRun(user, conversation, device.id, m1.id, [
        ['write', { path: '.env', content: 'SECRET=new' }],
      ])

      const { status: listStatus, body: listed } = await getCheckpoints(app, user, conversation.id)
      expect(listStatus).toBe(200)
      expect(listed).toHaveLength(1)
      expect(listed[0]?.summary).toEqual({ modified: 1, created: 0, deleted: 0, uncheckpointed: 0 })
      expect(listed[0]?.files).toEqual([{ path: '/work/.env', kind: 'modified', captured: true }])

      // The agent's write lands.
      fake.files.set('/work/.env', 'SECRET=new')
      await insertMessage(db, { conversationId: conversation.id, role: 'assistant', content: 'done' })

      const { status, body } = await postRewind(app, user, conversation.id, cp)
      expect(status).toBe(200)
      expect(body.restored).toEqual(['/work/.env'])
      expect(body.deleted).toEqual([])
      expect(fake.files.get('/work/.env')).toBe('SECRET=old')
      expect(fake.files.get('/work/env')).toBe('genuine unrelated file')
    } finally {
      await app.close()
    }
  })

  it('reports uncheckpointed files as not restored and leaves them untouched', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addDevice(app, user, fake.baseUrl)
      const conversation = await createConversation(app, user, device.id)

      // 300 KiB: readable through the device API but over the 256 KiB
      // per-file checkpoint cap, so no pre-image is stored.
      fake.files.set('/work/big.txt', 'B'.repeat(300 * 1024))
      const m1 = await insertMessage(db, { conversationId: conversation.id, role: 'user', content: 'edit big' })
      const cp = await seedRun(user, conversation, device.id, m1.id, [
        ['edit', { path: '/work/big.txt', oldString: 'B', newString: 'C' }],
      ])
      fake.files.set('/work/big.txt', 'changed after the run')

      const { status, body } = await postRewind(app, user, conversation.id, cp)
      expect(status).toBe(200)
      expect(body.restored).toEqual([])
      expect(body.notRestored).toHaveLength(1)
      expect(body.notRestored[0]?.path).toBe('/work/big.txt')
      expect(body.notRestored[0]?.reason).toContain('per-file checkpoint cap')
      expect(fake.files.get('/work/big.txt')).toBe('changed after the run')

      const { body: listed } = await getCheckpoints(app, user, conversation.id)
      expect(listed[0]?.summary.uncheckpointed).toBe(1)
      expect(listed[0]?.files[0]?.captured).toBe(false)
    } finally {
      await app.close()
    }
  })

  it('hides other orgs\u2019 checkpoints behind 404s', async () => {
    const { app } = await buildApp(db)
    try {
      const alice = await registerUser(app, 'a@example.com', 'A')
      const bob = await registerUser(app, 'b@example.com', 'B')
      const device = await addDevice(app, alice, fake.baseUrl)
      const conversation = await createConversation(app, alice, device.id)
      fake.files.set('/work/a.txt', 'v1')
      const m1 = await insertMessage(db, { conversationId: conversation.id, role: 'user', content: 'run' })
      const cp = await seedRun(alice, conversation, device.id, m1.id, [
        ['edit', { path: '/work/a.txt', oldString: 'v1', newString: 'v2' }],
      ])

      // Bob cannot even see Alice's conversation.
      expect((await getCheckpoints(app, bob, conversation.id)).status).toBe(404)
      expect((await postRewind(app, bob, conversation.id, cp)).status).toBe(404)

      // Nor rewind Alice's checkpoint through his own conversation.
      const bobDevice = await addDevice(app, bob, fake.baseUrl)
      const bobConversation = await createConversation(app, bob, bobDevice.id)
      expect((await postRewind(app, bob, bobConversation.id, cp)).status).toBe(404)
      expect(fake.files.get('/work/a.txt')).toBe('v1')
    } finally {
      await app.close()
    }
  })

  it('refuses to rewind while a run is live on the conversation (409)', async () => {
    const { app, runs } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addDevice(app, user, fake.baseUrl)
      const conversation = await createConversation(app, user, device.id)
      fake.files.set('/work/a.txt', 'v1')
      const m1 = await insertMessage(db, { conversationId: conversation.id, role: 'user', content: 'run' })
      const cp = await seedRun(user, conversation, device.id, m1.id, [
        ['edit', { path: '/work/a.txt', oldString: 'v1', newString: 'v2' }],
      ])
      const liveRun: ActiveRun = {
        conversationId: conversation.id,
        orgId: user.orgId,
        userId: user.id,
        userName: 'A',
        deviceId: device.id,
        deviceName: 'dev',
        conversationTitle: conversation.title,
        model: null,
        harness: 'mock',
        scheduledTaskName: null,
        startedAt: new Date().toISOString(),
        pendingApprovals: () => [],
        isFinished: () => false,
        outcome: () => null,
        answerPermission: () => false,
        cancel: () => {},
        hasSettled: () => true,
        hasRecorded: () => false,
      }
      runs.register(liveRun)
      try {
        expect((await postRewind(app, user, conversation.id, cp)).status).toBe(409)
      } finally {
        runs.unregisterIf(conversation.id, liveRun)
      }
      expect((await postRewind(app, user, conversation.id, cp)).status).toBe(200)
    } finally {
      await app.close()
    }
  })

  it('lists the finished checkpoint when asked while the run is still saving it', async () => {
    const { app, runs } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addDevice(app, user, fake.baseUrl)
      const conversation = await createConversation(app, user, device.id)
      const m1 = await insertMessage(db, { conversationId: conversation.id, role: 'user', content: 'run' })
      const cp = await createCheckpointRow(db, {
        orgId: user.orgId,
        conversationId: conversation.id,
        deviceId: device.id,
        userMessageId: m1.id,
        cwd: '/work',
        createdAt: new Date().toISOString(),
      })
      // The state between the run's `done` event and its durable row: the
      // chat asks for checkpoints the moment it sees `done`.
      let recorded = false
      const finishingRun: ActiveRun = {
        conversationId: conversation.id,
        orgId: user.orgId,
        userId: user.id,
        userName: 'A',
        deviceId: device.id,
        deviceName: 'dev',
        conversationTitle: conversation.title,
        model: null,
        harness: 'mock',
        scheduledTaskName: null,
        startedAt: new Date().toISOString(),
        pendingApprovals: () => [],
        isFinished: () => true,
        outcome: () => null,
        answerPermission: () => false,
        cancel: () => {},
        hasSettled: () => true,
        hasRecorded: () => recorded,
      }
      runs.register(finishingRun)
      const listing = getCheckpoints(app, user, conversation.id)
      await new Promise((r) => setTimeout(r, 150))
      await saveCheckpointEntries(db, cp, [])
      recorded = true
      const { body } = await listing
      expect(body[0]?.finishedAt).toBeDefined()
    } finally {
      await app.close()
    }
  })

  it('refuses to rewind an unfinished checkpoint (409) and changes nothing', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addDevice(app, user, fake.baseUrl)
      const conversation = await createConversation(app, user, device.id)
      fake.files.set('/work/a.txt', 'v1')
      const m1 = await insertMessage(db, { conversationId: conversation.id, role: 'user', content: 'run' })
      await insertMessage(db, { conversationId: conversation.id, role: 'assistant', content: 'partial reply' })
      // A checkpoint row whose run never finalized — entries are only
      // persisted at run finish, so there is no finished_at and nothing
      // to restore (the state a hub crash mid-run leaves behind).
      const cp = await createCheckpointRow(db, {
        orgId: user.orgId,
        conversationId: conversation.id,
        deviceId: device.id,
        userMessageId: m1.id,
        cwd: '/work',
        createdAt: new Date().toISOString(),
      })

      const { status, body } = await postRewind(app, user, conversation.id, cp)
      expect(status).toBe(409)
      expect(body.error).toContain('not finished')

      // Nothing moved: the file is untouched, no message was flagged,
      // and the checkpoint was not stamped as the rewind point.
      expect(fake.files.get('/work/a.txt')).toBe('v1')
      const messages = await getMessages(app, user, conversation.id)
      expect(messages.map((m) => m.rewound ?? false)).toEqual([false, false])
      const { body: listed } = await getCheckpoints(app, user, conversation.id)
      expect(listed).toHaveLength(1)
      expect(listed[0]?.finishedAt).toBeUndefined()
      expect(listed[0]?.rewoundAt).toBeUndefined()
    } finally {
      await app.close()
    }
  })

  it('creates and finalizes a checkpoint for a real mock-harness run', async () => {
    const { app, chat } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addDevice(app, user, fake.baseUrl)
      const conversation = await createConversation(app, user, device.id)
      const row = await requireConversationRow(db, user.orgId, conversation.id)

      await chat.startRun({
        actor: { orgId: user.orgId, userId: user.id, userName: 'A' },
        conversation: row,
        text: 'hello checkpoints',
      })
      // The mock harness waits on its permission request; answer it.
      await waitFor(async () => {
        const res = await app.inject({
          method: 'POST',
          url: `/api/conversations/${conversation.id}/permissions/${MOCK_PERMISSION_ID}`,
          headers: { cookie: user.cookie },
          payload: { optionId: 'allow' },
        })
        return res.statusCode === 200 ? true : undefined
      })
      const finished = await waitFor(async () => {
        const { body } = await getCheckpoints(app, user, conversation.id)
        return body.length === 1 && body[0]?.finishedAt ? body[0] : undefined
      })
      // The mock only reads a file: the checkpoint exists with no entries.
      expect(finished.summary).toEqual({ modified: 0, created: 0, deleted: 0, uncheckpointed: 0 })
      expect(finished.files).toEqual([])
      expect(finished.userMessageId).toBeDefined()
    } finally {
      await app.close()
    }
  })
})

/* ------------------------------------------------- local file access */

describe('local checkpoint access', () => {
  let root: string
  let outside: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'morehelm-local-access-'))
    outside = await mkdtemp(join(tmpdir(), 'morehelm-local-outside-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
    await rm(outside, { recursive: true, force: true })
  })

  it('round-trips read/write/remove against the real filesystem', async () => {
    const access = localCheckpointAccess(root)
    expect(access.root).toBe(root)
    await access.write(join(root, 'a.txt'), 'alpha')
    // write creates missing parent directories (a rewind resurrects a
    // file whose directory the run removed).
    await access.write(join(root, 'sub', 'b.txt'), 'beta')
    expect(await access.read(join(root, 'a.txt'))).toEqual({ status: 'ok', content: 'alpha' })
    expect(await readFile(join(root, 'sub', 'b.txt'), 'utf8')).toBe('beta')
    await access.remove(join(root, 'a.txt'))
    expect(await access.read(join(root, 'a.txt'))).toEqual({ status: 'missing' })
    // Removing an already-gone file is success, as for the OT delete.
    await expect(access.remove(join(root, 'a.txt'))).resolves.toBeUndefined()
  })

  it('reports missing, directory, non-UTF-8 and oversized reads honestly', async () => {
    const access = localCheckpointAccess(root)
    expect(await access.read(join(root, 'nope.txt'))).toEqual({ status: 'missing' })
    await mkdir(join(root, 'dir'))
    expect((await access.read(join(root, 'dir'))).status).toBe('unreadable')
    await writeFile(join(root, 'bin.dat'), Buffer.from([0xff, 0xfe, 0x00, 0x01]))
    const binRead = await access.read(join(root, 'bin.dat'))
    expect(binRead.status).toBe('unreadable')
    if (binRead.status === 'unreadable') expect(binRead.reason).toContain('not a UTF-8 text file')
    await writeFile(join(root, 'big.txt'), 'x'.repeat(1024 * 1024 + 1))
    const bigRead = await access.read(join(root, 'big.txt'))
    expect(bigRead.status).toBe('unreadable')
    if (bigRead.status === 'unreadable') expect(bigRead.reason).toContain('device read limit')
  })

  it('jails every operation to the root, including through symlinks', async () => {
    const access = localCheckpointAccess(root)
    await writeFile(join(outside, 'secret.txt'), 'outside')
    // Lexical escapes: a relative climb and an absolute path outside.
    expect((await access.read(join(root, '..', 'escape.txt'))).status).toBe('unreadable')
    expect((await access.read(join(outside, 'secret.txt'))).status).toBe('unreadable')
    await expect(access.write(join(outside, 'evil.txt'), 'x')).rejects.toThrow(
      'outside the conversation working directory',
    )
    await expect(access.remove(join(outside, 'secret.txt'))).rejects.toThrow(
      'outside the conversation working directory',
    )
    expect(await access.list?.(outside)).toBeNull()
    expect(await readFile(join(outside, 'secret.txt'), 'utf8')).toBe('outside')
    // Symlink escapes: links inside the jail pointing outside it.
    await symlink(join(outside, 'secret.txt'), join(root, 'link.txt'))
    expect((await access.read(join(root, 'link.txt'))).status).toBe('unreadable')
    await symlink(outside, join(root, 'linkdir'))
    await expect(access.write(join(root, 'linkdir', 'evil.txt'), 'x')).rejects.toThrow(
      'outside the conversation working directory',
    )
    // A symlink that stays inside the jail is fine.
    await writeFile(join(root, 'real.txt'), 'inside')
    await symlink(join(root, 'real.txt'), join(root, 'alias.txt'))
    expect(await access.read(join(root, 'alias.txt'))).toEqual({ status: 'ok', content: 'inside' })
  })

  it('lists entries with directory flags and sizes', async () => {
    const access = localCheckpointAccess(root)
    await writeFile(join(root, 'a.txt'), 'alpha')
    await mkdir(join(root, 'sub'))
    await writeFile(join(root, 'sub', 'b.txt'), 'beta')
    const entries = await access.list?.(root)
    expect(entries).not.toBeNull()
    const byPath = new Map((entries ?? []).map((e) => [e.path, e]))
    expect(byPath.get(join(root, 'a.txt'))).toMatchObject({ isDirectory: false, size: 5 })
    expect(byPath.get(join(root, 'sub'))).toMatchObject({ isDirectory: true })
    expect(await access.list?.(join(root, 'missing'))).toBeNull()
  })

  it('snapshots a local tree with the same walk semantics as the device path', async () => {
    const access = localCheckpointAccess(root)
    await writeFile(join(root, 'a.txt'), 'alpha')
    await mkdir(join(root, 'sub'))
    await writeFile(join(root, 'sub', 'b.txt'), 'beta')
    await mkdir(join(root, '.git'))
    await writeFile(join(root, '.git', 'config'), 'git-internal')
    const snapshot = await buildCheckpointSnapshot(access, root)
    expect(snapshot?.complete).toBe(true)
    expect(snapshot?.files.get(join(root, 'a.txt'))).toBe('alpha')
    expect(snapshot?.files.get(join(root, 'sub', 'b.txt'))).toBe('beta')
    expect(snapshot?.knownFiles.has(join(root, '.git', 'config'))).toBe(false)
    expect(snapshot?.skippedPrefixes).toEqual([join(root, '.git')])
  })

  it('captures pre-images from disk through the tracker', async () => {
    const access = localCheckpointAccess(root)
    await writeFile(join(root, 'a.txt'), 'before')
    const tracker = new CheckpointTracker(access, root)
    await tracker.observe('edit', { path: 'a.txt', oldString: 'before', newString: 'after' })
    await tracker.observe('write', { path: 'new.txt', content: 'fresh' })
    const entries = tracker.finalEntries()
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({
      path: join(root, 'a.txt'),
      kind: 'modified',
      existedBefore: true,
      preimage: 'before',
      captured: true,
    })
    expect(entries[1]).toMatchObject({
      path: join(root, 'new.txt'),
      kind: 'created',
      existedBefore: false,
      captured: true,
    })
  })

  it('reports git status for a local repository, and a non-repo honestly', async () => {
    const access = localCheckpointAccess(root)
    // The jail refuses a root outside it outright.
    expect(await access.gitStatus(outside)).toBeNull()
    const plain = await access.gitStatus(root)
    expect(plain?.isRepo).toBe(false)

    const git = promisify(execFile)
    await git('git', ['init', root])
    await writeFile(join(root, 'tracked.txt'), 'v1')
    await git('git', ['-C', root, 'add', 'tracked.txt'])
    await git('git', [
      '-C', root,
      '-c', 'user.email=test@example.com',
      '-c', 'user.name=Test',
      'commit', '-m', 'init',
    ])
    await writeFile(join(root, 'tracked.txt'), 'v2')
    await writeFile(join(root, 'untracked.txt'), 'new')

    const status = await access.gitStatus(root)
    expect(status?.isRepo).toBe(true)
    expect(status?.root).toBe(await realpath(root))
    const byPath = new Map((status?.files ?? []).map((f) => [f.path, f.status]))
    expect(byPath.get('tracked.txt')).toBe('modified')
    expect(byPath.get('untracked.txt')).toBe('untracked')
  })
})
