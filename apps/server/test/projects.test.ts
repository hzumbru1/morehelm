/**
 * Projects tests (see docs/projects.md).
 *
 * Permanent suite for the slice-7 feature whose original verification was
 * temporary: project CRUD + validation, org tenancy (unknown/foreign = 404,
 * anonymous = 401), project attachments (upload rules shared with
 * conversation attachments, project-scoped tenancy), conversation
 * assign/move/remove via `projectId` on create and PATCH, delete-unassign
 * semantics, prompt injection of BOTH the custom instructions and the
 * project files (block-level, through `buildPromptBlocks` and the mock
 * harness echo — not just audit metadata), the 8-file per-run cap, and
 * audit hygiene (instructions/file contents never reach the audit log).
 *
 * The v10→v11 schema migration lives in projects-migration.test.ts.
 */
import { Buffer } from 'node:buffer'
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ChatAttachment, ChatMessage, Conversation, Device, Project } from '@morehelm/shared'
import type { Db } from '../src/db.js'
import { RECENCY_LINE, TIME_LINE, hideTime } from './helpers/prompt.js'
import { CHAT_TITLE_GUIDANCE, NEXT_PROMPTS_GUIDANCE } from '../src/routes/conversations.js'
import { createTestDb } from './helpers/db.js'
import { makePdf } from './helpers/pdf-fixture.js'
import { buildPromptBlocks } from '../src/acp/acp.js'
import { MOCK_PERMISSION_ID } from '../src/acp/mock.js'
import { PROJECT_ATTACHMENTS_PER_RUN } from '../src/routes/projects.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerConversationRoutes } from '../src/routes/conversations.js'
import { registerAttachmentRoutes } from '../src/routes/attachments.js'
import { registerProjectRoutes } from '../src/routes/projects.js'
import { RICH_ARTIFACT_PROMPT_GUIDANCE, registerChatRoutes } from '../src/routes/chat.js'
import { MEMORY_AUTO_EXTRACT_GUIDANCE } from '../src/memories.js'
import { resetRateLimits } from '../src/rate-limit.js'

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

async function buildApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  registerConversationRoutes(app, db)
  registerAttachmentRoutes(app, db)
  registerProjectRoutes(app, db)
  registerChatRoutes(app, db)
  await app.ready()
  return app
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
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

async function addDevice(app: FastifyInstance, user: TestUser, name = 'laptop'): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload: { name, kind: 'local' },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Device
}

async function createProject(
  app: FastifyInstance,
  user: TestUser,
  payload: Record<string, unknown> = {},
): Promise<Project> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { cookie: user.cookie },
    payload: { name: 'Project', ...payload },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Project
}

async function createConversation(
  app: FastifyInstance,
  user: TestUser,
  deviceId: string,
  payload: Record<string, unknown> = {},
): Promise<Conversation> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations',
    headers: { cookie: user.cookie },
    payload: { deviceId, harness: 'mock', ...payload },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation
}

function textUpload(filename: string, text: string): Record<string, unknown> {
  return {
    filename,
    mimeType: 'text/plain',
    dataBase64: Buffer.from(text, 'utf8').toString('base64'),
  }
}

async function uploadProjectAttachment(
  app: FastifyInstance,
  user: TestUser,
  projectId: string,
  payload: Record<string, unknown>,
): Promise<ChatAttachment> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/attachments`,
    headers: { cookie: user.cookie },
    payload,
  })
  expect(res.statusCode).toBe(200)
  return (res.json() as { attachment: ChatAttachment }).attachment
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

/** Drive one mock-harness run to completion and return the persisted messages. */
async function runMockPrompt(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
  text: string,
): Promise<ChatMessage[]> {
  const before = await getMessages(app, user, conversationId)
  const res = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/prompt`,
    headers: { cookie: user.cookie },
    payload: { text },
  })
  expect(res.statusCode).toBe(202)
  const permission = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/permissions/${MOCK_PERMISSION_ID}`,
    headers: { cookie: user.cookie },
    payload: { optionId: 'allow' },
  })
  expect(permission.statusCode).toBe(200)
  const deadline = Date.now() + 5000
  for (;;) {
    const messages = await getMessages(app, user, conversationId)
    if (messages.length >= before.length + 2) return messages
    if (Date.now() > deadline) throw new Error('mock run never persisted its assistant message')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

interface AuditRow {
  action: string
  target_id: string | null
  metadata_json: string | null
}

async function auditRows(db: Db, orgId: string): Promise<AuditRow[]> {
  return db.query<AuditRow>(
    'SELECT action, target_id, metadata_json FROM audit_events WHERE org_id = $1 ORDER BY created_at ASC, ctid ASC',
    [orgId],
  )
}

/* ------------------------------------------------------------------ */
/* CRUD + validation                                                   */
/* ------------------------------------------------------------------ */

describe('project CRUD', () => {
  let db: Db
  let app: FastifyInstance
  let user: TestUser

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db)
    user = await registerUser(app, 'alice@example.com', 'Alice')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('creates, reads, lists and patches a project', async () => {
    const created = await createProject(app, user, {
      name: '  Research  ',
      description: 'Deep dives',
      instructions: 'Be thorough.',
    })
    expect(created.name).toBe('Research')
    expect(created.description).toBe('Deep dives')
    expect(created.instructions).toBe('Be thorough.')
    expect(created.orgId).toBe(user.orgId)
    expect(created.conversationCount).toBe(0)
    expect(created.attachmentCount).toBe(0)

    const got = await app.inject({
      method: 'GET',
      url: `/api/projects/${created.id}`,
      headers: { cookie: user.cookie },
    })
    expect(got.statusCode).toBe(200)
    expect((got.json() as Project).id).toBe(created.id)

    const list = await app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie: user.cookie },
    })
    expect(list.statusCode).toBe(200)
    expect((list.json() as Project[]).map((p) => p.id)).toEqual([created.id])

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${created.id}`,
      headers: { cookie: user.cookie },
      payload: { name: 'Renamed' },
    })
    expect(patched.statusCode).toBe(200)
    const patchedBody = patched.json() as Project
    expect(patchedBody.name).toBe('Renamed')
    expect(patchedBody.description).toBe('Deep dives')
    expect(patchedBody.instructions).toBe('Be thorough.')
  })

  it('clears description/instructions with null or empty string, and rejects an empty PATCH', async () => {
    const created = await createProject(app, user, { description: 'd', instructions: 'i' })

    const cleared = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${created.id}`,
      headers: { cookie: user.cookie },
      payload: { description: null, instructions: '' },
    })
    expect(cleared.statusCode).toBe(200)
    const body = cleared.json() as Project
    expect(body.description).toBeUndefined()
    expect(body.instructions).toBeUndefined()

    const empty = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${created.id}`,
      headers: { cookie: user.cookie },
      payload: {},
    })
    expect(empty.statusCode).toBe(400)
  })

  it('validates name/description/instructions on create and patch', async () => {
    for (const payload of [
      {},
      { name: '' },
      { name: '   ' },
      { name: 42 },
      { name: 'x'.repeat(201) },
      { name: 'ok', description: 'd'.repeat(2001) },
      { name: 'ok', instructions: 'i'.repeat(20_001) },
      { name: 'ok', description: 7 },
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/projects',
        headers: { cookie: user.cookie },
        payload,
      })
      expect(res.statusCode, JSON.stringify(payload).slice(0, 60)).toBe(400)
    }

    const created = await createProject(app, user)
    const badPatch = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${created.id}`,
      headers: { cookie: user.cookie },
      payload: { name: '' },
    })
    expect(badPatch.statusCode).toBe(400)
  })

  it('requires a session for every project route', async () => {
    const created = await createProject(app, user)
    for (const [method, url] of [
      ['GET', '/api/projects'],
      ['POST', '/api/projects'],
      ['GET', `/api/projects/${created.id}`],
      ['PATCH', `/api/projects/${created.id}`],
      ['DELETE', `/api/projects/${created.id}`],
      ['GET', `/api/projects/${created.id}/conversations`],
      ['GET', `/api/projects/${created.id}/attachments`],
    ] as const) {
      const res = await app.inject({ method, url, payload: method === 'GET' ? undefined : {} })
      expect(res.statusCode, `${method} ${url}`).toBe(401)
    }
  })

  it('audits create/update/delete with names and counts only — never instructions', async () => {
    const created = await createProject(app, user, { instructions: 'SECRET-INSTRUCTIONS-XYZ' })
    await app.inject({
      method: 'PATCH',
      url: `/api/projects/${created.id}`,
      headers: { cookie: user.cookie },
      payload: { instructions: 'SECRET-INSTRUCTIONS-XYZ-v2' },
    })
    await app.inject({
      method: 'DELETE',
      url: `/api/projects/${created.id}`,
      headers: { cookie: user.cookie },
    })
    const rows = await auditRows(db, user.orgId)
    const projectRows = rows.filter((row) => row.action.startsWith('project.'))
    expect(projectRows.map((row) => row.action)).toEqual([
      'project.create',
      'project.update',
      'project.delete',
    ])
    for (const row of rows) {
      expect(row.metadata_json ?? '').not.toContain('SECRET-INSTRUCTIONS-XYZ')
    }
    const update = projectRows[1]
    expect(JSON.parse(update?.metadata_json ?? '{}')).toMatchObject({ instructionsChanged: true })
  })
})

/* ------------------------------------------------------------------ */
/* Tenancy                                                             */
/* ------------------------------------------------------------------ */

describe('project tenancy', () => {
  let db: Db
  let app: FastifyInstance
  let alice: TestUser
  let bob: TestUser
  let aliceProject: Project

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
    bob = await registerUser(app, 'bob@example.com', 'Bob')
    aliceProject = await createProject(app, alice, { name: 'Alice project' })
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('answers 404 for an unknown project id', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/projects/00000000-0000-0000-0000-000000000000',
      headers: { cookie: alice.cookie },
    })
    expect(res.statusCode).toBe(404)
  })

  it('hides a foreign project on every route (404, indistinguishable from missing)', async () => {
    const attachment = await uploadProjectAttachment(
      app,
      alice,
      aliceProject.id,
      textUpload('notes.txt', 'alice notes'),
    )
    for (const attempt of [
      { method: 'GET', url: `/api/projects/${aliceProject.id}` },
      { method: 'PATCH', url: `/api/projects/${aliceProject.id}`, payload: { name: 'hijack' } },
      { method: 'DELETE', url: `/api/projects/${aliceProject.id}` },
      { method: 'GET', url: `/api/projects/${aliceProject.id}/conversations` },
      { method: 'GET', url: `/api/projects/${aliceProject.id}/attachments` },
      {
        method: 'POST',
        url: `/api/projects/${aliceProject.id}/attachments`,
        payload: textUpload('evil.txt', 'evil'),
      },
      {
        method: 'GET',
        url: `/api/projects/${aliceProject.id}/attachments/${attachment.id}`,
      },
      {
        method: 'DELETE',
        url: `/api/projects/${aliceProject.id}/attachments/${attachment.id}`,
      },
    ] as const) {
      const res = await app.inject({
        method: attempt.method,
        url: attempt.url,
        headers: { cookie: bob.cookie },
        payload: 'payload' in attempt ? attempt.payload : undefined,
      })
      expect(res.statusCode, `${attempt.method} ${attempt.url}`).toBe(404)
    }

    // Bob's list is empty and Alice's project is untouched.
    const bobList = await app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie: bob.cookie },
    })
    expect(bobList.json() as Project[]).toEqual([])
    const aliceView = await app.inject({
      method: 'GET',
      url: `/api/projects/${aliceProject.id}`,
      headers: { cookie: alice.cookie },
    })
    expect((aliceView.json() as Project).name).toBe('Alice project')
    expect((aliceView.json() as Project).attachmentCount).toBe(1)
  })
})

/* ------------------------------------------------------------------ */
/* Conversation assignment                                             */
/* ------------------------------------------------------------------ */

describe('conversation project assignment', () => {
  let db: Db
  let app: FastifyInstance
  let alice: TestUser
  let bob: TestUser
  let device: Device
  let projectA: Project
  let projectB: Project

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
    bob = await registerUser(app, 'bob@example.com', 'Bob')
    device = await addDevice(app, alice)
    projectA = await createProject(app, alice, { name: 'A' })
    projectB = await createProject(app, alice, { name: 'B' })
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('assigns a project at conversation creation and reports counts', async () => {
    const conversation = await createConversation(app, alice, device.id, {
      projectId: projectA.id,
    })
    expect(conversation.projectId).toBe(projectA.id)

    const project = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectA.id}`,
      headers: { cookie: alice.cookie },
    })
    expect((project.json() as Project).conversationCount).toBe(1)

    const members = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectA.id}/conversations`,
      headers: { cookie: alice.cookie },
    })
    expect(members.statusCode).toBe(200)
    expect((members.json() as Conversation[]).map((c) => c.id)).toEqual([conversation.id])
  })

  it('counts only conversations visible to the viewer and restricts project mutations to edit access', async () => {
    // Move Bob into Alice's org as a regular member.
    await db.run('DELETE FROM memberships WHERE user_id = $1', [bob.id])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      alice.orgId,
      bob.id,
      'member',
    ])
    const share = async (level: string) => {
      const res = await app.inject({
        method: 'PUT',
        url: `/api/projects/${projectA.id}/sharing`,
        headers: { cookie: alice.cookie },
        payload: { workspace: null, people: [{ userId: bob.id, level }], groups: [] },
      })
      expect(res.statusCode).toBe(200)
    }
    await share('use')

    const privateConv = await createConversation(app, alice, device.id, {
      projectId: projectA.id,
    })
    const existingAttachment = await uploadProjectAttachment(
      app,
      alice,
      projectA.id,
      textUpload('spec.txt', 'spec body'),
    )

    // Alice sees her own conversation in the count.
    const aliceGet = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectA.id}`,
      headers: { cookie: alice.cookie },
    })
    expect((aliceGet.json() as Project).conversationCount).toBe(1)

    // Bob ("Can use") can read projects, details, conversations, and attachments,
    // with counts strictly limited to conversations visible to Bob.
    const bobList = await app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie: bob.cookie },
    })
    expect(bobList.statusCode).toBe(200)
    const bobListedA = (bobList.json() as Project[]).find((p) => p.id === projectA.id)
    expect(bobListedA?.conversationCount).toBe(0)

    const bobGet = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectA.id}`,
      headers: { cookie: bob.cookie },
    })
    expect(bobGet.statusCode).toBe(200)
    expect((bobGet.json() as Project).conversationCount).toBe(0)

    const bobConvs = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectA.id}/conversations`,
      headers: { cookie: bob.cookie },
    })
    expect(bobConvs.statusCode).toBe(200)
    expect(bobConvs.json() as Conversation[]).toEqual([])

    const bobAttList = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectA.id}/attachments`,
      headers: { cookie: bob.cookie },
    })
    expect(bobAttList.statusCode).toBe(200)

    // "Can use" is refused (403) on all project & attachment mutations.
    for (const attempt of [
      { method: 'PATCH', url: `/api/projects/${projectA.id}`, payload: { name: projectA.name } },
      { method: 'DELETE', url: `/api/projects/${projectA.id}` },
      {
        method: 'POST',
        url: `/api/projects/${projectA.id}/attachments`,
        payload: textUpload('member.txt', 'nope'),
      },
      {
        method: 'DELETE',
        url: `/api/projects/${projectA.id}/attachments/${existingAttachment.id}`,
      },
    ] as const) {
      const res = await app.inject({
        method: attempt.method,
        url: attempt.url,
        headers: { cookie: bob.cookie },
        payload: 'payload' in attempt ? attempt.payload : undefined,
      })
      expect(res.statusCode, `member ${attempt.method} ${attempt.url}`).toBe(403)
    }

    // Raise Bob to "Can edit": mutations now succeed (200), while no-op PATCH still counts
    // only conversations visible to Bob (0 before share, 1 after share).
    await share('edit')

    const ownCreate = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: bob.cookie },
      payload: { name: 'My project' },
    })
    expect(ownCreate.statusCode).toBe(200)
    const ownId = (ownCreate.json() as Project).id
    const ownDelete = await app.inject({
      method: 'DELETE',
      url: `/api/projects/${ownId}`,
      headers: { cookie: bob.cookie },
    })
    expect(ownDelete.statusCode).toBe(200)

    const editorNoopPatch = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectA.id}`,
      headers: { cookie: bob.cookie },
      payload: { name: projectA.name },
    })
    expect(editorNoopPatch.statusCode).toBe(200)
    expect((editorNoopPatch.json() as Project).conversationCount).toBe(0)

    const editorUpload = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectA.id}/attachments`,
      headers: { cookie: bob.cookie },
      payload: textUpload('admin.txt', 'admin note'),
    })
    expect(editorUpload.statusCode).toBe(200)
    const editorAttId = (editorUpload.json() as { attachment: ChatAttachment }).attachment.id
    const editorDelAtt = await app.inject({
      method: 'DELETE',
      url: `/api/projects/${projectA.id}/attachments/${editorAttId}`,
      headers: { cookie: bob.cookie },
    })
    expect(editorDelAtt.statusCode).toBe(200)

    // Once Alice shares the conversation with Bob, Bob's count includes it.
    await db.run(
      'INSERT INTO conversation_shares (conversation_id, org_id, shared_with_user_id, created_by, created_at) VALUES ($1, $2, $3, $4, $5)',
      [privateConv.id, alice.orgId, bob.id, alice.id, new Date().toISOString()],
    )
    const bobAfterShare = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectA.id}`,
      headers: { cookie: bob.cookie },
      payload: { name: projectA.name },
    })
    expect(bobAfterShare.statusCode).toBe(200)
    expect((bobAfterShare.json() as Project).conversationCount).toBe(1)
  })

  it('creates an ungrouped conversation when projectId is absent or empty', async () => {
    const plain = await createConversation(app, alice, device.id)
    expect(plain.projectId).toBeUndefined()
    const empty = await createConversation(app, alice, device.id, { projectId: '' })
    expect(empty.projectId).toBeUndefined()
  })

  it('rejects an unknown or foreign projectId at creation with 404', async () => {
    const bobsProject = await createProject(app, bob, { name: 'Bob project' })
    for (const projectId of ['00000000-0000-0000-0000-000000000000', bobsProject.id]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: alice.cookie },
        payload: { deviceId: device.id, harness: 'mock', projectId },
      })
      expect(res.statusCode).toBe(404)
    }
  })

  it('moves and removes a conversation with PATCH projectId', async () => {
    const conversation = await createConversation(app, alice, device.id, {
      projectId: projectA.id,
    })

    const moved = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${conversation.id}`,
      headers: { cookie: alice.cookie },
      payload: { projectId: projectB.id },
    })
    expect(moved.statusCode).toBe(200)
    expect((moved.json() as Conversation).projectId).toBe(projectB.id)

    const removed = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${conversation.id}`,
      headers: { cookie: alice.cookie },
      payload: { projectId: null },
    })
    expect(removed.statusCode).toBe(200)
    expect((removed.json() as Conversation).projectId).toBeUndefined()

    const aMembers = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectA.id}/conversations`,
      headers: { cookie: alice.cookie },
    })
    expect(aMembers.json() as Conversation[]).toEqual([])
  })

  it('rejects a PATCH to an unknown or foreign project with 404 and keeps the old assignment', async () => {
    const bobsProject = await createProject(app, bob, { name: 'Bob project' })
    const conversation = await createConversation(app, alice, device.id, {
      projectId: projectA.id,
    })
    for (const projectId of ['00000000-0000-0000-0000-000000000000', bobsProject.id]) {
      const res = await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: alice.cookie },
        payload: { projectId },
      })
      expect(res.statusCode).toBe(404)
    }
    const after = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversation.id}`,
      headers: { cookie: alice.cookie },
    })
    expect((after.json() as Conversation).projectId).toBe(projectA.id)
  })
})

/* ------------------------------------------------------------------ */
/* Project attachments                                                 */
/* ------------------------------------------------------------------ */

describe('project attachments', () => {
  let db: Db
  let app: FastifyInstance
  let alice: TestUser
  let project: Project
  let otherProject: Project

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
    project = await createProject(app, alice, { name: 'Files project' })
    otherProject = await createProject(app, alice, { name: 'Other project' })
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('uploads, lists, downloads and deletes a project attachment', async () => {
    const attachment = await uploadProjectAttachment(
      app,
      alice,
      project.id,
      textUpload('guide.md', '# Guide\nhello'),
    )
    expect(attachment.filename).toBe('guide.md')
    expect(attachment.sizeBytes).toBe(Buffer.byteLength('# Guide\nhello'))

    const list = await app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}/attachments`,
      headers: { cookie: alice.cookie },
    })
    expect(list.statusCode).toBe(200)
    const listed = (list.json() as { attachments: ChatAttachment[] }).attachments
    expect(listed.map((a) => a.id)).toEqual([attachment.id])
    // List responses never carry the bytes.
    expect(list.body).not.toContain(Buffer.from('# Guide\nhello').toString('base64'))

    const download = await app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}/attachments/${attachment.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(download.statusCode).toBe(200)
    const downloaded = (download.json() as { attachment: ChatAttachment & { dataBase64: string } })
      .attachment
    expect(Buffer.from(downloaded.dataBase64, 'base64').toString('utf8')).toBe('# Guide\nhello')

    const view = await app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}`,
      headers: { cookie: alice.cookie },
    })
    expect((view.json() as Project).attachmentCount).toBe(1)

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/projects/${project.id}/attachments/${attachment.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(deleted.statusCode).toBe(200)
    const after = await app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}/attachments/${attachment.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(after.statusCode).toBe(404)
  })

  it('scopes an attachment to its own project: the sibling project answers 404', async () => {
    const attachment = await uploadProjectAttachment(
      app,
      alice,
      project.id,
      textUpload('a.txt', 'a'),
    )
    for (const method of ['GET', 'DELETE'] as const) {
      const res = await app.inject({
        method,
        url: `/api/projects/${otherProject.id}/attachments/${attachment.id}`,
        headers: { cookie: alice.cookie },
      })
      expect(res.statusCode).toBe(404)
    }
  })

  it('takes any file, storing a type decided from its content', async () => {
    const wrongMagic = await app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/attachments`,
      headers: { cookie: alice.cookie },
      payload: {
        filename: 'fake.png',
        mimeType: 'image/png',
        dataBase64: Buffer.from('not a png').toString('base64'),
      },
    })
    expect(wrongMagic.statusCode).toBe(200)
    expect(wrongMagic.json().attachment.mimeType).toBe('text/plain')

    const program = await app.inject({
      method: 'POST',
      url: `/api/projects/${project.id}/attachments`,
      headers: { cookie: alice.cookie },
      payload: {
        filename: 'run.exe',
        mimeType: 'application/x-msdownload',
        dataBase64: Buffer.from('MZ\0\0').toString('base64'),
      },
    })
    expect(program.statusCode).toBe(200)
    expect(program.json().attachment.mimeType).toBe('application/octet-stream')

    const png = await uploadProjectAttachment(app, alice, project.id, {
      filename: 'dot.png',
      mimeType: 'image/png',
      dataBase64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]).toString(
        'base64',
      ),
    })
    expect(png.mimeType).toBe('image/png')
  })
})

/* ------------------------------------------------------------------ */
/* Delete semantics                                                    */
/* ------------------------------------------------------------------ */

describe('project deletion', () => {
  let db: Db
  let app: FastifyInstance
  let alice: TestUser
  let device: Device

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
    device = await addDevice(app, alice)
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('unassigns conversations (kept, ungrouped) and deletes only the project attachments', async () => {
    const project = await createProject(app, alice, { name: 'Doomed' })
    const grouped = await createConversation(app, alice, device.id, { projectId: project.id })
    const grouped2 = await createConversation(app, alice, device.id, { projectId: project.id })
    const ungrouped = await createConversation(app, alice, device.id)

    await uploadProjectAttachment(app, alice, project.id, textUpload('shared.txt', 'shared'))
    // A conversation attachment on a grouped conversation must survive.
    const convUpload = await app.inject({
      method: 'POST',
      url: `/api/conversations/${grouped.id}/attachments`,
      headers: { cookie: alice.cookie },
      payload: textUpload('mine.txt', 'mine'),
    })
    expect(convUpload.statusCode).toBe(200)

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/api/projects/${project.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(deleted.statusCode).toBe(200)
    expect(deleted.json()).toEqual({ ok: true })

    const gone = await app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(gone.statusCode).toBe(404)

    for (const conversation of [grouped, grouped2, ungrouped]) {
      const res = await app.inject({
        method: 'GET',
        url: `/api/conversations/${conversation.id}`,
        headers: { cookie: alice.cookie },
      })
      expect(res.statusCode).toBe(200)
      expect((res.json() as Conversation).projectId).toBeUndefined()
    }

    const remaining = await db.query<{ n: number }>(
      'SELECT COUNT(*)::int AS n FROM chat_attachments WHERE org_id = $1',
      [alice.orgId],
    )
    expect(remaining[0]?.n).toBe(1)
    const survivor = await db.query<{ filename: string }>(
      'SELECT filename FROM chat_attachments WHERE org_id = $1',
      [alice.orgId],
    )
    expect(survivor[0]?.filename).toBe('mine.txt')

    const deleteRow = (await auditRows(db, alice.orgId)).find(
      (row) => row.action === 'project.delete',
    )
    expect(JSON.parse(deleteRow?.metadata_json ?? '{}')).toMatchObject({
      name: 'Doomed',
      conversationCount: 2,
      attachmentCount: 1,
    })
  })

  it('answers 404 when deleting an unknown project', async () => {
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/projects/00000000-0000-0000-0000-000000000000',
      headers: { cookie: alice.cookie },
    })
    expect(res.statusCode).toBe(404)
  })
})

/* ------------------------------------------------------------------ */
/* Prompt injection                                                    */
/* ------------------------------------------------------------------ */

describe('project context in prompts', () => {
  let db: Db
  let app: FastifyInstance
  let alice: TestUser
  let device: Device

  beforeEach(async () => {
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db)
    alice = await registerUser(app, 'alice@example.com', 'Alice')
    device = await addDevice(app, alice)
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('prepends the project instructions block to the agent prompt; the stored user message stays raw', async () => {
    const project = await createProject(app, alice, {
      name: 'Pirate',
      instructions: 'Always answer in pirate speak.',
    })
    const conversation = await createConversation(app, alice, device.id, {
      projectId: project.id,
    })

    const messages = await runMockPrompt(app, alice, conversation.id, 'hello there')
    expect(messages).toHaveLength(2)
    expect(messages[0]).toMatchObject({ role: 'user', content: 'hello there' })
    // The mock harness echoes exactly the text the hub handed the run, so
    // this is a block-level assertion on the prompt the agent received:
    // platform artifact guidance first, then the project block, then the
    // user's text.
    expect(hideTime(messages[1]?.content)).toBe(
      'You said: "' +
        RICH_ARTIFACT_PROMPT_GUIDANCE +
        '\n\n' +
        MEMORY_AUTO_EXTRACT_GUIDANCE +
        '\n\n' +
        CHAT_TITLE_GUIDANCE +
        '\n\n' +
        NEXT_PROMPTS_GUIDANCE +
        `\n\n${RECENCY_LINE}` +
        `\n\n${TIME_LINE}` +
        '\n\n[Project instructions for "Pirate" — follow these for every reply in this project:]\n' +
        'Always answer in pirate speak.\n[End of project instructions]\n\nhello there". (mock harness)',
    )

    const promptRow = (await auditRows(db, alice.orgId)).find((row) => row.action === 'chat.prompt')
    expect(JSON.parse(promptRow?.metadata_json ?? '{}')).toMatchObject({ projectId: project.id })
  })

  it('sends no instructions block for a project without instructions, or no project', async () => {
    const bare = await createProject(app, alice, { name: 'Bare' })
    const inBare = await createConversation(app, alice, device.id, { projectId: bare.id })
    const bareMessages = await runMockPrompt(app, alice, inBare.id, 'plain prompt')
    expect(hideTime(bareMessages[1]?.content)).toBe(
      'You said: \"' + RICH_ARTIFACT_PROMPT_GUIDANCE + '\n\n' + MEMORY_AUTO_EXTRACT_GUIDANCE + '\n\n' + CHAT_TITLE_GUIDANCE + '\n\n' + NEXT_PROMPTS_GUIDANCE + `\n\n${RECENCY_LINE}\n\n${TIME_LINE}` + '\n\nplain prompt". (mock harness)',
    )

    const solo = await createConversation(app, alice, device.id)
    const soloMessages = await runMockPrompt(app, alice, solo.id, 'solo prompt')
    expect(hideTime(soloMessages[1]?.content)).toBe(
      'You said: \"' + RICH_ARTIFACT_PROMPT_GUIDANCE + '\n\n' + MEMORY_AUTO_EXTRACT_GUIDANCE + '\n\n' + CHAT_TITLE_GUIDANCE + '\n\n' + NEXT_PROMPTS_GUIDANCE + `\n\n${RECENCY_LINE}\n\n${TIME_LINE}` + '\n\nsolo prompt". (mock harness)',
    )
  })

  it('converts a project text file into a resource block carrying its exact contents', () => {
    const blocks = buildPromptBlocks(
      'the user text',
      [
        {
          filename: 'guide.txt',
          mimeType: 'text/plain',
          dataBase64: Buffer.from('PROJECT FILE BODY', 'utf8').toString('base64'),
        },
      ],
      { image: true, audio: false, embeddedContext: true },
    )
    expect(Array.isArray(blocks)).toBe(true)
    if (!Array.isArray(blocks)) throw new Error('expected content blocks')
    expect(blocks[0]).toEqual({ type: 'text', text: 'the user text' })
    expect(blocks[1]).toEqual({
      type: 'resource',
      resource: {
        uri: 'morehelm://attachments/guide.txt',
        mimeType: 'text/plain',
        text: 'PROJECT FILE BODY',
      },
    })
  })

  it('inlines a project text file when the agent has no embedded-resource support', () => {
    const blocks = buildPromptBlocks(
      'the user text',
      [
        {
          filename: 'guide.txt',
          mimeType: 'text/plain',
          dataBase64: Buffer.from('PROJECT FILE BODY', 'utf8').toString('base64'),
        },
      ],
      { image: false, audio: false, embeddedContext: false },
    )
    // No resource block is produced: the file body is folded into the text
    // block as a bracketed reference instead.
    if (!Array.isArray(blocks)) throw new Error('expected content blocks')
    expect(blocks).toEqual([
      {
        type: 'text',
        text: 'the user text\n\n[Attached file "guide.txt" (text/plain):\nPROJECT FILE BODY\n]',
      },
    ])
  })

  it('sends a project image as an image block and a project PDF as its extracted text', () => {
    const pngBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString(
      'base64',
    )
    const blocks = buildPromptBlocks(
      'look',
      [
        { filename: 'dot.png', mimeType: 'image/png', dataBase64: pngBase64 },
        {
          filename: 'spec.pdf',
          mimeType: 'application/pdf',
          dataBase64: Buffer.from('%PDF-fake').toString('base64'),
          extractedText: 'EXTRACTED PDF TEXT',
        },
      ],
      { image: true, audio: false, embeddedContext: true },
    )
    if (!Array.isArray(blocks)) throw new Error('expected content blocks')
    expect(blocks[1]).toEqual({
      type: 'image',
      data: pngBase64,
      mimeType: 'image/png',
      uri: 'morehelm://attachments/dot.png',
    })
    expect(blocks[2]).toEqual({
      type: 'resource',
      resource: {
        uri: 'morehelm://attachments/spec.pdf',
        mimeType: 'application/pdf',
        text: 'EXTRACTED PDF TEXT',
      },
    })
  })

  it('runs with project files attached: the audit counts them and never names their contents', async () => {
    const project = await createProject(app, alice, { name: 'Contextual' })
    await uploadProjectAttachment(app, alice, project.id, textUpload('one.txt', 'SECRET-FILE-BODY-XYZ'))
    await uploadProjectAttachment(app, alice, project.id, textUpload('two.txt', 'second file'))
    const conversation = await createConversation(app, alice, device.id, {
      projectId: project.id,
    })

    await runMockPrompt(app, alice, conversation.id, 'use the files')
    const promptRow = (await auditRows(db, alice.orgId)).find((row) => row.action === 'chat.prompt')
    expect(JSON.parse(promptRow?.metadata_json ?? '{}')).toMatchObject({
      projectId: project.id,
      projectAttachmentCount: 2,
    })
    for (const row of await auditRows(db, alice.orgId)) {
      expect(row.metadata_json ?? '').not.toContain('SECRET-FILE-BODY-XYZ')
    }
    // Project files are context, not turn attachments: the stored user
    // message carries no attachment metadata.
    const messages = await getMessages(app, alice, conversation.id)
    expect(messages[0]?.attachments).toBeUndefined()
  })

  it('caps project files per run at PROJECT_ATTACHMENTS_PER_RUN (8), oldest first', async () => {
    expect(PROJECT_ATTACHMENTS_PER_RUN).toBe(8)
    const project = await createProject(app, alice, { name: 'Many files' })
    for (let i = 1; i <= 10; i += 1) {
      await uploadProjectAttachment(
        app,
        alice,
        project.id,
        textUpload(`f${String(i).padStart(2, '0')}.txt`, `body ${i}`),
      )
    }
    const conversation = await createConversation(app, alice, device.id, {
      projectId: project.id,
    })
    await runMockPrompt(app, alice, conversation.id, 'cap check')
    const promptRow = (await auditRows(db, alice.orgId)).find((row) => row.action === 'chat.prompt')
    expect(JSON.parse(promptRow?.metadata_json ?? '{}')).toMatchObject({
      projectAttachmentCount: PROJECT_ATTACHMENTS_PER_RUN,
    })
    // The panel still lists every file — the cap is per run, not per project.
    const list = await app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}/attachments`,
      headers: { cookie: alice.cookie },
    })
    expect((list.json() as { attachments: ChatAttachment[] }).attachments).toHaveLength(10)
  })

  it('accepts a valid project PDF and fails the prompt (storing nothing) on a corrupt one', async () => {
    const good = await createProject(app, alice, { name: 'Good PDF' })
    await uploadProjectAttachment(app, alice, good.id, {
      filename: 'spec.pdf',
      mimeType: 'application/pdf',
      dataBase64: makePdf([['Project spec body']]).toString('base64'),
    })
    const goodConversation = await createConversation(app, alice, device.id, {
      projectId: good.id,
    })
    const goodMessages = await runMockPrompt(app, alice, goodConversation.id, 'read the spec')
    expect(goodMessages).toHaveLength(2)

    const bad = await createProject(app, alice, { name: 'Bad PDF' })
    await uploadProjectAttachment(app, alice, bad.id, {
      filename: 'broken.pdf',
      mimeType: 'application/pdf',
      dataBase64: Buffer.from('%PDF-1.4 this is not really a pdf').toString('base64'),
    })
    const badConversation = await createConversation(app, alice, device.id, {
      projectId: bad.id,
    })
    const res = await app.inject({
      method: 'POST',
      url: `/api/conversations/${badConversation.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'read it' },
    })
    expect(res.statusCode).toBe(400)
    expect((res.json() as { error: string }).error).toContain('broken.pdf')
    expect(await getMessages(app, alice, badConversation.id)).toEqual([])
  })
})
