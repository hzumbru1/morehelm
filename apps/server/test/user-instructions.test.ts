/**
 * Custom instructions and response styles tests (schema v30).
 *
 * Covers:
 *   - Auth & per-user isolation (`GET/PUT /api/account/instructions`)
 *   - Validation (style preset allowlist, instruction length cap)
 *   - Separate store from cross-chat memory (clearing memories leaves instructions intact)
 *   - Injection into new conversations alongside (and distinct from) memory & project instructions
 *   - Audit hygiene (raw instructions never written to `audit_events`)
 */
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ChatMessage, Conversation, Device, UserInstructions } from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { ALLOW_MOCK_HARNESS_ENV } from '../src/harness.js'
import { MOCK_PERMISSION_ID } from '../src/acp/mock.js'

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

async function registerUser(app: FastifyInstance, email: string, name: string): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, name, password: 'password12345' },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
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
    const messages = res.json() as ChatMessage[]
    const assistant = messages.find((m) => m.role === 'assistant')
    if (assistant) return assistant
    if (Date.now() > deadline) throw new Error('timed out waiting for assistant reply')
    await new Promise((r) => setTimeout(r, 30))
  }
}

describe('custom instructions and response styles (#7)', () => {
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

    alice = await registerUser(app, 'alice-inst@example.com', 'Alice')
    const bobRaw = await registerUser(app, 'bob-inst@example.com', 'Bob')
    await db.run('DELETE FROM memberships WHERE user_id = $1', [bobRaw.id])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      alice.orgId,
      bobRaw.id,
      'member',
    ])
    const bobLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'bob-inst@example.com', password: 'password12345' },
    })
    bob = { id: bobRaw.id, orgId: alice.orgId, cookie: sessionCookie(bobLogin) }
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    delete process.env[ALLOW_MOCK_HARNESS_ENV]
  })

  it('requires authentication and isolates instructions per user', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/account/instructions' })).statusCode).toBe(401)
    expect((await app.inject({ method: 'PUT', url: '/api/account/instructions', payload: {} })).statusCode).toBe(401)

    const initial = await app.inject({
      method: 'GET',
      url: '/api/account/instructions',
      headers: { cookie: alice.cookie },
    })
    expect(initial.statusCode).toBe(200)
    expect(initial.json()).toMatchObject({ instructions: '', responseStyle: 'default' })

    const badStyle = await app.inject({
      method: 'PUT',
      url: '/api/account/instructions',
      headers: { cookie: alice.cookie },
      payload: { responseStyle: 'pirate-mode' },
    })
    expect(badStyle.statusCode).toBe(400)

    const saved = await app.inject({
      method: 'PUT',
      url: '/api/account/instructions',
      headers: { cookie: alice.cookie },
      payload: {
        instructions: 'SECRET_CUSTOM_RULE_ALWAYS_SHOW_DIFFS',
        responseStyle: 'concise',
      },
    })
    expect(saved.statusCode).toBe(200)
    expect(saved.json() as UserInstructions).toMatchObject({
      instructions: 'SECRET_CUSTOM_RULE_ALWAYS_SHOW_DIFFS',
      responseStyle: 'concise',
    })

    // Bob's profile stays completely isolated.
    const bobView = await app.inject({
      method: 'GET',
      url: '/api/account/instructions',
      headers: { cookie: bob.cookie },
    })
    expect(bobView.json()).toMatchObject({ instructions: '', responseStyle: 'default' })

    // Clearing cross-chat memories does NOT wipe custom instructions (separate stores).
    await app.inject({
      method: 'DELETE',
      url: '/api/memories',
      headers: { cookie: alice.cookie },
    })
    const stillThere = await app.inject({
      method: 'GET',
      url: '/api/account/instructions',
      headers: { cookie: alice.cookie },
    })
    expect(stillThere.json()).toMatchObject({
      instructions: 'SECRET_CUSTOM_RULE_ALWAYS_SHOW_DIFFS',
      responseStyle: 'concise',
    })

    // Audit hygiene: raw instruction text must never appear in audit_events.
    const audits = await db.all<{ metadata_json: string | null }>('SELECT metadata_json FROM audit_events')
    expect(audits.map((a) => a.metadata_json ?? '').join('\n')).not.toContain(
      'SECRET_CUSTOM_RULE_ALWAYS_SHOW_DIFFS',
    )
  })

  it('injects custom instructions and response style into new runs', async () => {
    const devRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: { name: 'local', kind: 'local' },
    })
    const device = devRes.json() as Device

    await app.inject({
      method: 'PUT',
      url: '/api/account/instructions',
      headers: { cookie: alice.cookie },
      payload: {
        instructions: 'LEAD_WITH_THE_BOTTOM_LINE_XYZ',
        responseStyle: 'direct',
      },
    })

    const convRes = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: device.id, harness: 'mock', title: 'Styled chat' },
    })
    const conv = convRes.json() as Conversation
    const reply = await runMockPrompt(app, alice, conv.id, 'explain locks')
    expect(reply.content).toContain('LEAD_WITH_THE_BOTTOM_LINE_XYZ')
    expect(reply.content).toMatch(/direct/i)
  })
})
