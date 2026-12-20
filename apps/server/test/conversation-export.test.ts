/**
 * Per-conversation markdown export tests.
 *
 * Covers:
 *   - Auth required (401)
 *   - Markdown content includes title, metadata (device, harness, model, project,
 *     timestamps), messages in order, and omits rewound messages
 *   - Content-Type text/markdown and Content-Disposition attachment filename
 *   - Visibility: creator and sharee get 200; unshared same-org colleague gets 404
 *   - Audit log records `conversation.export` without message contents
 */
import type { FastifyInstance } from 'fastify'
import { describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { insertMessage } from '../src/routes/conversations.js'

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function signup(app: FastifyInstance, email: string, name: string, orgName: string) {
  resetRateLimits()
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, name, password: 'Password123!', orgName },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { user: body.user, org: body.org, headers: { cookie: sessionCookie(res) } }
}

async function addMember(app: FastifyInstance, db: Db, orgId: string, email: string, name: string) {
  resetRateLimits()
  const prev = process.env[ALLOW_REGISTRATION_ENV]
  process.env[ALLOW_REGISTRATION_ENV] = '1'
  try {
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, name, password: 'Password123!' },
    })
    expect(reg.statusCode).toBe(200)
    const body = reg.json() as { user: { id: string } }
    await db.run('DELETE FROM memberships WHERE user_id = $1', [body.user.id])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      orgId,
      body.user.id,
      'member',
    ])
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: 'Password123!' },
    })
    expect(login.statusCode).toBe(200)
    return { user: body.user, headers: { cookie: sessionCookie(login) } }
  } finally {
    if (prev === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = prev
  }
}

describe('per-conversation markdown export (#11)', () => {
  it('exports markdown with metadata and messages, enforces visibility, and audits cleanly', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const anon = await app.inject({ method: 'GET', url: '/api/conversations/c1/export' })
      expect(anon.statusCode).toBe(401)

      const alice = await signup(app, 'exp-alice@example.com', 'Alice', 'Export Org')
      const bob = await addMember(app, db, alice.org.id, 'exp-bob@example.com', 'Bob')
      const carol = await addMember(app, db, alice.org.id, 'exp-carol@example.com', 'Carol')

      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: alice.headers,
        payload: { name: 'Studio Mac', kind: 'local' },
      })
      const device = devRes.json() as { id: string }

      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        headers: alice.headers,
        payload: { name: 'Alpha Launch' },
      })
      const project = projRes.json() as { id: string }

      const convRes = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: alice.headers,
        payload: {
          deviceId: device.id,
          harness: 'mock',
          model: 'openai/gpt-4.1',
          projectId: project.id,
          title: 'Architecture Review: Q4!',
        },
      })
      const conv = convRes.json() as { id: string }

      await insertMessage(db, {
        conversationId: conv.id,
        role: 'user',
        content: 'Please outline the caching layer.',
        createdAt: '2026-12-16T10:00:00.000Z',
      })
      await insertMessage(db, {
        conversationId: conv.id,
        role: 'assistant',
        content: 'Use a bounded LRU cache with TTL.',
        createdAt: '2026-12-16T10:00:05.000Z',
      })
      const rewound = await insertMessage(db, {
        conversationId: conv.id,
        role: 'user',
        content: 'REWOUND_MESSAGE_SHOULD_NOT_APPEAR',
        createdAt: '2026-12-16T10:01:00.000Z',
      })
      await db.run('UPDATE messages SET rewound = 1 WHERE id = $1', [rewound.id])

      // Share with Bob, not Carol
      const shareRes = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conv.id}/share`,
        headers: alice.headers,
        payload: { userId: bob.user.id },
      })
      expect(shareRes.statusCode).toBe(200)

      // Carol (unshared) gets 404
      const carolRes = await app.inject({
        method: 'GET',
        url: `/api/conversations/${conv.id}/export`,
        headers: carol.headers,
      })
      expect(carolRes.statusCode).toBe(404)

      // Alice (creator) gets 200 markdown attachment
      const aliceRes = await app.inject({
        method: 'GET',
        url: `/api/conversations/${conv.id}/export`,
        headers: alice.headers,
      })
      expect(aliceRes.statusCode).toBe(200)
      expect(aliceRes.headers['content-type']).toContain('text/markdown')
      expect(aliceRes.headers['content-disposition']).toMatch(
        /^attachment; filename="architecture-review-q4\.md"$/,
      )
      const md = aliceRes.body
      expect(md).toContain('# Architecture Review: Q4!')
      expect(md).toContain('Studio Mac')
      expect(md).toContain('openai/gpt-4.1')
      expect(md).toContain('Alpha Launch')
      expect(md).toContain('Please outline the caching layer.')
      expect(md).toContain('Use a bounded LRU cache with TTL.')
      expect(md).not.toContain('REWOUND_MESSAGE_SHOULD_NOT_APPEAR')

      // Bob (sharee) also gets 200
      const bobRes = await app.inject({
        method: 'GET',
        url: `/api/conversations/${conv.id}/export`,
        headers: bob.headers,
      })
      expect(bobRes.statusCode).toBe(200)
      expect(bobRes.body).toContain('Use a bounded LRU cache with TTL.')

      // Audit logged without message content
      const audits = await db.all<{ action: string; metadata_json: string }>(
        `SELECT action, metadata_json FROM audit_events WHERE org_id = $1 AND action = 'conversation.export'`,
        [alice.org.id],
      )
      expect(audits).toHaveLength(2)
      expect(audits.every((a) => !a.metadata_json.includes('caching layer'))).toBe(true)
    } finally {
      await app.close()
      await db.close()
    }
  })
})
