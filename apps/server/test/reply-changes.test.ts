import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Conversation, ConversationCheckpoint, Device, RewindResult, ReplyChange, UndoResult } from '@morehelm/shared'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { insertMessage, registerConversationRoutes } from '../src/routes/conversations.js'
import { registerChatRoutes } from '../src/routes/chat.js'
import { registerCheckpointRoutes } from '../src/routes/checkpoints.js'
import { createRunRegistry, type RunRegistry } from '../src/runs.js'
import {
  CheckpointTracker,
  buildCheckpointAccess,
  buildCheckpointSnapshot,
  createCheckpointRow,
  countLineChanges,
  saveCheckpointEntries,
} from '../src/checkpoints.js'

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

async function buildApp(db: Db): Promise<{ app: FastifyInstance; runs: RunRegistry }> {
  const app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  registerConversationRoutes(app, db)
  const runs = createRunRegistry()
  registerChatRoutes(app, db, { runs })
  registerCheckpointRoutes(app, db, { runs })
  await app.ready()
  return { app, runs }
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

async function addLocalDevice(app: FastifyInstance, user: TestUser): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload: { name: 'mac', kind: 'local' },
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
    // A local conversation carries no cwd: its runs keep the hub's cwd.
    payload: { deviceId, harness: 'mock' },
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

async function postRewind(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
  checkpointId: string,
): Promise<{ status: number; body: RewindResult }> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/checkpoints/${checkpointId}/rewind`,
    headers: { cookie: user.cookie },
  })
  return { status: res.statusCode, body: res.json() as RewindResult }
}

describe('countLineChanges', () => {
  it('counts the lines a diff would add and remove', () => {
    expect(countLineChanges('a\nb\nc\n', 'a\nB\nc\nd\n')).toEqual({ added: 2, removed: 1 })
    expect(countLineChanges('', 'x\ny\n')).toEqual({ added: 2, removed: 0 })
    expect(countLineChanges('x\ny', '')).toEqual({ added: 0, removed: 2 })
    expect(countLineChanges('same\n', 'same\n')).toEqual({ added: 0, removed: 0 })
    const big = Array.from({ length: 5000 }, (_, i) => `line ${i}\n`)
    const edited = [...big]
    edited[10] = 'changed\n'
    edited.splice(4000, 0, 'new\n')
    expect(countLineChanges(big.join(''), edited.join(''))).toEqual({ added: 2, removed: 1 })
  })

  it('gives up instead of guessing when the change is too large to count', () => {
    const make = (tag: string) => Array.from({ length: 4000 }, (_, i) => `${tag} ${i}\n`).join('')
    expect(countLineChanges(make('old'), make('new'))).toBeNull()
  })
})

describe('reply changes and undo', () => {
  let db: Db
  let app: FastifyInstance
  let workspace: string
  let user: TestUser
  let conversation: Conversation
  let checkpointId: string
  const file = (name: string) => join(workspace, name)

  beforeEach(async () => {
    db = await createTestDb()
    app = (await buildApp(db)).app
    workspace = await mkdtemp(join(process.cwd(), '.morehelm-reply-changes-'))
    user = await registerUser(app, 'alice@example.com', 'Alice')
    const device = await addLocalDevice(app, user)
    conversation = await createConversation(app, user, device.id)
    await writeFile(file('edit.txt'), 'one\ntwo\n')
    await writeFile(file('later.txt'), 'before\n')
    await writeFile(file('denied.txt'), 'untouched\n')

    const access = await buildCheckpointAccess(db, user.orgId, device.id, user.id, workspace)
    const snapshot = await buildCheckpointSnapshot(access!, workspace)
    const tracker = new CheckpointTracker(access, workspace, undefined, Promise.resolve(snapshot))
    await tracker.observe('write', { path: 'edit.txt' })
    await tracker.observe('write', { path: 'later.txt' })
    await tracker.observe('write', { path: 'denied.txt' })
    await tracker.observe('write', { path: 'new.txt' })
    await writeFile(file('edit.txt'), 'one\n2\nthree\n')
    await writeFile(file('later.txt'), 'by the reply\n')
    await writeFile(file('new.txt'), 'hello\n')

    const prompt = await insertMessage(db, { conversationId: conversation.id, role: 'user', content: 'go' })
    checkpointId = await createCheckpointRow(db, {
      orgId: user.orgId,
      conversationId: conversation.id,
      deviceId: device.id,
      userMessageId: prompt.id,
      cwd: workspace,
      createdAt: new Date().toISOString(),
    })
    await saveCheckpointEntries(db, checkpointId, await tracker.finalEntriesWithResults())
    await insertMessage(db, { conversationId: conversation.id, role: 'assistant', content: 'done' })
  })

  afterEach(async () => {
    await app.close()
    await rm(workspace, { recursive: true, force: true })
    await db.close()
  })

  const url = (tail: string) =>
    `/api/conversations/${conversation.id}/checkpoints/${checkpointId}/${tail}`
  const changes = async () =>
    (await app.inject({ method: 'GET', url: url('changes'), headers: { cookie: user.cookie } })).json() as ReplyChange[]
  const undo = async (overwrite: string[] = []) =>
    (await app.inject({ method: 'POST', url: url('undo'), headers: { cookie: user.cookie }, payload: { overwrite } })).json() as UndoResult

  it('lists measured line counts and leaves files the reply did not change out', async () => {
    const [checkpoint] = (await getCheckpoints(app, user, conversation.id)).body
    expect(checkpoint!.files.map((f) => [f.path, f.changed, f.added, f.removed])).toEqual([
      [file('edit.txt'), true, 2, 1],
      [file('later.txt'), true, 1, 1],
      [file('denied.txt'), false, 0, 0],
      [file('new.txt'), true, 1, 0],
    ])
    // The after copies are not extra files, and no content leaves through the list.
    expect(checkpoint!.summary).toEqual({ modified: 3, created: 1, deleted: 0, uncheckpointed: 0 })
    expect(JSON.stringify(checkpoint)).not.toContain('by the reply')
    expect((await changes()).map((c) => [c.path, c.state, c.before, c.after])).toEqual([
      [file('edit.txt'), 'ready', 'one\ntwo\n', 'one\n2\nthree\n'],
      [file('later.txt'), 'ready', 'before\n', 'by the reply\n'],
      [file('new.txt'), 'ready', null, 'hello\n'],
    ])
  })

  it('restores the files, keeps later changes unless told to overwrite, and leaves messages alone', async () => {
    await writeFile(file('later.txt'), 'my own later work\n')
    await writeFile(file('denied.txt'), 'also mine\n')
    expect((await changes()).find((c) => c.path === file('later.txt'))!.state).toBe('changed')

    const first = await undo()
    expect(first.restored).toEqual([file('edit.txt')])
    expect(first.deleted).toEqual([file('new.txt')])
    expect(first.notRestored.map((m) => m.path)).toEqual([file('later.txt')])
    expect(await readFile(file('edit.txt'), 'utf8')).toBe('one\ntwo\n')
    expect(await readFile(file('later.txt'), 'utf8')).toBe('my own later work\n')
    expect(await readFile(file('denied.txt'), 'utf8')).toBe('also mine\n')

    const messages = await app.inject({ method: 'GET', url: `/api/conversations/${conversation.id}/messages`, headers: { cookie: user.cookie } })
    expect(messages.body).not.toContain('"rewound":true')
    const [checkpoint] = (await getCheckpoints(app, user, conversation.id)).body
    expect(checkpoint!.files.filter((f) => f.undone).map((f) => f.path)).toEqual([file('edit.txt'), file('new.txt')])

    const second = await undo([file('later.txt')])
    expect(second.restored).toEqual([file('later.txt')])
    expect(second.notRestored).toEqual([])
    expect(await readFile(file('later.txt'), 'utf8')).toBe('before\n')
  })

  it('marks the files a rewind restored as undone', async () => {
    await postRewind(app, user, conversation.id, checkpointId)
    const [checkpoint] = (await getCheckpoints(app, user, conversation.id)).body
    expect(checkpoint!.files.filter((f) => f.changed).every((f) => f.undone)).toBe(true)
  })

  it('keeps contents and undo to the conversation creator', async () => {
    const res = await app.inject({ method: 'GET', url: url('changes') })
    expect(res.statusCode).toBe(401)
    const outsider = await app.inject({ method: 'POST', url: url('undo'), payload: {} })
    expect(outsider.statusCode).toBe(401)
  })
})
