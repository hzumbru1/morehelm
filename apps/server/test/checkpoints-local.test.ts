/**
 * Local-device checkpoint integration (see docs/checkpoints.md).
 *
 * A `local` device's runs execute in the hub process itself, so its
 * checkpoint file access is the hub's own filesystem, jailed to the
 * hub's working directory (the workspace a local run keeps). This
 * suite proves the end-to-end behaviour through the real routes: the
 * access the chat routes build for a local device captures real
 * pre-images from disk, the checkpoint list reports them captured,
 * and the rewind route restores the files on disk.
 *
 * The run's observations are fed to the tracker directly (the same
 * pattern as the Open Terminal seed runs in checkpoints.test.ts): the
 * mock harness only reads a file, so it cannot drive edit captures.
 * The workspace is a temp directory under the process working
 * directory — inside the local access's jail — standing in for the
 * tree a local run works in.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Conversation, ConversationCheckpoint, Device, RewindResult } from '@overseeker/shared'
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

describe('local device checkpoints', () => {
  let db: Db
  let workspace: string | null

  beforeEach(async () => {
    db = await createTestDb()
    workspace = null
  })

  afterEach(async () => {
    if (workspace) await rm(workspace, { recursive: true, force: true })
    await db.close()
  })

  it('captures real pre-images for a local run and rewind restores them on disk', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addLocalDevice(app, user)
      const conversation = await createConversation(app, user, device.id)

      // The tree the run works in: a temp directory inside the local
      // access's jail root (the process working directory).
      workspace = await mkdtemp(join(process.cwd(), '.overseeker-local-checkpoint-'))
      await writeFile(join(workspace, 'hello.txt'), 'alpha version one')
      await writeFile(join(workspace, 'gone.txt'), 'keep me')

      // The access the chat routes build for this device — the piece
      // that used to be null for local devices.
      const access = await buildCheckpointAccess(db, user.orgId, device.id, user.id)
      expect(access).not.toBeNull()
      expect(access?.root).toBe(process.cwd())

      // Mirror the chat wiring: run-start snapshot first, then the
      // tracker observes the run's tool calls against the workspace.
      const snapshot = access ? await buildCheckpointSnapshot(access, workspace) : null
      const tracker = new CheckpointTracker(access, workspace, undefined, Promise.resolve(snapshot))
      await tracker.observe('edit', {
        path: 'hello.txt',
        oldString: 'alpha version one',
        newString: 'alpha version two',
      })
      await tracker.observe('write', { path: 'created.txt', content: 'made by the run' })
      await tracker.observe('patch', { patchText: '*** Delete File: gone.txt' })

      // The run applies its changes.
      await writeFile(join(workspace, 'hello.txt'), 'alpha version two')
      await writeFile(join(workspace, 'created.txt'), 'made by the run')
      await rm(join(workspace, 'gone.txt'))

      const prompt = await insertMessage(db, {
        conversationId: conversation.id,
        role: 'user',
        content: 'run one',
      })
      const checkpointId = await createCheckpointRow(db, {
        orgId: user.orgId,
        conversationId: conversation.id,
        deviceId: device.id,
        userMessageId: prompt.id,
        cwd: workspace,
        createdAt: new Date().toISOString(),
      })
      await saveCheckpointEntries(db, checkpointId, tracker.finalEntries())
      await insertMessage(db, {
        conversationId: conversation.id,
        role: 'assistant',
        content: 'done',
      })

      const { status, body } = await getCheckpoints(app, user, conversation.id)
      expect(status).toBe(200)
      expect(body).toHaveLength(1)
      expect(body[0]?.summary).toEqual({ modified: 1, created: 1, deleted: 1, uncheckpointed: 0 })
      expect(body[0]?.files.map((f) => [f.path, f.kind, f.captured])).toEqual([
        [join(workspace, 'hello.txt'), 'modified', true],
        [join(workspace, 'created.txt'), 'created', true],
        [join(workspace, 'gone.txt'), 'deleted', true],
      ])
      expect(JSON.stringify(body)).not.toContain('alpha version one')

      const rewind = await postRewind(app, user, conversation.id, checkpointId)
      expect(rewind.status).toBe(200)
      expect(rewind.body.restored.sort()).toEqual(
        [join(workspace, 'gone.txt'), join(workspace, 'hello.txt')].sort(),
      )
      expect(rewind.body.deleted).toEqual([join(workspace, 'created.txt')])
      expect(rewind.body.notRestored).toEqual([])
      expect(rewind.body.messagesRewound).toBe(1)

      expect(await readFile(join(workspace, 'hello.txt'), 'utf8')).toBe('alpha version one')
      expect(await readFile(join(workspace, 'gone.txt'), 'utf8')).toBe('keep me')
      await expect(readFile(join(workspace, 'created.txt'), 'utf8')).rejects.toThrow()
    } finally {
      await app.close()
    }
  })

  it('refuses checkpoint file operations outside the local jail', async () => {
    const { app } = await buildApp(db)
    try {
      const user = await registerUser(app, 'a@example.com', 'A')
      const device = await addLocalDevice(app, user)
      const access = await buildCheckpointAccess(db, user.orgId, device.id, user.id)
      expect(access).not.toBeNull()
      // /etc/hostname exists on the hub host but is far outside the
      // workspace jail: it must not be readable through the access.
      const read = await access?.read('/etc/hostname')
      expect(read?.status).toBe('unreadable')
      await expect(access?.write('/tmp/overseeker-jail-escape.txt', 'x')).rejects.toThrow(
        'outside the conversation working directory',
      )
    } finally {
      await app.close()
    }
  })
})
