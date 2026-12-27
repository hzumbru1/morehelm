/**
 * Private and shared projects (docs/projects.md): the access matrix over
 * every project route, and every other place that reaches project data.
 */
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  ChatMessage,
  Conversation,
  Device,
  Project,
  ProjectSharing,
  RichArtifactSummary,
  SavedPrompt,
  ScheduledTask,
  SearchResponse,
} from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import { MOCK_PERMISSION_ID } from '../src/acp/mock.js'
import { computeAcpConfigFingerprint } from '../src/acp/session-pool.js'
import { exportBackup, restoreBackup, validateBackup } from '../src/backup.js'
import { SCHEMA_VERSION, migrate, nowIso, withTransaction, type Db } from '../src/db.js'
import { cleanupOrgMemberData } from '../src/member-cleanup.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { fireScheduledTask, type ScheduledTaskRow } from '../src/scheduled-tasks.js'
import { createTestDb } from './helpers/db.js'
import { ROUTE_MANIFEST } from './registers/route-manifest.js'

interface TestUser {
  id: string
  cookie: string
}
type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

const PEOPLE = ['admin', 'owner', 'editor', 'user', 'grouped', 'other'] as const
type Person = (typeof PEOPLE)[number]
const SECRET = 'zebrafish'
const UNKNOWN = '00000000-0000-0000-0000-000000000000'

let db: Db
let app: FastifyInstance
let orgId: string
let groupId: string
let who: Record<Person, TestUser>
const envBefore = { ...process.env }

async function call(user: TestUser, method: Method, url: string, payload?: Record<string, unknown>) {
  return app.inject({ method, url, headers: { cookie: user.cookie }, ...(payload ? { payload } : {}) })
}

async function ok<T>(user: TestUser, method: Method, url: string, payload?: Record<string, unknown>): Promise<T> {
  const res = await call(user, method, url, payload)
  expect([200, 201], `${method} ${url}: ${res.body}`).toContain(res.statusCode)
  return res.json() as T
}

async function status(user: TestUser, method: Method, url: string, payload?: Record<string, unknown>) {
  return (await call(user, method, url, payload)).statusCode
}

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  return String(Array.isArray(raw) ? raw[0] : raw).split(';')[0] ?? ''
}

async function signUp(name: string): Promise<TestUser> {
  resetRateLimits()
  const email = `${name}@example.com`
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, name, password: 'password12345' },
  })
  const body = res.json() as { user: { id: string }; org: { id: string } }
  if (!orgId) {
    orgId = body.org.id
    return { id: body.user.id, cookie: cookieOf(res) }
  }
  await db.run('DELETE FROM memberships WHERE user_id = $1', [body.user.id])
  await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, body.user.id, 'member'])
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: 'password12345' },
  })
  return { id: body.user.id, cookie: cookieOf(login) }
}

const file = (filename = 'notes.txt') => ({
  filename,
  mimeType: 'text/plain',
  dataBase64: Buffer.from(`The ${SECRET} report is due on Friday.`).toString('base64'),
})

function tinyGlb(): string {
  const json = Buffer.from('{"asset":{"version":"2.0"}} ')
  const head = Buffer.alloc(20)
  head.write('glTF')
  head.writeUInt32LE(2, 4)
  head.writeUInt32LE(20 + json.length, 8)
  head.writeUInt32LE(json.length, 12)
  head.write('JSON', 16)
  return Buffer.concat([head, json]).toString('base64')
}

/** The owner's project, shared with the editor (edit), the user (use) and the group (use). */
async function sharedProject(): Promise<Project> {
  const project = await ok<Project>(who.owner, 'POST', '/api/projects', {
    name: 'Reef',
    instructions: `Always mention the ${SECRET}.`,
  })
  await share(project.id, {
    people: [
      { userId: who.editor.id, level: 'edit' },
      { userId: who.user.id, level: 'use' },
    ],
    groups: [{ groupId, level: 'use' }],
  })
  return project
}

function share(
  id: string,
  body: { workspace?: string | null; people?: unknown[]; groups?: unknown[] },
  as: TestUser = who.owner,
): Promise<ProjectSharing> {
  return ok(as, 'PUT', `/api/projects/${id}/sharing`, { workspace: null, people: [], groups: [], ...body })
}

async function device(user: TestUser): Promise<Device> {
  return ok(user, 'POST', '/api/devices', { name: 'laptop', kind: 'local' })
}

async function chat(user: TestUser, projectId?: string): Promise<Conversation> {
  const { id } = await device(user)
  return ok(user, 'POST', '/api/conversations', { deviceId: id, harness: 'mock', ...(projectId ? { projectId } : {}) })
}

/** Runs one prompt; the mock agent echoes exactly what the hub sent it. */
async function echo(user: TestUser, conversationId: string): Promise<string> {
  const before = (await ok<ChatMessage[]>(user, 'GET', `/api/conversations/${conversationId}/messages`)).length
  expect(await status(user, 'POST', `/api/conversations/${conversationId}/prompt`, { text: `what about the ${SECRET}` })).toBe(202)
  const allow = `/api/conversations/${conversationId}/permissions/${MOCK_PERMISSION_ID}`
  expect(await status(user, 'POST', allow, { optionId: 'allow' })).toBe(200)
  for (let i = 0; i < 200; i += 1) {
    const messages = await ok<ChatMessage[]>(user, 'GET', `/api/conversations/${conversationId}/messages`)
    if (messages.length >= before + 2) return messages.at(-1)!.content
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('the mock run did not finish')
}

beforeEach(async () => {
  process.env.ALLOW_REGISTRATION = 'true'
  process.env.INSTANCE_SECRET_KEY = '42'.repeat(32)
  process.env.MOREHELM_ALLOW_MOCK_HARNESS = '1'
  orgId = ''
  db = await createTestDb()
  app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
  await app.ready()
  who = {} as Record<Person, TestUser>
  for (const person of PEOPLE) who[person] = await signUp(person)
  const group = await ok<{ group: { id: string } }>(who.admin, 'POST', '/api/org/groups', {
    displayName: 'Research',
    memberUserIds: [who.grouped.id],
  })
  groupId = group.group.id
})

afterEach(async () => {
  await app.close()
  await db.close()
  process.env = { ...envBefore }
})

describe('project access matrix', () => {
  it('covers every project route for every kind of person', async () => {
    const { id } = await sharedProject()
    const base = `/api/projects/${id}`
    const files: string[] = []
    const prompts: string[] = []
    const entries: string[] = []
    let n = 0
    const newFile = async () =>
      (await ok<{ attachment: { id: string } }>(who.owner, 'POST', `${base}/attachments`, file())).attachment.id
    const newPrompt = async () =>
      (await ok<SavedPrompt>(who.owner, 'POST', `${base}/prompts`, { name: `p${(n += 1)}`, body: 'x' })).id
    const newEntry = async () =>
      (await ok<{ entry: { id: string } }>(who.owner, 'POST', `${base}/knowledge`, { title: 't', content: 'c' })).entry.id
    files.push(await newFile())
    prompts.push(await newPrompt())
    entries.push(await newEntry())

    const read = { admin: 404, owner: 200, editor: 200, user: 200, grouped: 200, other: 404 }
    const edit = { admin: 404, owner: 200, editor: 200, user: 403, grouped: 403, other: 404 }
    const manage = { admin: 404, owner: 200, editor: 403, user: 403, grouped: 403, other: 404 }
    const sharing = {
      workspace: null,
      people: [
        { userId: who.editor.id, level: 'edit' },
        { userId: who.user.id, level: 'use' },
      ],
      groups: [{ groupId, level: 'use' }],
    }

    type Row = [Method, string, Record<Person, number>, () => Promise<[string, Record<string, unknown>?]>]
    const rows: Row[] = [
      ['GET', '/api/projects/:id', read, async () => [base]],
      ['GET', '/api/projects/:id/conversations', read, async () => [`${base}/conversations`]],
      ['GET', '/api/projects/:id/attachments', read, async () => [`${base}/attachments`]],
      ['GET', '/api/projects/:id/attachments/:attachmentId', read, async () => [`${base}/attachments/${files[0]}`]],
      ['POST', '/api/projects/:id/search', read, async () => [`${base}/search`, { query: SECRET }]],
      ['GET', '/api/projects/:id/prompts', read, async () => [`${base}/prompts`]],
      ['GET', '/api/projects/:projectId/knowledge', read, async () => [`${base}/knowledge`]],
      ['PATCH', '/api/projects/:id', edit, async () => [base, { description: `d${(n += 1)}` }]],
      ['POST', '/api/projects/:id/attachments', edit, async () => [`${base}/attachments`, file()]],
      ['DELETE', '/api/projects/:id/attachments/:attachmentId', edit, async () => [`${base}/attachments/${await newFile()}`]],
      ['POST', '/api/projects/:id/prompts', edit, async () => [`${base}/prompts`, { name: `p${(n += 1)}`, body: 'x' }]],
      ['PATCH', '/api/projects/:id/prompts/:promptId', edit, async () => [`${base}/prompts/${prompts[0]}`, { body: `b${(n += 1)}` }]],
      ['DELETE', '/api/projects/:id/prompts/:promptId', edit, async () => [`${base}/prompts/${await newPrompt()}`]],
      ['POST', '/api/projects/:projectId/knowledge', edit, async () => [`${base}/knowledge`, { title: 't', content: 'c' }]],
      ['DELETE', '/api/projects/:projectId/knowledge/:entryId', edit, async () => [`${base}/knowledge/${await newEntry()}`]],
      ['GET', '/api/projects/:id/sharing', manage, async () => [`${base}/sharing`]],
      ['PUT', '/api/projects/:id/sharing', manage, async () => [`${base}/sharing`, sharing]],
      // Last: the owner's own call really deletes it.
      ['DELETE', '/api/projects/:id', manage, async () => [base]],
    ]

    // A new project route has to be added to the matrix.
    const declared = ROUTE_MANIFEST.filter((r) => r.url.startsWith('/api/projects/')).map((r) => `${r.method} ${r.url}`)
    expect(rows.map(([method, url]) => `${method} ${url}`).sort()).toEqual(declared.sort())

    const order: Person[] = ['other', 'admin', 'user', 'grouped', 'editor', 'owner']
    for (const [method, pattern, expected, request] of rows) {
      for (const person of order) {
        const [url, payload] = await request()
        const res = await call(who[person], method, url, payload)
        const code = res.statusCode === 201 ? 200 : res.statusCode
        expect(code, `${person} ${method} ${pattern}: ${res.body}`).toBe(expected[person])
        if (code === 404) {
          const missing = await call(who[person], method, url.replace(id, UNKNOWN), payload)
          expect(res.body, 'no access must look the same as no project').toBe(missing.body)
        }
      }
    }
  })

  it('lists only projects the person can open, with what they may do', async () => {
    const { id } = await sharedProject()
    const access: Record<string, string | undefined> = {}
    for (const person of PEOPLE) {
      const list = await ok<Project[]>(who[person], 'GET', '/api/projects')
      access[person] = list.find((p) => p.id === id)?.access
    }
    expect(access).toEqual({
      admin: undefined,
      owner: 'manage',
      editor: 'edit',
      user: 'use',
      grouped: 'use',
      other: undefined,
    })
  })

  it('a new project is private, even from admins, until it is shared', async () => {
    const project = await ok<Project>(who.owner, 'POST', '/api/projects', { name: 'Mine' })
    expect(project).toMatchObject({ access: 'manage', shared: false })
    for (const person of ['admin', 'other', 'grouped'] as const) {
      expect(await status(who[person], 'GET', `/api/projects/${project.id}`)).toBe(404)
    }
    await share(project.id, { workspace: 'edit' })
    expect(await ok<Project>(who.other, 'GET', `/api/projects/${project.id}`)).toMatchObject({
      access: 'edit',
      shared: true,
    })
    // The best of several shares wins.
    await share(project.id, { workspace: 'use', people: [{ userId: who.other.id, level: 'edit' }] })
    expect((await ok<Project>(who.other, 'GET', `/api/projects/${project.id}`)).access).toBe('edit')
  })

  it('leaving a group, or the group being deleted, ends the access', async () => {
    const { id } = await sharedProject()
    await ok(who.admin, 'PUT', `/api/org/groups/${groupId}/members`, { memberUserIds: [] })
    expect(await status(who.grouped, 'GET', `/api/projects/${id}`)).toBe(404)
    await ok(who.admin, 'PUT', `/api/org/groups/${groupId}/members`, { memberUserIds: [who.grouped.id] })
    expect(await status(who.grouped, 'GET', `/api/projects/${id}`)).toBe(200)
    await ok(who.admin, 'DELETE', `/api/org/groups/${groupId}`)
    expect(await status(who.grouped, 'GET', `/api/projects/${id}`)).toBe(404)
    expect((await ok<ProjectSharing>(who.owner, 'GET', `/api/projects/${id}/sharing`)).groups).toEqual([])
  })
})

describe('changing who has access', () => {
  it('returns what was saved, refuses bad input and writes the audit log', async () => {
    const { id } = await sharedProject()
    const sharing = await ok<ProjectSharing>(who.owner, 'GET', `/api/projects/${id}/sharing`)
    expect(sharing).toEqual({
      workspace: null,
      people: [
        { userId: who.editor.id, name: 'editor', level: 'edit' },
        { userId: who.user.id, name: 'user', level: 'use' },
      ],
      groups: [{ groupId, name: 'Research', level: 'use' }],
      availableGroups: [{ id: groupId, name: 'Research' }],
    })

    const outsider = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'eve@example.com', name: 'Eve', password: 'password12345' },
    })
    const eveId = (outsider.json() as { user: { id: string } }).user.id
    const put = (body: Record<string, unknown>) =>
      status(who.owner, 'PUT', `/api/projects/${id}/sharing`, { workspace: null, people: [], groups: [], ...body })
    expect(await put({ workspace: 'manage' })).toBe(400)
    expect(await put({ people: 'all' })).toBe(400)
    expect(await put({ people: [{ userId: eveId, level: 'use' }] })).toBe(400)
    expect(await put({ people: [{ userId: who.owner.id, level: 'use' }] })).toBe(400)
    expect(await put({ groups: [{ groupId: UNKNOWN, level: 'use' }] })).toBe(400)
    const twice = { userId: who.user.id, level: 'use' }
    expect(await put({ people: [twice, twice] })).toBe(400)
    // A body with a part left out must not silently drop that part's shares.
    expect(await status(who.owner, 'PUT', `/api/projects/${id}/sharing`, { workspace: 'use' })).toBe(400)
    // Nothing above changed the saved shares.
    expect(await ok(who.owner, 'GET', `/api/projects/${id}/sharing`)).toEqual(sharing)

    const audit = await db.get<{ actor_user_id: string; metadata_json: string }>(
      "SELECT actor_user_id, metadata_json FROM audit_events WHERE action = 'project.share' AND target_id = $1",
      [id],
    )
    expect(audit?.actor_user_id).toBe(who.owner.id)
    expect(JSON.parse(audit?.metadata_json ?? '{}')).toEqual({
      workspace: null,
      people: [
        { userId: who.editor.id, level: 'edit' },
        { userId: who.user.id, level: 'use' },
      ],
      groups: [{ groupId, level: 'use' }],
    })
  })
})

describe('project data outside the project routes', () => {
  it('refuses the project id wherever one can be sent', async () => {
    const { id } = await sharedProject()
    for (const [person, expected] of [['other', 404], ['admin', 404], ['user', 200]] as const) {
      const user = who[person]
      const own = await chat(user)
      expect(await status(user, 'PATCH', `/api/conversations/${own.id}`, { projectId: id }), person).toBe(expected)
      expect(
        await status(user, 'POST', '/api/conversations', { deviceId: own.deviceId, harness: 'mock', projectId: id }),
        person,
      ).toBe(expected)
      expect(
        await status(user, 'POST', '/api/artifacts', { kind: 'document', title: 't', content: '# t', projectId: id }),
        person,
      ).toBe(expected)
      expect(
        await status(user, 'POST', '/api/artifacts/import-3d', {
          filename: 'cube.glb',
          dataBase64: tinyGlb(),
          projectId: id,
        }),
        person,
      ).toBe(expected)
      expect(
        await status(user, 'POST', '/api/scheduled-tasks', {
          name: 't', prompt: 'p', harness: 'mock', deviceId: own.deviceId, cron: '0 9 * * *', timezone: 'UTC', projectId: id,
        }),
        person,
      ).toBe(expected)
      if (expected === 404) {
        expect(
          await status(user, 'POST', '/api/research', { topic: 'reefs', deviceId: own.deviceId, harness: 'mock', projectId: id }),
          person,
        ).toBe(404)
      }
    }
  })

  it('search and artifacts show project items only to people with access', async () => {
    const { id } = await sharedProject()
    const artifact = await ok<RichArtifactSummary>(who.owner, 'POST', '/api/artifacts', {
      kind: 'document', title: 'Plan', content: '# Plan', projectId: id,
    })
    for (const [person, sees] of [['owner', true], ['user', true], ['grouped', true], ['other', false], ['admin', false]] as const) {
      const user = who[person]
      const search = await ok<SearchResponse>(user, 'GET', `/api/search?q=${SECRET}`)
      expect(search.hits.some((hit) => hit.projectId === id), person).toBe(sees)
      const list = await ok<RichArtifactSummary[]>(user, 'GET', '/api/artifacts')
      expect(list.some((a) => a.id === artifact.id), person).toBe(sees)
      expect(await status(user, 'GET', `/api/artifacts/${artifact.id}`), person).toBe(sees ? 200 : 404)
      expect(await status(user, 'GET', `/api/artifacts/${artifact.id}/export?format=source`), person).toBe(sees ? 200 : 404)
    }
    // An artifact shared with the workspace does not name its private project.
    await ok(who.owner, 'PATCH', `/api/artifacts/${artifact.id}`, { orgEditable: true })
    const seen = await ok<RichArtifactSummary>(who.other, 'GET', `/api/artifacts/${artifact.id}`)
    expect(seen.projectId).toBeUndefined()
    expect(seen.projectName).toBeUndefined()
  })

  it('sharing a chat does not share its project', async () => {
    const { id } = await sharedProject()
    await ok(who.owner, 'POST', `/api/projects/${id}/attachments`, file())
    await ok(who.owner, 'POST', `/api/projects/${id}/prompts`, { name: 'reef', body: 'x' })
    const conversation = await chat(who.owner, id)
    await echo(who.owner, conversation.id)
    await ok(who.owner, 'POST', `/api/conversations/${conversation.id}/share`, { userId: who.other.id })

    expect(await status(who.other, 'GET', `/api/projects/${id}`)).toBe(404)
    expect((await call(who.other, 'GET', `/api/conversations/${conversation.id}/export`)).body).not.toContain('**Project:**')
    const available = await ok<{ prompts: SavedPrompt[] }>(who.other, 'GET', `/api/conversations/${conversation.id}/available-prompts`)
    expect(available.prompts).toEqual([])
    const inspector = (await call(who.other, 'GET', `/api/conversations/${conversation.id}/context/inspector`)).body
    expect(inspector).not.toContain('project-')
    expect(inspector).not.toContain('Reef')
    // The owner still sees all of it.
    expect((await call(who.owner, 'GET', `/api/conversations/${conversation.id}/context/inspector`)).body).toContain('Reef')

    const { id: deviceId } = await device(who.other)
    const fork = await ok<Conversation>(who.other, 'POST', `/api/conversations/${conversation.id}/fork`, { deviceId })
    expect(fork.projectId).toBeUndefined()

    // Moving the chat to a project the other person can open must not name the old one.
    const open = await ok<Project>(who.owner, 'POST', '/api/projects', { name: 'Open' })
    await share(open.id, { workspace: 'use' })
    await ok(who.owner, 'PATCH', `/api/conversations/${conversation.id}`, { projectId: open.id })
    expect((await call(who.other, 'GET', `/api/conversations/${conversation.id}/context/inspector`)).body).not.toContain('Reef')
  })

  it('a chat keeps working after access ends, without the project files, instructions or prompts', async () => {
    const { id } = await sharedProject()
    await ok(who.owner, 'POST', `/api/projects/${id}/attachments`, file())
    await ok(who.owner, 'POST', `/api/projects/${id}/prompts`, { name: 'reef', body: 'x' })
    await ok(who.owner, 'POST', `/api/projects/${id}/knowledge`, { title: 'Tides', content: 'High at noon.', constant: true })
    const conversation = await chat(who.user, id)
    const task = await ok<ScheduledTask>(who.user, 'POST', '/api/scheduled-tasks', {
      name: 'daily', prompt: 'p', harness: 'mock', deviceId: conversation.deviceId, cron: '0 9 * * *', timezone: 'UTC', projectId: id,
    })
    expect(task.projectName).toBe('Reef')

    const before = await echo(who.user, conversation.id)
    expect(before).toContain('Project instructions for "Reef"')
    expect(before).toContain('due on Friday')
    expect(before).toContain('High at noon.')

    await share(id, {})
    const after = await echo(who.user, conversation.id)
    expect(after).not.toContain('Project instructions')
    expect(after).not.toContain('due on Friday')
    expect(after).not.toContain('High at noon.')
    const preview = await call(who.user, 'POST', `/api/conversations/${conversation.id}/context/preview`, { text: 'hi' })
    expect(preview.statusCode).toBe(200)
    expect(preview.body).not.toContain('Reef')
    const available = await ok<{ prompts: SavedPrompt[] }>(who.user, 'GET', `/api/conversations/${conversation.id}/available-prompts`)
    expect(available.prompts).toEqual([])
    expect((await call(who.user, 'GET', `/api/conversations/${conversation.id}/export`)).body).not.toContain('**Project:**')
    // Other settings can still be saved, by a client that sends every field.
    expect(await status(who.user, 'PATCH', `/api/conversations/${conversation.id}`, { title: 'Kept', projectId: id })).toBe(200)

    // The scheduled task still runs, outside the project, and hides its name.
    const seen = await ok<ScheduledTask>(who.user, 'GET', `/api/scheduled-tasks/${task.id}`)
    expect(seen.projectName).toBeUndefined()
    expect(await status(who.user, 'PATCH', `/api/scheduled-tasks/${task.id}`, { name: 'still daily', projectId: id })).toBe(200)
    const row = await db.get<ScheduledTaskRow>('SELECT * FROM scheduled_tasks WHERE id = $1', [task.id])
    let ranIn: string | null | undefined
    await fireScheduledTask(
      db,
      {
        runs: { get: () => undefined } as never,
        startRun: (async (input: { conversation: { project_id: string | null } }) => {
          ranIn = input.conversation.project_id
        }) as never,
      } as never,
      row!,
      'manual',
    )
    expect(ranIn).toBeNull()
  })
})

it('a warm agent session that read the project is not reused after access ends', () => {
  const config = {
    model: null, cwd: null, planMode: false, computerUse: false, mcpSignature: '', sharedModelSlug: null,
  }
  expect(computeAcpConfigFingerprint({ ...config, projectId: 'p' })).not.toBe(computeAcpConfigFingerprint(config))
})

describe('projects without an owner', () => {
  /** What a hub on schema 61 holds: a project row and no record of who made it. */
  async function oldProject(): Promise<string> {
    const now = nowIso()
    await db.run(
      "INSERT INTO projects (id, org_id, name, instructions, created_at, updated_at) VALUES ('old', $1, 'Old', 'Be brief.', $2, $2)",
      [orgId, now],
    )
    return 'old'
  }

  it('the upgrade keeps them open to the workspace, once, and admins manage them', async () => {
    const id = await oldProject()
    await db.run("DELETE FROM schema_migrations WHERE version = '63'")
    await migrate(db)
    expect((await ok<Project>(who.other, 'GET', `/api/projects/${id}`)).access).toBe('use')
    expect(await status(who.other, 'PATCH', `/api/projects/${id}`, { name: 'x' })).toBe(403)
    expect(await status(who.other, 'DELETE', `/api/projects/${id}`)).toBe(403)
    expect((await ok<Project>(who.admin, 'GET', `/api/projects/${id}`)).access).toBe('manage')

    // An admin's later choice survives a restart.
    await share(id, { people: [{ userId: who.user.id, level: 'edit' }] }, who.admin)
    await migrate(db)
    expect(await status(who.other, 'GET', `/api/projects/${id}`)).toBe(404)
    expect((await ok<Project>(who.user, 'GET', `/api/projects/${id}`)).access).toBe('edit')
    expect(await status(who.admin, 'DELETE', `/api/projects/${id}`)).toBe(200)
  })

  it('a hub that upgrades straight to a later version does not share them again', async () => {
    const id = await oldProject()
    await db.run("DELETE FROM schema_migrations WHERE version = '63'")
    /** Boots a hub whose own version is 64, so only that marker is written at the end. */
    const migrateAt64 = () =>
      withTransaction(db, async (tx) => {
        const run = tx.run.bind(tx)
        tx.run = (sql, params) => run(sql, params?.[0] === SCHEMA_VERSION ? ['64', ...params.slice(1)] : params)
        await migrate(tx)
      })
    await migrateAt64()
    expect(await status(who.other, 'GET', `/api/projects/${id}`)).toBe(200)
    await share(id, {}, who.admin)
    await migrateAt64()
    expect(await status(who.other, 'GET', `/api/projects/${id}`)).toBe(404)
  })

  it('when an owner leaves, admins manage their projects and the shares stay', async () => {
    const { id } = await sharedProject()
    const removed = await call(who.admin, 'DELETE', `/api/members/${who.owner.id}`)
    expect(removed.statusCode, removed.body).toBe(200)
    expect((await ok<Project>(who.admin, 'GET', `/api/projects/${id}`)).access).toBe('manage')
    expect((await ok<Project>(who.editor, 'GET', `/api/projects/${id}`)).access).toBe('edit')
    expect(await status(who.other, 'GET', `/api/projects/${id}`)).toBe(404)

    // The person who left has no way back in, not even if they rejoin.
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, who.owner.id, 'member'])
    expect(await status(who.owner, 'GET', `/api/projects/${id}`)).not.toBe(200)
  })

  it('a member who leaves loses what was shared with them, also after rejoining', async () => {
    const { id } = await sharedProject()
    await cleanupOrgMemberData(db, orgId, who.editor.id)
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, who.editor.id, 'member'])
    expect(await status(who.editor, 'GET', `/api/projects/${id}`)).toBe(404)
  })
})

describe('backup', () => {
  it('carries owners and shares; an older backup opens its projects to the workspace', async () => {
    const { id } = await sharedProject()
    const archive = JSON.parse(JSON.stringify(await exportBackup(db))) as Awaited<ReturnType<typeof exportBackup>>
    await share(id, { workspace: 'edit' })
    await restoreBackup(db, await validateBackup(db, archive))
    const shares = await db.all<{ level: string }>('SELECT level FROM project_shares WHERE project_id = $1 ORDER BY level', [id])
    expect(shares.map((s) => s.level)).toEqual(['edit', 'use', 'use'])
    expect(await db.get('SELECT owner_user_id FROM projects WHERE id = $1', [id])).toEqual({ owner_user_id: who.owner.id })

    const old = JSON.parse(JSON.stringify(archive)) as typeof archive
    old.manifest.schemaVersion = '61'
    delete old.tables.project_shares
    for (const row of old.tables.projects ?? []) delete row.owner_user_id
    for (const row of old.tables.schema_migrations ?? []) if (row.version === '63') row.version = '61'
    await restoreBackup(db, await validateBackup(db, old))
    expect(await db.all('SELECT user_id, group_id, level FROM project_shares WHERE project_id = $1', [id])).toEqual([
      { user_id: null, group_id: null, level: 'use' },
    ])
  })
})
