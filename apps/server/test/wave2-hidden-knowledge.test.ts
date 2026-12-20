/**
 * Wave 2 integration tests for #97 (hidden_from_context enforcement across
 * message list, markdown export, fork, search, and cold archive/thaw).
 */
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { coldArchiveConversation, thawConversation } from '../src/conversation-cold-archive.js'
import { newId, nowIso } from '../src/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { createTestDb } from './helpers/db.js'

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

describe('hidden_from_context enforcement (#97)', () => {
  const prevReg = process.env[ALLOW_REGISTRATION_ENV]

  afterEach(() => {
    if (prevReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = prevReg
    resetRateLimits()
  })

  it('hides flagged messages from sharees, export, fork, and search while preserving creator view and cold-archive flag', async () => {
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    resetRateLimits()
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()

    try {
      // Register Alice (creator)
      const aliceReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'alice@example.com',
          password: 'password123456',
          name: 'Alice',
          orgName: 'Wave2 Org',
        },
      })
      expect(aliceReg.statusCode).toBe(200)
      const aliceCookie = cookieOf(aliceReg)
      const alice = aliceReg.json() as { user: { id: string }; org: { id: string } }

      // Add Bob (sharee)
      const bobCreate = await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie: aliceCookie },
        payload: { email: 'bob@example.com', password: 'password123456', name: 'Bob', role: 'member' },
      })
      expect(bobCreate.statusCode).toBe(200)
      const bobLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'bob@example.com', password: 'password123456' },
      })
      expect(bobLogin.statusCode).toBe(200)
      const bobCookie = cookieOf(bobLogin)
      const bob = (bobLogin.json() as { user: { id: string } }).user

      // Seed devices for Alice and Bob (mock harness)
      const aliceDeviceId = newId()
      const bobDeviceId = newId()
      const ts = '2025-01-01T00:00:00.000Z'
      await db.run(
        `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, created_at)
         VALUES ($1, $2, $3, 'Alice Dev', 'local', 'online', '{}', $4)`,
        [aliceDeviceId, alice.org.id, alice.user.id, ts],
      )
      await db.run(
        `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, created_at)
         VALUES ($1, $2, $3, 'Bob Dev', 'local', 'online', '{}', $4)`,
        [bobDeviceId, alice.org.id, bob.id, ts],
      )

      // Seed conversation owned by Alice and shared with Bob
      const convId = newId()
      await db.run(
        `INSERT INTO conversations (id, org_id, user_id, device_id, harness, plan_mode, title, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'mock', 0, 'Wave2 Hidden Chat', $5, $5)`,
        [convId, alice.org.id, alice.user.id, aliceDeviceId, ts],
      )
      await db.run(
        `INSERT INTO conversation_shares (conversation_id, org_id, shared_with_user_id, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [convId, alice.org.id, bob.id, alice.user.id, ts],
      )

      const visibleMsgId = newId()
      const hiddenMsgId = newId()
      const visibleContent = 'publiclyvisibletoken hello world'
      const hiddenContent = 'secrethiddentoken do not leak'

      await db.run(
        `INSERT INTO messages (id, conversation_id, role, content, hidden_from_context, created_at)
         VALUES ($1, $2, 'user', $3, 0, $4)`,
        [visibleMsgId, convId, visibleContent, '2025-01-01T00:00:01.000Z'],
      )
      await db.run(
        `INSERT INTO messages (id, conversation_id, role, content, hidden_from_context, created_at)
         VALUES ($1, $2, 'assistant', $3, 1, $4)`,
        [hiddenMsgId, convId, hiddenContent, '2025-01-01T00:00:02.000Z'],
      )

      // 1. Creator sees both messages with hiddenFromContext flag
      const aliceMsgs = await app.inject({
        method: 'GET',
        url: `/api/conversations/${convId}/messages`,
        headers: { cookie: aliceCookie },
      })
      expect(aliceMsgs.statusCode).toBe(200)
      const aliceList = aliceMsgs.json() as Array<{ id: string; hiddenFromContext?: boolean }>
      expect(aliceList.map((m) => ({ id: m.id, hiddenFromContext: m.hiddenFromContext }))).toEqual([
        { id: visibleMsgId, hiddenFromContext: false },
        { id: hiddenMsgId, hiddenFromContext: true },
      ])

      // 2. Sharee does NOT see hidden message
      const bobMsgs = await app.inject({
        method: 'GET',
        url: `/api/conversations/${convId}/messages`,
        headers: { cookie: bobCookie },
      })
      expect(bobMsgs.statusCode).toBe(200)
      const bobList = bobMsgs.json() as Array<{ id: string; content: string }>
      expect(bobList.map((m) => m.id)).toEqual([visibleMsgId])

      // 3. Markdown export excludes hidden message for BOTH creator and sharee
      const aliceExport = await app.inject({
        method: 'GET',
        url: `/api/conversations/${convId}/export`,
        headers: { cookie: aliceCookie },
      })
      expect(aliceExport.statusCode).toBe(200)
      expect(aliceExport.body).toContain('publiclyvisibletoken')
      expect(aliceExport.body).not.toContain('secrethiddentoken')

      const bobExport = await app.inject({
        method: 'GET',
        url: `/api/conversations/${convId}/export`,
        headers: { cookie: bobCookie },
      })
      expect(bobExport.statusCode).toBe(200)
      expect(bobExport.body).toContain('publiclyvisibletoken')
      expect(bobExport.body).not.toContain('secrethiddentoken')

      // 4. Fork excludes hidden message for BOTH creator and sharee
      const aliceFork = await app.inject({
        method: 'POST',
        url: `/api/conversations/${convId}/fork`,
        headers: { cookie: aliceCookie },
        payload: { deviceId: aliceDeviceId },
      })
      expect(aliceFork.statusCode).toBe(200)
      const aliceForkId = (aliceFork.json() as { id: string }).id
      const aliceForkMsgs = await db.all<{ content: string }>(
        'SELECT content FROM messages WHERE conversation_id = $1',
        [aliceForkId],
      )
      expect(aliceForkMsgs.map((m) => m.content)).toEqual([visibleContent])

      const bobFork = await app.inject({
        method: 'POST',
        url: `/api/conversations/${convId}/fork`,
        headers: { cookie: bobCookie },
        payload: { deviceId: bobDeviceId },
      })
      expect(bobFork.statusCode).toBe(200)
      const bobForkId = (bobFork.json() as { id: string }).id
      const bobForkMsgs = await db.all<{ content: string }>(
        'SELECT content FROM messages WHERE conversation_id = $1',
        [bobForkId],
      )
      expect(bobForkMsgs.map((m) => m.content)).toEqual([visibleContent])

      // 5. Search excludes hidden messages for both creator and sharee
      const aliceSearchHidden = await app.inject({
        method: 'GET',
        url: '/api/search?q=secrethiddentoken',
        headers: { cookie: aliceCookie },
      })
      expect(aliceSearchHidden.statusCode).toBe(200)
      expect((aliceSearchHidden.json() as { hits: unknown[] }).hits).toEqual([])

      const bobSearchHidden = await app.inject({
        method: 'GET',
        url: '/api/search?q=secrethiddentoken',
        headers: { cookie: bobCookie },
      })
      expect(bobSearchHidden.statusCode).toBe(200)
      expect((bobSearchHidden.json() as { hits: unknown[] }).hits).toEqual([])

      const bobSearchVisible = await app.inject({
        method: 'GET',
        url: '/api/search?q=publiclyvisibletoken',
        headers: { cookie: bobCookie },
      })
      expect(bobSearchVisible.statusCode).toBe(200)
      expect((bobSearchVisible.json() as { hits: Array<{ kind: string; messageId?: string }> }).hits).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: 'message', messageId: visibleMsgId })]),
      )

      // 6. Cold archive & thaw preserves hidden_from_context
      const archiveResult = await coldArchiveConversation(db, alice.org.id, convId, {
        cutoff: nowIso(),
        retentionDays: 1,
      })
      expect(archiveResult).not.toBeNull()
      expect(archiveResult?.messageCount).toBe(2)

      await thawConversation(db, alice.org.id, convId)

      const afterThaw = await db.all<{ id: string; hidden_from_context: number }>(
        'SELECT id, hidden_from_context FROM messages WHERE conversation_id = $1 ORDER BY created_at ASC',
        [convId],
      )
      expect(afterThaw.map((r) => ({ id: r.id, hidden: Number(r.hidden_from_context) }))).toEqual([
        { id: visibleMsgId, hidden: 0 },
        { id: hiddenMsgId, hidden: 1 },
      ])
    } finally {
      await app.close()
      await db.close()
    }
  })
})
