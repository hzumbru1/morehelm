/**
 * Conversation lifecycle tests (docs/cowork-ux.md, "Archiving and
 * deleting conversations"; schema v24).
 *
 * K-e: conversations get BOTH an archive (soft, restorable, everything
 * preserved) and a hard delete (permanent, documented cascade).
 * Permissions follow the shared-workspace convention the research
 * found (ChatGPT/Slack: workspace admins may remove others' content;
 * Claude's creator-only rule is the outlier): archive/restore = any
 * org member; hard delete = the conversation's creator or an org
 * owner/admin; anyone else — and any foreign org — gets a 404, never
 * a 403 that advertises the conversation.
 *
 * The cascade: messages, checkpoints (+ their file entries),
 * conversation attachments, queued prompts, finished-run records and
 * conversation-scoped notifications are deleted; stored rich artifacts
 * SURVIVE unlinked (the schema v22
 * rule — they outlive the chat like files an agent wrote); usage
 * events are kept (org aggregates); scheduled-task history keeps its
 * row with the link nulled; a task BOUND to the conversation is
 * unbound AND disabled so it can never silently switch to creating
 * fresh conversations.
 *
 * Run from `apps/server`:
 *   npx vitest run test/conversation-lifecycle.test.ts
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Conversation, Device } from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import {
  insertMessage,
  registerConversationRoutes,
  requireConversationRow,
} from '../src/routes/conversations.js'
import { registerChatRoutes, type ChatRoutesHandle,
} from '../src/routes/chat.js'
import { createRunRegistry, type ActiveRun, type RunRegistry } from '../src/runs.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'

const TEST_INSTANCE_SECRET_KEY = '62'.repeat(32)
const MOCK_ENV = 'OVERSEEKER_ALLOW_MOCK_HARNESS'

let savedInstanceSecretKey: string | undefined
let savedAllowRegistration: string | undefined
let savedMock: string | undefined

beforeEach(() => {
  savedInstanceSecretKey = process.env[INSTANCE_SECRET_KEY_ENV]
  savedAllowRegistration = process.env[ALLOW_REGISTRATION_ENV]
  savedMock = process.env[MOCK_ENV]
  process.env[INSTANCE_SECRET_KEY_ENV] = TEST_INSTANCE_SECRET_KEY
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  process.env[MOCK_ENV] = '1'
  resetRateLimits()
})

afterEach(() => {
  if (savedInstanceSecretKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
  else process.env[INSTANCE_SECRET_KEY_ENV] = savedInstanceSecretKey
  if (savedAllowRegistration === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
  else process.env[ALLOW_REGISTRATION_ENV] = savedAllowRegistration
  if (savedMock === undefined) delete process.env[MOCK_ENV]
  else process.env[MOCK_ENV] = savedMock
})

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

async function buildApp(
  db: Db,
): Promise<{ app: FastifyInstance; runs: RunRegistry; chat: ChatRoutesHandle }> {
  const app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  const runs = createRunRegistry()
  registerConversationRoutes(app, db, { runs })
  const chat = registerChatRoutes(app, db, { runs })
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

async function login(app: FastifyInstance, email: string): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: 'password12345' },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

/** Move an already-registered user into `orgId` with `role` (single membership). */
async function joinOrg(db: Db, user: TestUser, orgId: string, role: string): Promise<void> {
  await db.run('DELETE FROM memberships WHERE user_id = $1', [user.id])
  await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
    orgId,
    user.id,
    role,
  ])
}

async function addLocalDevice(app: FastifyInstance, user: TestUser): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload: { name: 'this mac', kind: 'local' },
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
    payload: { deviceId, harness: 'mock' },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation
}

async function listConversations(
  app: FastifyInstance,
  user: TestUser,
  archived = false,
): Promise<Conversation[]> {
  const res = await app.inject({
    method: 'GET',
    url: archived ? '/api/conversations?archived=true' : '/api/conversations',
    headers: { cookie: user.cookie },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation[]
}

async function auditActions(db: Db, targetId: string): Promise<{ action: string; metadata: string | null }[]> {
  return db.all<{ action: string; metadata: string | null }>(
    'SELECT action, metadata_json AS metadata FROM audit_events WHERE target_id = $1 ORDER BY created_at ASC, ctid ASC',
    [targetId],
  )
}

describe('conversation archive / restore', () => {
  let db: Db
  beforeEach(async () => {
    db = await createTestDb()
  })
  afterEach(async () => {
    await db.close()
  })

  it('archives, hides from the default list, refuses prompts, and restores', async () => {
    const { app } = await buildApp(db)
    try {
      const owner = await registerUser(app, 'owner@example.com', 'Owner')
      const device = await addLocalDevice(app, owner)
      const conversation = await createConversation(app, owner, device.id)
      await insertMessage(db, { conversationId: conversation.id, role: 'user', content: 'hello' })

      const archived = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/archive`,
        headers: { cookie: owner.cookie },
      })
      expect(archived.statusCode).toBe(200)
      const archivedBody = archived.json() as Conversation
      expect(archivedBody.archivedAt).toBeTruthy()

      // Hidden from the default list, present in the archived list, and
      // still directly readable with its messages intact.
      expect(await listConversations(app, owner)).toHaveLength(0)
      const archivedList = await listConversations(app, owner, true)
      expect(archivedList.map((c) => c.id)).toEqual([conversation.id])
      const messages = await app.inject({
        method: 'GET',
        url: `/api/conversations/${conversation.id}/messages`,
        headers: { cookie: owner.cookie },
      })
      expect(messages.statusCode).toBe(200)
      expect(messages.json()).toHaveLength(1)

      // Prompting an archived conversation is an explicit 409.
      const prompt = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/prompt`,
        headers: { cookie: owner.cookie },
        payload: { text: 'are you there?' },
      })
      expect(prompt.statusCode).toBe(409)
      expect((prompt.json() as { error: string }).error).toContain('archived')

      // Archiving again is an idempotent no-op.
      const again = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/archive`,
        headers: { cookie: owner.cookie },
      })
      expect(again.statusCode).toBe(200)

      const restored = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/restore`,
        headers: { cookie: owner.cookie },
      })
      expect(restored.statusCode).toBe(200)
      expect((restored.json() as Conversation).archivedAt).toBeUndefined()
      expect((await listConversations(app, owner)).map((c) => c.id)).toEqual([conversation.id])
      expect(await listConversations(app, owner, true)).toHaveLength(0)

      const actions = (await auditActions(db, conversation.id)).map((row) => row.action)
      expect(actions).toContain('conversation.archive')
      expect(actions).toContain('conversation.restore')
    } finally {
      await app.close()
    }
  })

  it('archives and restores are creator-only: a sharee gets 403, others 404', async () => {
    const { app } = await buildApp(db)
    try {
      const owner = await registerUser(app, 'owner2@example.com', 'Owner')
      const device = await addLocalDevice(app, owner)
      const conversation = await createConversation(app, owner, device.id)

      const memberUser = await registerUser(app, 'member@example.com', 'Member')
      await joinOrg(db, memberUser, owner.orgId, 'member')
      const member = await login(app, 'member@example.com')

      // Unshared, the member cannot even see the conversation: 404.
      const unseen = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/archive`,
        headers: { cookie: member.cookie },
      })
      expect(unseen.statusCode).toBe(404)

      // Shared, the member can read it — but archive is a creator write.
      const share = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/share`,
        headers: { cookie: owner.cookie },
        payload: { userId: memberUser.id },
      })
      expect(share.statusCode).toBe(200)
      const sharedArchive = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/archive`,
        headers: { cookie: member.cookie },
      })
      expect(sharedArchive.statusCode).toBe(403)

      // The creator archives and restores.
      const archived = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/archive`,
        headers: { cookie: owner.cookie },
      })
      expect(archived.statusCode).toBe(200)
      const restored = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/restore`,
        headers: { cookie: owner.cookie },
      })
      expect(restored.statusCode).toBe(200)

      const foreign = await registerUser(app, 'foreign@example.com', 'Foreign')
      const foreignArchive = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/archive`,
        headers: { cookie: foreign.cookie },
      })
      expect(foreignArchive.statusCode).toBe(404)
    } finally {
      await app.close()
    }
  })
})

describe('conversation hard delete', () => {
  let db: Db
  beforeEach(async () => {
    db = await createTestDb()
  })
  afterEach(async () => {
    await db.close()
  })

  it('enforces the permission matrix: creator / admin / owner yes, plain member and foreign org 404', async () => {
    const { app } = await buildApp(db)
    try {
      const owner = await registerUser(app, 'boss@example.com', 'Boss')
      const device = await addLocalDevice(app, owner)

      const memberUser = await registerUser(app, 'mem@example.com', 'Mem')
      await joinOrg(db, memberUser, owner.orgId, 'member')
      const member = await login(app, 'mem@example.com')

      const adminUser = await registerUser(app, 'adm@example.com', 'Adm')
      await joinOrg(db, adminUser, owner.orgId, 'admin')
      const admin = await login(app, 'adm@example.com')

      const foreign = await registerUser(app, 'out@example.com', 'Out')

      async function deleteAs(user: TestUser, id: string): Promise<number> {
        const res = await app.inject({
          method: 'DELETE',
          url: `/api/conversations/${id}`,
          headers: { cookie: user.cookie },
        })
        return res.statusCode
      }
      async function exists(id: string): Promise<boolean> {
        const row = await db.get('SELECT id FROM conversations WHERE id = $1', [id])
        return row !== null && row !== undefined
      }

      // A plain member cannot delete the owner's conversation (404, and
      // the conversation is untouched); neither can a foreign org.
      const ownersConv = await createConversation(app, owner, device.id)
      expect(await deleteAs(member, ownersConv.id)).toBe(404)
      expect(await exists(ownersConv.id)).toBe(true)
      expect(await deleteAs(foreign, ownersConv.id)).toBe(404)
      expect(await exists(ownersConv.id)).toBe(true)

      // An admin can delete another member's conversation.
      expect(await deleteAs(admin, ownersConv.id)).toBe(200)
      expect(await exists(ownersConv.id)).toBe(false)

      // The creator (a plain member) can delete their own — created on
      // the member's OWN device (per-user device isolation).
      const memberDevice = await addLocalDevice(app, member)
      const membersConv = await createConversation(app, member, memberDevice.id)
      expect(await deleteAs(member, membersConv.id)).toBe(200)
      expect(await exists(membersConv.id)).toBe(false)

      // The owner can delete anyone's.
      const membersConv2 = await createConversation(app, member, memberDevice.id)
      expect(await deleteAs(owner, membersConv2.id)).toBe(200)
      expect(await exists(membersConv2.id)).toBe(false)

      // Deleting a missing conversation is a plain 404.
      expect(await deleteAs(owner, 'no-such-conversation')).toBe(404)
    } finally {
      await app.close()
    }
  })

  it('refuses to delete while a run is live, and deletes once it finishes saving', async () => {
    const { app, runs } = await buildApp(db)
    try {
      const owner = await registerUser(app, 'live@example.com', 'Live')
      const device = await addLocalDevice(app, owner)
      const conversation = await createConversation(app, owner, device.id)

      const liveRun: ActiveRun = {
        conversationId: conversation.id,
        orgId: owner.orgId,
        userId: owner.id,
        userName: 'Live',
        deviceId: device.id,
        deviceName: 'this mac',
        conversationTitle: conversation.title,
        model: null,
        harness: 'mock',
        scheduledTaskName: null,
        startedAt: nowIso(),
        pendingApprovals: () => [],
        isFinished: () => false,
        outcome: () => null,
        answerPermission: () => false,
        cancel: () => {},
        hasSettled: () => false,
        hasRecorded: () => false,
      }
      runs.register(liveRun)
      const refused = await app.inject({
        method: 'DELETE',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: owner.cookie },
      })
      expect(refused.statusCode).toBe(409)
      expect((refused.json() as { error: string }).error).toContain('run is active')

      // A finished-but-still-saving run also refuses, with the honest
      // "still saving" wording the rewind refusal uses.
      const savingRun: ActiveRun = { ...liveRun, isFinished: () => true }
      runs.unregisterIf(conversation.id, liveRun)
      runs.register(savingRun)
      const refusedSaving = await app.inject({
        method: 'DELETE',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: owner.cookie },
      })
      expect(refusedSaving.statusCode).toBe(409)
      expect((refusedSaving.json() as { error: string }).error).toContain('still saving')

      runs.unregisterIf(conversation.id, savingRun)
      const deleted = await app.inject({
        method: 'DELETE',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: owner.cookie },
      })
      expect(deleted.statusCode).toBe(200)
    } finally {
      await app.close()
    }
  })

  it('deletes the full cascade and unlinks (never deletes) stored artifacts', async () => {
    const { app } = await buildApp(db)
    try {
      const owner = await registerUser(app, 'cascade@example.com', 'Cascade')
      const device = await addLocalDevice(app, owner)
      const conversation = await createConversation(app, owner, device.id)
      const now = nowIso()

      // Messages: one plain, one assistant message carrying a document
      // fence, which materializes a stored rich artifact.
      await insertMessage(db, { conversationId: conversation.id, role: 'user', content: 'make a doc' })
      const assistant = await insertMessage(db, {
        conversationId: conversation.id,
        role: 'assistant',
        content: '```document\n# Hello\n```',
      })
      const artifact = await db.get<{ id: string; conversation_id: string | null }>(
        'SELECT id, conversation_id FROM rich_artifacts WHERE conversation_id = $1',
        [conversation.id],
      )
      expect(artifact).toBeTruthy()

      // Checkpoint + file entry.
      const checkpointId = newId()
      await db.run(
        `INSERT INTO checkpoints (id, org_id, conversation_id, device_id, user_message_id, cwd, created_at, finished_at)
         VALUES ($1, $2, $3, $4, NULL, NULL, $5, $5)`,
        [checkpointId, owner.orgId, conversation.id, device.id, now],
      )
      await db.run(
        `INSERT INTO checkpoint_files (id, checkpoint_id, position, path, kind, existed_before, preimage_base64, captured, capture, reason, size_bytes)
         VALUES ($1, $2, 0, 'a.txt', 'file', 1, NULL, 1, 'snapshot', NULL, 0)`,
        [newId(), checkpointId],
      )
      // Finished run record, queued prompt, conversation attachment.
      await db.run(
        `INSERT INTO finished_runs (id, org_id, conversation_id, device_id, user_id, model, harness, started_at, finished_at, outcome)
         VALUES ($1, $2, $3, $4, $5, NULL, 'mock', $6, $6, 'succeeded')`,
        [newId(), owner.orgId, conversation.id, device.id, owner.id, now],
      )
      await db.run(
        `INSERT INTO queued_prompts (id, org_id, conversation_id, user_id, device_id, text, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, 'later', $6, $6)`,
        [newId(), owner.orgId, conversation.id, owner.id, device.id, now],
      )
      await db.run(
        `INSERT INTO chat_attachments (id, org_id, conversation_id, project_id, filename, mime_type, size_bytes, data_base64, created_at)
         VALUES ($1, $2, $3, NULL, 'a.txt', 'text/plain', 3, 'aGk=', $4)`,
        [newId(), owner.orgId, conversation.id, now],
      )
      // A scheduled task BOUND to the conversation + its history row.
      const taskId = newId()
      await db.run(
        `INSERT INTO scheduled_tasks (id, org_id, user_id, name, prompt, harness, device_id, conversation_id, cron, timezone, enabled, created_at, updated_at)
         VALUES ($1, $2, $3, 'bound task', 'go', 'mock', $4, $5, '0 9 * * *', 'UTC', 1, $6, $6)`,
        [taskId, owner.orgId, owner.id, device.id, conversation.id, now],
      )
      const taskRunId = newId()
      await db.run(
        `INSERT INTO scheduled_task_runs (id, task_id, org_id, fired_at, kind, status, conversation_id, finished_at)
         VALUES ($1, $2, $3, $4, 'manual', 'succeeded', $5, $4)`,
        [taskRunId, taskId, owner.orgId, now, conversation.id],
      )
      // A usage event (org aggregate input — must be kept).
      await db.run(
        `INSERT INTO usage_events (id, org_id, conversation_id, user_id, device_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [newId(), owner.orgId, conversation.id, owner.id, device.id, now],
      )
      // Notifications scoped to this conversation — an unresolved
      // approval prompt among them — plus a control notification
      // for another conversation, which must survive.
      await db.run(
        `INSERT INTO notifications (id, user_id, org_id, type, title, body, conversation_id, data_json, read_at, resolved_at, created_at)
         VALUES ($1, $2, $3, 'approval_needed', 'Approval needed', 'May I run this?', $4, NULL, NULL, NULL, $5)`,
        [newId(), owner.id, owner.orgId, conversation.id, now],
      )
      const otherConversation = await createConversation(app, owner, device.id)
      await db.run(
        `INSERT INTO notifications (id, user_id, org_id, type, title, body, conversation_id, data_json, read_at, resolved_at, created_at)
         VALUES ($1, $2, $3, 'run_finished', 'Run finished', 'Done', $4, NULL, NULL, NULL, $5)`,
        [newId(), owner.id, owner.orgId, otherConversation.id, now],
      )

      const deleted = await app.inject({
        method: 'DELETE',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: owner.cookie },
      })
      expect(deleted.statusCode).toBe(200)

      const count = async (sql: string, params: unknown[]): Promise<number> => {
        const row = await db.get<{ n: number }>(sql, params)
        return Number(row?.n ?? 0)
      }
      expect(await count('SELECT COUNT(*) AS n FROM conversations WHERE id = $1', [conversation.id])).toBe(0)
      expect(await count('SELECT COUNT(*) AS n FROM messages WHERE conversation_id = $1', [conversation.id])).toBe(0)
      expect(await count('SELECT COUNT(*) AS n FROM checkpoints WHERE conversation_id = $1', [conversation.id])).toBe(0)
      expect(await count('SELECT COUNT(*) AS n FROM checkpoint_files WHERE checkpoint_id = $1', [checkpointId])).toBe(0)
      expect(await count('SELECT COUNT(*) AS n FROM finished_runs WHERE conversation_id = $1', [conversation.id])).toBe(0)
      expect(await count('SELECT COUNT(*) AS n FROM queued_prompts WHERE conversation_id = $1', [conversation.id])).toBe(0)
      expect(await count('SELECT COUNT(*) AS n FROM chat_attachments WHERE conversation_id = $1', [conversation.id])).toBe(0)
      // The conversation's notifications are gone with it (an orphaned
      // approval would otherwise pend forever); the other conversation's
      // notification is untouched.
      expect(await count('SELECT COUNT(*) AS n FROM notifications WHERE conversation_id = $1', [conversation.id])).toBe(0)
      expect(await count('SELECT COUNT(*) AS n FROM notifications WHERE conversation_id = $1', [otherConversation.id])).toBe(1)

      // The artifact survives, unlinked from the conversation and its
      // source message.
      const keptArtifact = await db.get<{
        conversation_id: string | null
        source_message_id: string | null
      }>('SELECT conversation_id, source_message_id FROM rich_artifacts WHERE id = $1', [artifact!.id])
      expect(keptArtifact).toBeTruthy()
      expect(keptArtifact!.conversation_id).toBeNull()
      expect(keptArtifact!.source_message_id).toBeNull()
      expect(assistant.id).toBeTruthy()

      // The bound task is unbound AND disabled; its history row is kept
      // with the link nulled; the usage event is kept.
      const task = await db.get<{ conversation_id: string | null; enabled: number }>(
        'SELECT conversation_id, enabled FROM scheduled_tasks WHERE id = $1',
        [taskId],
      )
      expect(task!.conversation_id).toBeNull()
      expect(task!.enabled).toBe(0)
      const taskRun = await db.get<{ conversation_id: string | null }>(
        'SELECT conversation_id FROM scheduled_task_runs WHERE id = $1',
        [taskRunId],
      )
      expect(taskRun).toBeTruthy()
      expect(taskRun!.conversation_id).toBeNull()
      expect(await count('SELECT COUNT(*) AS n FROM usage_events WHERE conversation_id = $1', [conversation.id])).toBe(1)

      // The delete is audited with the title, so the log still says
      // what was destroyed after the row is gone.
      const actions = await auditActions(db, conversation.id)
      const deleteEvent = actions.find((row) => row.action === 'conversation.delete')
      expect(deleteEvent).toBeTruthy()
      expect(deleteEvent!.metadata).toContain(conversation.title)
    } finally {
      await app.close()
    }
  })
})

describe('delete vs run-start race (C3)', () => {
  /**
   * One-shot gate: the first `db.get` whose SQL contains `marker`
   * waits until `release()` is called, then passes through.
   */
  function gateGet(db: Db, marker: string): { tripped: Promise<void>; release: () => void } {
    const original = db.get.bind(db) as (
      sql: string,
      params?: readonly unknown[],
    ) => Promise<unknown>
    let release!: () => void
    let trip!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const tripped = new Promise<void>((resolve) => {
      trip = resolve
    })
    let armed = true
    ;(db as { get: unknown }).get = async (sql: string, params?: readonly unknown[]) => {
      if (armed && sql.includes(marker)) {
        armed = false
        trip()
        await released
      }
      return original(sql, params)
    }
    return { tripped, release }
  }

  it('refuses a hard delete while a run is in its pre-registration setup', async () => {
    const db = await createTestDb()
    const { app, runs } = await buildApp(db)
    try {
      const owner = await registerUser(app, 'race@example.com', 'Race')
      const device = await addLocalDevice(app, owner)
      const conversation = await createConversation(app, owner, device.id)

      // Park startRun at its device lookup: the user message is
      // already inserted and quota reserved, but the run has NOT
      // registered yet — the window in which the delete used to
      // return 200 and the run then executed on a deleted
      // conversation.
      const gate = gateGet(db, 'SELECT name FROM devices WHERE id = $1 AND org_id = $2')
      const promptPromise = app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/prompt`,
        headers: { cookie: owner.cookie },
        payload: { text: 'hello while deleting' },
      })
      await gate.tripped
      expect(runs.get(conversation.id)).toBeUndefined()

      const refused = await app.inject({
        method: 'DELETE',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: owner.cookie },
      })
      expect(refused.statusCode).toBe(409)
      expect((refused.json() as { error: string }).error).toContain('run is starting')

      gate.release()
      const prompt = await promptPromise
      expect(prompt.statusCode).toBe(202)

      // The conversation survived and the run is executing against it.
      const listed = await listConversations(app, owner)
      expect(listed.map((c) => c.id)).toContain(conversation.id)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('a start whose conversation was deleted before it began fails 404 instead of running on a ghost', async () => {
    const db = await createTestDb()
    const { app, chat } = await buildApp(db)
    try {
      const owner = await registerUser(app, 'ghost@example.com', 'Ghost')
      const device = await addLocalDevice(app, owner)
      const conversation = await createConversation(app, owner, device.id)

      const actor = { userId: owner.id, userName: 'Ghost', orgId: owner.orgId }
      const loaded = await requireConversationRow(db, owner.orgId, conversation.id)
      const deleted = await app.inject({
        method: 'DELETE',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: owner.cookie },
      })
      expect(deleted.statusCode).toBe(200)

      // A caller that loaded the row before the delete (the queue
      // drain shape) must not be able to start a run on it now.
      await expect(
        chat.startRun({ actor, conversation: loaded, text: 'too late' }),
      ).rejects.toThrow(/conversation not found/)
      const messages = await db.all<{ id: string }>(
        'SELECT id FROM messages WHERE conversation_id = $1',
        [conversation.id],
      )
      expect(messages).toHaveLength(0)
    } finally {
      await app.close()
      await db.close()
    }
  })
})
