/**
 * Prompt library tests (see docs/prompt-library.md).
 *
 * Covers: user-prompt CRUD + validation + case-insensitive uniqueness,
 * user-prompt privacy (another user in the SAME org — and an org admin —
 * cannot list/read/update/delete them; they are 404), project-prompt
 * visibility/edit gating (any org member may list and manage, mirroring
 * projects.ts; another org is 404), per-project uniqueness, project
 * deletion removing its prompts, the combined available-prompts read for
 * a conversation (own user prompts + that conversation's project prompts,
 * no leaks), and the pure placeholder / slash-query helpers from
 * @morehelm/shared.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Conversation, Device, Project, SavedPrompt } from '@morehelm/shared'
import {
  extractPromptPlaceholders,
  filterSavedPrompts,
  firstPromptPlaceholder,
  isValidSavedPromptName,
  promptPlaceholderNames,
  slashCommandQuery,
  substitutePromptPlaceholders,
} from '@morehelm/shared'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerConversationRoutes } from '../src/routes/conversations.js'
import { registerProjectRoutes } from '../src/routes/projects.js'
import { registerPromptRoutes } from '../src/routes/prompts.js'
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

let db: Db
let app: FastifyInstance

async function buildApp(instance: Db): Promise<FastifyInstance> {
  const fastify = Fastify({ forceCloseConnections: true })
  await fastify.register(cookie)
  registerAuthRoutes(fastify, instance)
  registerDeviceRoutes(fastify, instance)
  registerConversationRoutes(fastify, instance)
  registerProjectRoutes(fastify, instance)
  registerPromptRoutes(fastify, instance)
  await fastify.ready()
  return fastify
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function registerUser(email: string, name: string): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password12345', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function login(email: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: 'password12345' },
  })
  expect(res.statusCode).toBe(200)
  return sessionCookie(res)
}

/** Move a registered user into another org as its only membership, then re-login. */
async function joinOrg(user: TestUser, orgId: string, role: string, email: string): Promise<TestUser> {
  await db.run('DELETE FROM memberships WHERE user_id = $1', [user.id])
  await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, user.id, role])
  return { ...user, orgId, cookie: await login(email) }
}

async function createUserPrompt(user: TestUser, payload: Record<string, unknown>): Promise<SavedPrompt> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/prompts',
    headers: { cookie: user.cookie },
    payload: { name: 'review', body: 'Review {{file}} carefully.', ...payload },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as SavedPrompt
}

async function createProject(user: TestUser, name = 'Project'): Promise<Project> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { cookie: user.cookie },
    payload: { name },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Project
}

async function createProjectPrompt(
  user: TestUser,
  projectId: string,
  payload: Record<string, unknown>,
): Promise<SavedPrompt> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/prompts`,
    headers: { cookie: user.cookie },
    payload: { name: 'standup', body: 'Summarise yesterday.', ...payload },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as SavedPrompt
}

async function createConversation(user: TestUser, payload: Record<string, unknown> = {}): Promise<Conversation> {
  const deviceRes = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload: { name: 'laptop', kind: 'local' },
  })
  expect(deviceRes.statusCode).toBe(200)
  const device = deviceRes.json() as Device
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations',
    headers: { cookie: user.cookie },
    payload: { deviceId: device.id, harness: 'mock', ...payload },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation
}

beforeEach(async () => {
  resetRateLimits()
  db = await createTestDb()
  app = await buildApp(db)
})

afterEach(async () => {
  await app.close()
  await db.close()
})

describe('placeholder helpers (pure)', () => {
  it('extracts placeholders with names and ranges, skipping malformed ones', () => {
    const body = 'Review {{file}} and {{ test name }}; ignore {{ and {{}}'
    const found = extractPromptPlaceholders(body)
    expect(found.map((entry) => entry.name)).toEqual(['file', 'test name'])
    expect(body.slice(found[0]!.start, found[0]!.end)).toBe('{{file}}')
    expect(promptPlaceholderNames('{{a}} {{b}} {{a}}')).toEqual(['a', 'b'])
    expect(firstPromptPlaceholder('no placeholders')).toBeNull()
    expect(firstPromptPlaceholder('x {{y}}')?.name).toBe('y')
  })

  it('substitutes supplied values and leaves the rest verbatim', () => {
    expect(substitutePromptPlaceholders('Hi {{name}}, see {{file}}', { name: 'Ada' })).toBe(
      'Hi Ada, see {{file}}',
    )
    expect(substitutePromptPlaceholders('{{a}}', { a: '' })).toBe('{{a}}')
    expect(substitutePromptPlaceholders('plain', { a: 'x' })).toBe('plain')
  })

  it('validates prompt names and slash queries', () => {
    expect(isValidSavedPromptName('review-2_x')).toBe(true)
    expect(isValidSavedPromptName('has space')).toBe(false)
    expect(isValidSavedPromptName('-leading')).toBe(false)
    expect(isValidSavedPromptName('')).toBe(false)
    expect(slashCommandQuery('/')).toBe('')
    expect(slashCommandQuery('/rev')).toBe('rev')
    expect(slashCommandQuery('/rev now')).toBeNull()
    expect(slashCommandQuery(' /rev')).toBeNull()
    expect(slashCommandQuery('hello')).toBeNull()
    const prompts = [{ name: 'Review' }, { name: 'standup' }] as SavedPrompt[]
    expect(filterSavedPrompts(prompts, 'rev').map((p) => p.name)).toEqual(['Review'])
    expect(filterSavedPrompts(prompts, '')).toHaveLength(2)
  })
})

describe('user prompts', () => {
  it('supports CRUD with validation and case-insensitive uniqueness', async () => {
    const alice = await registerUser('alice@example.com', 'Alice')
    const created = await createUserPrompt(alice, { description: 'Code review' })
    expect(created).toMatchObject({
      scope: 'user',
      userId: alice.id,
      name: 'review',
      body: 'Review {{file}} carefully.',
      description: 'Code review',
    })
    expect(created.projectId).toBeUndefined()

    const list = await app.inject({ method: 'GET', url: '/api/prompts', headers: { cookie: alice.cookie } })
    expect(list.statusCode).toBe(200)
    expect((list.json() as SavedPrompt[]).map((p) => p.id)).toEqual([created.id])

    // Duplicate name, different case → 409.
    const dup = await app.inject({
      method: 'POST',
      url: '/api/prompts',
      headers: { cookie: alice.cookie },
      payload: { name: 'REVIEW', body: 'Other.' },
    })
    expect(dup.statusCode).toBe(409)

    // Bad name / missing body → 400.
    for (const payload of [
      { name: 'has space', body: 'x' },
      { name: '', body: 'x' },
      { name: 'ok', body: '  ' },
      { name: 'ok', body: 'x', description: 'y'.repeat(501) },
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/prompts',
        headers: { cookie: alice.cookie },
        payload,
      })
      expect(res.statusCode).toBe(400)
    }

    // PATCH body + clear description; rename onto an existing name → 409.
    const other = await createUserPrompt(alice, { name: 'other', body: 'Other body.' })
    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/prompts/${created.id}`,
      headers: { cookie: alice.cookie },
      payload: { body: 'New body.', description: null },
    })
    expect(patch.statusCode).toBe(200)
    expect(patch.json()).toMatchObject({ body: 'New body.' })
    expect((patch.json() as SavedPrompt).description).toBeUndefined()

    const renameClash = await app.inject({
      method: 'PATCH',
      url: `/api/prompts/${other.id}`,
      headers: { cookie: alice.cookie },
      payload: { name: 'review' },
    })
    expect(renameClash.statusCode).toBe(409)

    const del = await app.inject({
      method: 'DELETE',
      url: `/api/prompts/${other.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(del.statusCode).toBe(200)
    const after = await app.inject({ method: 'GET', url: '/api/prompts', headers: { cookie: alice.cookie } })
    expect((after.json() as SavedPrompt[]).map((p) => p.id)).toEqual([created.id])
  })

  it('requires authentication', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/prompts' })
    expect(res.statusCode).toBe(401)
  })

  it('keeps user prompts private from other users in the same org, admins included', async () => {
    const alice = await registerUser('alice@example.com', 'Alice')
    const created = await createUserPrompt(alice, {})

    let bob = await registerUser('bob@example.com', 'Bob')
    bob = await joinOrg(bob, alice.orgId, 'admin', 'bob@example.com')

    const list = await app.inject({ method: 'GET', url: '/api/prompts', headers: { cookie: bob.cookie } })
    expect(list.statusCode).toBe(200)
    expect(list.json()).toEqual([])

    for (const attempt of [
      { method: 'PATCH' as const, url: `/api/prompts/${created.id}`, payload: { body: 'hijack' } },
      { method: 'DELETE' as const, url: `/api/prompts/${created.id}` },
    ]) {
      const res = await app.inject({ headers: { cookie: bob.cookie }, ...attempt })
      expect(res.statusCode).toBe(404)
    }

    // Alice's prompt is untouched.
    const mine = await app.inject({ method: 'GET', url: '/api/prompts', headers: { cookie: alice.cookie } })
    expect((mine.json() as SavedPrompt[])[0]?.body).toBe('Review {{file}} carefully.')
  })
})

describe('project prompts', () => {
  it('people the project is shared with can list and manage; another org gets 404', async () => {
    const alice = await registerUser('alice@example.com', 'Alice')
    const project = await createProject(alice)
    const created = await createProjectPrompt(alice, project.id, {})
    const shared = await app.inject({
      method: 'PUT',
      url: `/api/projects/${project.id}/sharing`,
      headers: { cookie: alice.cookie },
      payload: { workspace: 'edit', people: [], groups: [] },
    })
    expect(shared.statusCode).toBe(200)

    let bob = await registerUser('bob@example.com', 'Bob')
    bob = await joinOrg(bob, alice.orgId, 'member', 'bob@example.com')

    const list = await app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}/prompts`,
      headers: { cookie: bob.cookie },
    })
    expect(list.statusCode).toBe(200)
    expect((list.json() as SavedPrompt[]).map((p) => p.id)).toEqual([created.id])
    expect((list.json() as SavedPrompt[])[0]).toMatchObject({ scope: 'project', projectId: project.id })

    // Edit access is enough to create and change prompts.
    const bobPrompt = await createProjectPrompt(bob, project.id, { name: 'retro', body: 'Run the retro.' })
    const patch = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${project.id}/prompts/${bobPrompt.id}`,
      headers: { cookie: alice.cookie },
      payload: { body: 'Run the retro, 30 minutes.' },
    })
    expect(patch.statusCode).toBe(200)

    // Another org: everything is a 404, nothing leaks.
    const carol = await registerUser('carol@example.com', 'Carol')
    for (const attempt of [
      { method: 'GET' as const, url: `/api/projects/${project.id}/prompts` },
      { method: 'POST' as const, url: `/api/projects/${project.id}/prompts`, payload: { name: 'x', body: 'y' } },
      { method: 'PATCH' as const, url: `/api/projects/${project.id}/prompts/${created.id}`, payload: { body: 'z' } },
      { method: 'DELETE' as const, url: `/api/projects/${project.id}/prompts/${created.id}` },
    ]) {
      const res = await app.inject({ headers: { cookie: carol.cookie }, ...attempt })
      expect(res.statusCode).toBe(404)
    }
  })

  it('enforces uniqueness per project, not across projects or scopes', async () => {
    const alice = await registerUser('alice@example.com', 'Alice')
    const one = await createProject(alice, 'One')
    const two = await createProject(alice, 'Two')
    await createProjectPrompt(alice, one.id, { name: 'shared' })

    const dup = await app.inject({
      method: 'POST',
      url: `/api/projects/${one.id}/prompts`,
      headers: { cookie: alice.cookie },
      payload: { name: 'SHARED', body: 'Again.' },
    })
    expect(dup.statusCode).toBe(409)

    // Same name in another project, and as a user prompt: both fine.
    await createProjectPrompt(alice, two.id, { name: 'shared' })
    await createUserPrompt(alice, { name: 'shared', body: 'Mine.' })
  })

  it('deleting a project deletes its prompts', async () => {
    const alice = await registerUser('alice@example.com', 'Alice')
    const project = await createProject(alice)
    await createProjectPrompt(alice, project.id, {})
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/projects/${project.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(del.statusCode).toBe(200)
    const row = await db.get<{ count: number | string }>(
      'SELECT COUNT(*) AS count FROM saved_prompts WHERE project_id = $1',
      [project.id],
    )
    expect(Number(row?.count ?? 0)).toBe(0)
  })
})

describe('available prompts for a conversation', () => {
  it('merges own user prompts with the conversation project prompts, without leaks', async () => {
    const alice = await registerUser('alice@example.com', 'Alice')
    const project = await createProject(alice)
    const mine = await createUserPrompt(alice, { name: 'mine', body: 'Mine.' })
    const projectPrompt = await createProjectPrompt(alice, project.id, { name: 'team', body: 'Team.' })

    // Ungrouped conversation: only user prompts.
    const plain = await createConversation(alice)
    const plainRes = await app.inject({
      method: 'GET',
      url: `/api/conversations/${plain.id}/available-prompts`,
      headers: { cookie: alice.cookie },
    })
    expect(plainRes.statusCode).toBe(200)
    expect((plainRes.json() as { prompts: SavedPrompt[] }).prompts.map((p) => p.id)).toEqual([mine.id])

    // Grouped conversation: user + project prompts.
    const grouped = await createConversation(alice, { projectId: project.id })
    const groupedRes = await app.inject({
      method: 'GET',
      url: `/api/conversations/${grouped.id}/available-prompts`,
      headers: { cookie: alice.cookie },
    })
    const groupedPrompts = (groupedRes.json() as { prompts: SavedPrompt[] }).prompts
    expect(groupedPrompts.map((p) => p.id).sort()).toEqual([mine.id, projectPrompt.id].sort())

    // Bob (same org, unshared) cannot see Alice's conversation at all.
    let bob = await registerUser('bob@example.com', 'Bob')
    bob = await joinOrg(bob, alice.orgId, 'member', 'bob@example.com')
    const bobRes = await app.inject({
      method: 'GET',
      url: `/api/conversations/${grouped.id}/available-prompts`,
      headers: { cookie: bob.cookie },
    })
    expect(bobRes.statusCode).toBe(404)

    // Once Alice shares the conversation and the project with Bob, he sees the
    // project prompt but NOT Alice's user prompt (prompts stay per-user).
    const shared = await app.inject({
      method: 'PUT',
      url: `/api/projects/${project.id}/sharing`,
      headers: { cookie: alice.cookie },
      payload: { workspace: 'use', people: [], groups: [] },
    })
    expect(shared.statusCode).toBe(200)
    const shareRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${grouped.id}/share`,
      headers: { cookie: alice.cookie },
      payload: { userId: bob.id },
    })
    expect(shareRes.statusCode).toBe(200)
    const bobSharedRes = await app.inject({
      method: 'GET',
      url: `/api/conversations/${grouped.id}/available-prompts`,
      headers: { cookie: bob.cookie },
    })
    expect(bobSharedRes.statusCode).toBe(200)
    expect((bobSharedRes.json() as { prompts: SavedPrompt[] }).prompts.map((p) => p.id)).toEqual([
      projectPrompt.id,
    ])

    // Foreign-org conversation: 404.
    const carol = await registerUser('carol@example.com', 'Carol')
    const foreign = await app.inject({
      method: 'GET',
      url: `/api/conversations/${grouped.id}/available-prompts`,
      headers: { cookie: carol.cookie },
    })
    expect(foreign.statusCode).toBe(404)
  })
})
