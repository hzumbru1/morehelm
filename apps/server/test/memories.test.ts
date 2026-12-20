/**
 * Cross-chat memory tests (schema v27).
 *
 * Covers:
 *   - CRUD & validation (`GET/POST/DELETE /api/memories`, `PATCH/DELETE /api/memories/:id`)
 *   - Per-user settings (`PUT /api/memories/settings`: `enabled`, `autoExtract`)
 *   - Strict per-user + cross-org isolation (same-org colleague gets 404; anon gets 401)
 *   - Prompt injection into fresh sessions across devices (enabled memories injected,
 *     disabled memories and master-off excluded)
 *   - Assistant auto-learning from ```memory fences (deduplication, `autoExtract` gate,
 *     survives conversation deletion with `source_conversation_id` cleared)
 *   - Audit hygiene (memory contents never written to `audit_events`)
 */
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ChatMessage, Conversation, Device, MemoryListResponse, UserMemory } from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { ALLOW_MOCK_HARNESS_ENV } from '../src/harness.js'
import { insertMessage } from '../src/routes/conversations.js'
import { MOCK_PERMISSION_ID } from '../src/acp/mock.js'

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

interface SessionUserBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string; slug: string }
  role: string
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
    payload: { email, name, password: 'password12345' },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function joinOrg(app: FastifyInstance, db: Db, user: TestUser, orgId: string, role: string, email: string): Promise<TestUser> {
  await db.run('DELETE FROM memberships WHERE user_id = $1', [user.id])
  await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [orgId, user.id, role])
  const login = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: 'password12345' },
  })
  expect(login.statusCode).toBe(200)
  return { id: user.id, orgId, cookie: sessionCookie(login) }
}

async function runMockPrompt(app: FastifyInstance, user: TestUser, conversationId: string, text: string): Promise<ChatMessage> {
  const prompt = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/prompt`,
    headers: { cookie: user.cookie },
    payload: { text },
  })
  expect(prompt.statusCode).toBe(202)
  const deadline = Date.now() + 10_000
  let answered = false
  for (;;) {
    if (!answered) {
      const perm = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/permissions/${MOCK_PERMISSION_ID}`,
        headers: { cookie: user.cookie },
        payload: { optionId: 'allow' },
      })
      if (perm.statusCode === 200) answered = true
    }
    const res = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/messages`,
      headers: { cookie: user.cookie },
    })
    expect(res.statusCode).toBe(200)
    const messages = res.json() as ChatMessage[]
    const assistant = messages.find((m) => m.role === 'assistant')
    if (assistant) return assistant
    if (Date.now() > deadline) throw new Error('timed out waiting for assistant reply')
    await new Promise((r) => setTimeout(r, 30))
  }
}

describe('cross-chat memory (#2)', () => {
  let db: Db
  let app: FastifyInstance
  let alice: TestUser
  let bob: TestUser

  beforeEach(async () => {
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    process.env[ALLOW_MOCK_HARNESS_ENV] = '1'
    resetRateLimits()
    db = await createTestDb()
    app = buildApp(db)
    await app.ready()

    alice = await registerUser(app, 'alice-mem@example.com', 'Alice')
    const bobRaw = await registerUser(app, 'bob-mem@example.com', 'Bob')
    bob = await joinOrg(app, db, bobRaw, alice.orgId, 'member', 'bob-mem@example.com')
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    delete process.env[ALLOW_MOCK_HARNESS_ENV]
  })

  it('requires authentication on every memory endpoint', async () => {
    for (const [method, url] of [
      ['GET', '/api/memories'],
      ['POST', '/api/memories'],
      ['PATCH', '/api/memories/fake-id'],
      ['DELETE', '/api/memories/fake-id'],
      ['DELETE', '/api/memories'],
      ['PUT', '/api/memories/settings'],
    ] as const) {
      const res = await app.inject({
        method,
        url,
        payload: method === 'GET' || method === 'DELETE' ? undefined : {},
      })
      expect(res.statusCode, `${method} ${url}`).toBe(401)
    }
  })

  it('supports CRUD, validation, settings, clear-all, and strict per-user isolation', async () => {
    const initial = await app.inject({
      method: 'GET',
      url: '/api/memories',
      headers: { cookie: alice.cookie },
    })
    expect(initial.statusCode).toBe(200)
    expect(initial.json()).toEqual({ enabled: true, autoExtract: false, memories: [] })

    // Validation rejects empty content and invalid category.
    const badEmpty = await app.inject({
      method: 'POST',
      url: '/api/memories',
      headers: { cookie: alice.cookie },
      payload: { content: '   ' },
    })
    expect(badEmpty.statusCode).toBe(400)

    const badCat = await app.inject({
      method: 'POST',
      url: '/api/memories',
      headers: { cookie: alice.cookie },
      payload: { content: 'Prefers concise diffs', category: 'bogus' },
    })
    expect(badCat.statusCode).toBe(400)

    // Create a memory for Alice.
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/memories',
      headers: { cookie: alice.cookie },
      payload: { content: 'SECRET_MEMORY_PREF_PNPM', category: 'preference' },
    })
    expect(createRes.statusCode).toBe(200)
    const created = createRes.json() as UserMemory
    expect(created.content).toBe('SECRET_MEMORY_PREF_PNPM')
    expect(created.category).toBe('preference')
    expect(created.source).toBe('user')
    expect(created.enabled).toBe(true)

    // Same-org colleague Bob cannot list, edit, or delete Alice's memory.
    const bobList = await app.inject({
      method: 'GET',
      url: '/api/memories',
      headers: { cookie: bob.cookie },
    })
    expect((bobList.json() as MemoryListResponse).memories).toHaveLength(0)

    const bobPatch = await app.inject({
      method: 'PATCH',
      url: `/api/memories/${created.id}`,
      headers: { cookie: bob.cookie },
      payload: { content: 'tampered' },
    })
    expect(bobPatch.statusCode).toBe(404)

    const bobDelete = await app.inject({
      method: 'DELETE',
      url: `/api/memories/${created.id}`,
      headers: { cookie: bob.cookie },
    })
    expect(bobDelete.statusCode).toBe(404)

    // Alice can update content, category, and enabled flag.
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/memories/${created.id}`,
      headers: { cookie: alice.cookie },
      payload: { content: 'Uses pnpm and strict TypeScript', category: 'fact', enabled: false },
    })
    expect(patchRes.statusCode).toBe(200)
    const patched = patchRes.json() as UserMemory
    expect(patched.content).toBe('Uses pnpm and strict TypeScript')
    expect(patched.category).toBe('fact')
    expect(patched.enabled).toBe(false)

    // Settings update persists toggles.
    const settingsRes = await app.inject({
      method: 'PUT',
      url: '/api/memories/settings',
      headers: { cookie: alice.cookie },
      payload: { enabled: false, autoExtract: false },
    })
    expect(settingsRes.statusCode).toBe(200)
    expect(settingsRes.json()).toEqual({ enabled: false, autoExtract: false })

    // Clear all removes only caller's memories.
    await app.inject({
      method: 'POST',
      url: '/api/memories',
      headers: { cookie: bob.cookie },
      payload: { content: 'Bob keeps his own memory' },
    })
    const clearRes = await app.inject({
      method: 'DELETE',
      url: '/api/memories',
      headers: { cookie: alice.cookie },
    })
    expect(clearRes.statusCode).toBe(200)
    expect(clearRes.json()).toEqual({ ok: true, deleted: 1 })

    const bobAfter = await app.inject({
      method: 'GET',
      url: '/api/memories',
      headers: { cookie: bob.cookie },
    })
    expect((bobAfter.json() as MemoryListResponse).memories).toHaveLength(1)

    // Audit hygiene: raw memory content must never appear in audit_events.
    const auditRows = await db.all<{ metadata_json: string | null }>('SELECT metadata_json FROM audit_events')
    const combined = auditRows.map((r) => r.metadata_json ?? '').join('\n')
    expect(combined).not.toContain('SECRET_MEMORY_PREF_PNPM')
    expect(combined).not.toContain('Uses pnpm and strict TypeScript')
  })

  it('injects enabled memories into new sessions across devices and respects disabled/master-off', async () => {
    const devRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: { name: 'alice-laptop', kind: 'local' },
    })
    const device = devRes.json() as Device

    await app.inject({
      method: 'POST',
      url: '/api/memories',
      headers: { cookie: alice.cookie },
      payload: { content: 'ALWAYS_USE_VITEST_TOKEN_123', category: 'preference', enabled: true },
    })
    await app.inject({
      method: 'POST',
      url: '/api/memories',
      headers: { cookie: alice.cookie },
      payload: { content: 'MUTED_MEMORY_TOKEN_999', category: 'fact', enabled: false },
    })

    // Fresh conversation receives enabled memory in prompt, not muted memory.
    const conv1Res = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: device.id, harness: 'mock', title: 'Warm session' },
    })
    const conv1 = conv1Res.json() as Conversation
    const reply1 = await runMockPrompt(app, alice, conv1.id, 'hello')
    expect(reply1.content).toContain('ALWAYS_USE_VITEST_TOKEN_123')
    expect(reply1.content).not.toContain('MUTED_MEMORY_TOKEN_999')

    // Turning off master toggle stops injection in a subsequent session.
    await app.inject({
      method: 'PUT',
      url: '/api/memories/settings',
      headers: { cookie: alice.cookie },
      payload: { enabled: false },
    })
    const conv2Res = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: device.id, harness: 'mock', title: 'Cold session' },
    })
    const conv2 = conv2Res.json() as Conversation
    const reply2 = await runMockPrompt(app, alice, conv2.id, 'hello again')
    expect(reply2.content).not.toContain('ALWAYS_USE_VITEST_TOKEN_123')
  })

  it('defaults autoExtract off, honors master enabled=false, requires approval for learned entries, and ignores nested fences (#15)', async () => {
    const devRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: { name: 'alice-dev', kind: 'local' },
    })
    const device = devRes.json() as Device
    const convRes = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: device.id, harness: 'mock', title: 'Learning chat' },
    })
    const conv = convRes.json() as Conversation

    // Default autoExtract is false: nothing should be auto-learned before opt-in.
    await insertMessage(db, {
      conversationId: conv.id,
      role: 'assistant',
      content: '```memory\n[fact] Should not be learned while autoExtract defaults off\n```',
    })
    const listBeforeOptIn = await app.inject({
      method: 'GET',
      url: '/api/memories',
      headers: { cookie: alice.cookie },
    })
    expect((listBeforeOptIn.json() as MemoryListResponse).memories).toHaveLength(0)

    // Enable autoExtract, but turn master `enabled` OFF -> must NOT extract (#15).
    await app.inject({
      method: 'PUT',
      url: '/api/memories/settings',
      headers: { cookie: alice.cookie },
      payload: { enabled: false, autoExtract: true },
    })
    await insertMessage(db, {
      conversationId: conv.id,
      role: 'assistant',
      content: '```memory\n[fact] Must not be learned while master memory is disabled\n```',
    })
    const listWhileMasterOff = await app.inject({
      method: 'GET',
      url: '/api/memories',
      headers: { cookie: alice.cookie },
    })
    expect((listWhileMasterOff.json() as MemoryListResponse).memories).toHaveLength(0)

    // Turn both enabled & autoExtract ON.
    await app.inject({
      method: 'PUT',
      url: '/api/memories/settings',
      headers: { cookie: alice.cookie },
      payload: { enabled: true, autoExtract: true },
    })

    // Nested/quoted ```memory fence inside an outer ````markdown block must be ignored,
    // while top-level ```memory entries are saved paused (`enabled: false`) pending approval.
    await insertMessage(db, {
      conversationId: conv.id,
      role: 'assistant',
      content: [
        '````markdown',
        '```memory',
        '[fact] Quoted injection must be ignored',
        '```',
        '````',
        '',
        'Got it!',
        '',
        '```memory',
        '[preference] Prefers Rust for CLI tools',
        '[fact] Works on Overseeker hub',
        '[preference] prefers rust for cli tools',
        '```',
      ].join('\n'),
    })

    const list1 = await app.inject({
      method: 'GET',
      url: '/api/memories',
      headers: { cookie: alice.cookie },
    })
    const body1 = list1.json() as MemoryListResponse
    expect(body1.memories).toHaveLength(2)
    expect(body1.memories.every((m) => m.source === 'assistant')).toBe(true)
    expect(body1.memories.every((m) => m.enabled === false)).toBe(true)
    expect(body1.memories.every((m) => m.sourceConversationId === conv.id)).toBe(true)

    // Deleting the conversation preserves learned memories but clears sourceConversationId.
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/conversations/${conv.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(del.statusCode).toBe(200)

    const list2 = await app.inject({
      method: 'GET',
      url: '/api/memories',
      headers: { cookie: alice.cookie },
    })
    const body2 = list2.json() as MemoryListResponse
    expect(body2.memories).toHaveLength(2)
    expect(body2.memories.every((m) => m.sourceConversationId === undefined)).toBe(true)

    // Disabling autoExtract stops learning from new assistant messages.
    await app.inject({
      method: 'PUT',
      url: '/api/memories/settings',
      headers: { cookie: alice.cookie },
      payload: { autoExtract: false },
    })
    const conv2Res = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: device.id, harness: 'mock', title: 'No-learn chat' },
    })
    const conv2 = conv2Res.json() as Conversation
    await insertMessage(db, {
      conversationId: conv2.id,
      role: 'assistant',
      content: '```memory\n[fact] Should not be learned\n```',
    })
    const list3 = await app.inject({
      method: 'GET',
      url: '/api/memories',
      headers: { cookie: alice.cookie },
    })
    expect((list3.json() as MemoryListResponse).memories).toHaveLength(2)
  })
})
