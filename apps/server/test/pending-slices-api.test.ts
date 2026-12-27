/**
 * Integration tests for Slices 37, 38, 39, and 46 server API routes:
 * - Auth (401) across all 12 routes.
 * - Cross-org and cross-user isolation (404).
 * - Slice 37: project triggered knowledge CRUD scoped to org project.
 * - Slice 38: hidden_from_context toggle is creator-only and audited without raw content.
 * - Slice 39: immutable rolling memory summaries, frozen edit refusal (409), unfreeze override.
 * - Slice 46: assistants CRUD, org sharing, owner-only delete, private-field stripping on export & preview.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import { newId, nowIso } from '../src/db.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

describe('pending slices API (Slices 37, 38, 39, 46)', () => {
  const prevReg = process.env[ALLOW_REGISTRATION_ENV]

  afterEach(() => {
    if (prevReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = prevReg
    resetRateLimits()
  })

  it('requires authentication (401) on all slice 37/38/39/46 routes', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const checks: Array<{ method: 'GET' | 'POST' | 'PUT' | 'DELETE'; url: string; payload?: Record<string, unknown> }> = [
        { method: 'GET', url: '/api/projects/p1/knowledge' },
        { method: 'POST', url: '/api/projects/p1/knowledge', payload: { title: 't', content: 'c' } },
        { method: 'DELETE', url: '/api/projects/p1/knowledge/e1' },
        { method: 'PUT', url: '/api/conversations/c1/messages/m1/hidden', payload: { hidden: true } },
        { method: 'GET', url: '/api/memories/summaries' },
        { method: 'POST', url: '/api/memories/summaries', payload: { content: 'summary' } },
        { method: 'PUT', url: '/api/memories/summaries/s1/freeze', payload: { frozen: true } },
        { method: 'GET', url: '/api/assistants' },
        { method: 'POST', url: '/api/assistants', payload: { name: 'a', instructions: 'i' } },
        { method: 'GET', url: '/api/assistants/a1/export' },
        { method: 'POST', url: '/api/assistants/import/preview', payload: { rawJson: '{}' } },
        { method: 'DELETE', url: '/api/assistants/a1' },
      ]
      for (const req of checks) {
        const res = await app.inject({
          method: req.method,
          url: req.url,
          ...(req.payload !== undefined ? { payload: req.payload } : {}),
        })
        expect(res.statusCode, `${req.method} ${req.url}`).toBe(401)
      }
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('enforces CRUD, isolation, frozen refusal, audit logging, and private-field stripping', async () => {
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    resetRateLimits()
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()

    try {
      // Register Alice (Org A owner)
      const aliceReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'alice@example.com',
          password: 'password123456',
          name: 'Alice',
          orgName: 'Org A',
        },
      })
      expect(aliceReg.statusCode).toBe(200)
      const aliceCookie = cookieOf(aliceReg)
      const aliceBody = aliceReg.json() as { user: { id: string }; org: { id: string } }

      // Add Bob as a member of Org A
      const bobRes = await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie: aliceCookie },
        payload: { email: 'bob@example.com', password: 'password123456', name: 'Bob', role: 'member' },
      })
      expect(bobRes.statusCode).toBe(200)
      const bobLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'bob@example.com', password: 'password123456' },
      })
      expect(bobLogin.statusCode).toBe(200)
      const bobCookie = cookieOf(bobLogin)
      const bobBody = bobLogin.json() as { user: { id: string } }

      // Register Eve (Org B owner)
      const eveReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'eve@example.com',
          password: 'password123456',
          name: 'Eve',
          orgName: 'Org B',
        },
      })
      expect(eveReg.statusCode).toBe(200)
      const eveCookie = cookieOf(eveReg)

      // -----------------------------------------------------------------------
      // Slice 37: Project triggered knowledge
      // -----------------------------------------------------------------------
      const projRes = await app.inject({
        method: 'POST',
        url: '/api/projects',
        headers: { cookie: aliceCookie },
        payload: { name: 'Alpha Project' },
      })
      expect(projRes.statusCode).toBe(200)
      const projectId = (projRes.json() as { id: string }).id
      const shared = await app.inject({
        method: 'PUT',
        url: `/api/projects/${projectId}/sharing`,
        headers: { cookie: aliceCookie },
        payload: { workspace: 'use', people: [], groups: [] },
      })
      expect(shared.statusCode).toBe(200)

      const createKnowledge = await app.inject({
        method: 'POST',
        url: `/api/projects/${projectId}/knowledge`,
        headers: { cookie: aliceCookie },
        payload: {
          title: 'Deploy Runbook',
          content: 'Always run migrations before restarting.',
          scope: 'project',
          constant: false,
          keys: ['deploy', 'migration'],
          secondaryKeys: ['prod'],
          secondaryMode: 'AND',
          order: 10,
          budgetTokens: 128,
        },
      })
      expect(createKnowledge.statusCode).toBe(201)
      const entryId = (createKnowledge.json() as { entry: { id: string } }).entry.id

      const listKnowledge = await app.inject({
        method: 'GET',
        url: `/api/projects/${projectId}/knowledge`,
        headers: { cookie: bobCookie },
      })
      expect(listKnowledge.statusCode).toBe(200)
      expect((listKnowledge.json() as { entries: Array<{ id: string }> }).entries).toHaveLength(1)

      // Foreign org gets 404 on GET/POST/DELETE
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/projects/${projectId}/knowledge`,
            headers: { cookie: eveCookie },
          })
        ).statusCode,
      ).toBe(404)
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/projects/${projectId}/knowledge`,
            headers: { cookie: eveCookie },
            payload: { title: 'Intrude', content: 'nope' },
          })
        ).statusCode,
      ).toBe(404)
      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: `/api/projects/${projectId}/knowledge/${entryId}`,
            headers: { cookie: eveCookie },
          })
        ).statusCode,
      ).toBe(404)

      // Same org member can delete
      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: `/api/projects/${projectId}/knowledge/${entryId}`,
            headers: { cookie: aliceCookie },
          })
        ).statusCode,
      ).toBe(200)
      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: `/api/projects/${projectId}/knowledge/${entryId}`,
            headers: { cookie: aliceCookie },
          })
        ).statusCode,
      ).toBe(404)

      // -----------------------------------------------------------------------
      // Slice 38: hidden_from_context (creator-only, audited)
      // -----------------------------------------------------------------------
      const convId = newId()
      const msgId = newId()
      const now = nowIso()
      await db.run(
        `INSERT INTO conversations (id, org_id, user_id, device_id, title, harness, created_at, updated_at)
         VALUES ($1, $2, $3, 'device-1', 'Test Conv', 'opencode', $4, $4)`,
        [convId, aliceBody.org.id, aliceBody.user.id, now],
      )
      await db.run(
        `INSERT INTO messages (id, conversation_id, role, content, created_at)
         VALUES ($1, $2, 'user', 'TOP SECRET PROMPT TEXT', $3)`,
        [msgId, convId, now],
      )
      // Share view-only with Bob
      await db.run(
        `INSERT INTO conversation_shares (org_id, conversation_id, shared_with_user_id, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [aliceBody.org.id, convId, bobBody.user.id, aliceBody.user.id, now],
      )

      // View-only sharee (Bob) gets 403 and foreign org (Eve) gets 404
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/api/conversations/${convId}/messages/${msgId}/hidden`,
            headers: { cookie: bobCookie },
            payload: { hidden: true },
          })
        ).statusCode,
      ).toBe(403)
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/api/conversations/${convId}/messages/${msgId}/hidden`,
            headers: { cookie: eveCookie },
            payload: { hidden: true },
          })
        ).statusCode,
      ).toBe(404)

      // Creator (Alice) succeeds
      const hideRes = await app.inject({
        method: 'PUT',
        url: `/api/conversations/${convId}/messages/${msgId}/hidden`,
        headers: { cookie: aliceCookie },
        payload: { hidden: true },
      })
      expect(hideRes.statusCode).toBe(200)
      expect(hideRes.json()).toEqual({ ok: true, messageId: msgId, hiddenFromContext: true })

      const msgRow = await db.get<{ hidden_from_context: number }>(
        'SELECT hidden_from_context FROM messages WHERE id = $1',
        [msgId],
      )
      expect(Number(msgRow?.hidden_from_context)).toBe(1)

      // Audit log recorded without raw message text
      const auditRow = await db.get<{ action: string; actor_user_id: string; metadata_json: string }>(
        `SELECT action, actor_user_id, metadata_json
           FROM audit_events
          WHERE org_id = $1 AND action = $2
          ORDER BY created_at DESC LIMIT 1`,
        [aliceBody.org.id, AUDIT_ACTIONS.conversationMessageHidden],
      )
      expect(auditRow?.actor_user_id).toBe(aliceBody.user.id)
      expect(auditRow?.metadata_json).toContain(msgId)
      expect(auditRow?.metadata_json).not.toContain('TOP SECRET PROMPT TEXT')

      // -----------------------------------------------------------------------
      // Slice 39: Inspectable rolling memory summaries
      // -----------------------------------------------------------------------
      const s1 = await app.inject({
        method: 'POST',
        url: '/api/memories/summaries',
        headers: { cookie: aliceCookie },
        payload: {
          content: 'User prefers concise TypeScript answers.',
          sourceFromMessageId: 'm-1',
          sourceToMessageId: 'm-10',
        },
      })
      expect(s1.statusCode).toBe(201)
      const s1Body = s1.json() as { summary: { id: string; version: number; frozen: boolean } }
      expect(s1Body.summary.version).toBe(1)
      expect(s1Body.summary.frozen).toBe(false)

      // Bob (same org) and Eve (foreign org) see empty list and cannot freeze Alice's summary
      expect(
        (
          (
            await app.inject({
              method: 'GET',
              url: '/api/memories/summaries',
              headers: { cookie: bobCookie },
            })
          ).json() as { summaries: unknown[] }
        ).summaries,
      ).toHaveLength(0)
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/api/memories/summaries/${s1Body.summary.id}/freeze`,
            headers: { cookie: bobCookie },
            payload: { frozen: true },
          })
        ).statusCode,
      ).toBe(404)
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: `/api/memories/summaries/${s1Body.summary.id}/freeze`,
            headers: { cookie: eveCookie },
            payload: { frozen: true },
          })
        ).statusCode,
      ).toBe(404)

      // Alice freezes v1
      const freezeRes = await app.inject({
        method: 'PUT',
        url: `/api/memories/summaries/${s1Body.summary.id}/freeze`,
        headers: { cookie: aliceCookie },
        payload: { frozen: true },
      })
      expect(freezeRes.statusCode).toBe(200)
      expect((freezeRes.json() as { summary: { frozen: boolean } }).summary.frozen).toBe(true)

      // Editing while frozen without unfreeze: true -> 409 Conflict
      const refusedRes = await app.inject({
        method: 'POST',
        url: '/api/memories/summaries',
        headers: { cookie: aliceCookie },
        payload: { content: 'Should be refused' },
      })
      expect(refusedRes.statusCode).toBe(409)

      // Editing with unfreeze: true -> 201, appends v2 preserving source range
      const s2 = await app.inject({
        method: 'POST',
        url: '/api/memories/summaries',
        headers: { cookie: aliceCookie },
        payload: { content: 'Updated summary after explicit unfreeze.', unfreeze: true },
      })
      expect(s2.statusCode).toBe(201)
      const s2Summary = (
        s2.json() as {
          summary: { version: number; sourceFromMessageId: string; sourceToMessageId: string }
        }
      ).summary
      expect(s2Summary.version).toBe(2)
      expect(s2Summary.sourceFromMessageId).toBe('m-1')
      expect(s2Summary.sourceToMessageId).toBe('m-10')

      // -----------------------------------------------------------------------
      // Slice 46: Saved assistants & safe import/export
      // -----------------------------------------------------------------------
      const privateAssistantRes = await app.inject({
        method: 'POST',
        url: '/api/assistants',
        headers: { cookie: aliceCookie },
        payload: {
          name: 'Release Helper',
          instructions: 'Help verify release checklists.',
          humanNotes: 'INTERNAL NOTE — never sent to model',
          isOrgShared: false,
          skills: ['release-check'],
          mcpServers: [
            {
              name: 'github',
              type: 'remote',
              url: 'https://mcp.example.com',
              headers: { Authorization: 'Bearer super-secret' },
              env: { GITHUB_TOKEN: 'ghp_secret' },
              tools: ['list_prs'],
            },
          ],
          extra: {
            customFlag: true,
            apiKey: 'should-be-stripped',
            secret: 'should-also-be-stripped',
            deviceId: 'dev-123',
            credentials: { user: 'a', pass: 'b' },
            tokens: { access: 'tok' },
          },
        },
      })
      expect(privateAssistantRes.statusCode).toBe(201)
      const privateAssistantId = (
        privateAssistantRes.json() as { assistant: { id: string } }
      ).assistant.id

      const sharedAssistantRes = await app.inject({
        method: 'POST',
        url: '/api/assistants',
        headers: { cookie: aliceCookie },
        payload: {
          name: 'Shared Support',
          instructions: 'Answer common questions.',
          isOrgShared: true,
        },
      })
      expect(sharedAssistantRes.statusCode).toBe(201)
      const sharedAssistantId = (
        sharedAssistantRes.json() as { assistant: { id: string } }
      ).assistant.id

      // Bob sees only shared assistant; cannot export or delete private assistant
      const bobList = (
        (
          await app.inject({
            method: 'GET',
            url: '/api/assistants',
            headers: { cookie: bobCookie },
          })
        ).json() as { assistants: Array<{ id: string }> }
      ).assistants
      expect(bobList.map((a) => a.id)).toEqual([sharedAssistantId])
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/assistants/${privateAssistantId}/export`,
            headers: { cookie: bobCookie },
          })
        ).statusCode,
      ).toBe(404)
      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: `/api/assistants/${privateAssistantId}`,
            headers: { cookie: bobCookie },
          })
        ).statusCode,
      ).toBe(404)
      // Bob can export shared assistant, but CANNOT delete it (owner-only)
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/assistants/${sharedAssistantId}/export`,
            headers: { cookie: bobCookie },
          })
        ).statusCode,
      ).toBe(200)
      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: `/api/assistants/${sharedAssistantId}`,
            headers: { cookie: bobCookie },
          })
        ).statusCode,
      ).toBe(404)

      // Export strips private fields recursively and preserves unknown non-private fields
      const exportRes = await app.inject({
        method: 'GET',
        url: `/api/assistants/${privateAssistantId}/export`,
        headers: { cookie: aliceCookie },
      })
      expect(exportRes.statusCode).toBe(200)
      const exported = (exportRes.json() as { bundle: Record<string, unknown> }).bundle
      expect(exported.name).toBe('Release Helper')
      expect(exported.customFlag).toBe(true)
      expect(exported).not.toHaveProperty('ownerUserId')
      expect(exported).not.toHaveProperty('deviceId')
      expect(exported).not.toHaveProperty('apiKey')
      expect(exported).not.toHaveProperty('secret')
      expect(exported).not.toHaveProperty('credentials')
      expect(exported).not.toHaveProperty('tokens')
      const exportedServers = exported.mcpServers as Array<Record<string, unknown>>
      expect(exportedServers[0]).not.toHaveProperty('headers')
      expect(exportedServers[0]).not.toHaveProperty('env')

      // Import preview strips private fields and excludes humanNotes from systemPrompt
      const previewRes = await app.inject({
        method: 'POST',
        url: '/api/assistants/import/preview',
        headers: { cookie: bobCookie },
        payload: {
          bundle: {
            version: 1,
            name: 'Imported Bot',
            instructions: 'Be helpful.',
            humanNotes: 'OPERATOR ONLY SECRET',
            apiKey: 'leaked-key',
          },
        },
      })
      expect(previewRes.statusCode).toBe(200)
      const preview = previewRes.json() as {
        ok: boolean
        systemPrompt: string
        strippedPrivateFields: string[]
      }
      expect(preview.ok).toBe(true)
      expect(preview.strippedPrivateFields).toContain('apiKey')
      expect(preview.systemPrompt).not.toContain('OPERATOR ONLY SECRET')

      // Owner can delete
      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: `/api/assistants/${privateAssistantId}`,
            headers: { cookie: aliceCookie },
          })
        ).statusCode,
      ).toBe(200)
    } finally {
      await app.close()
      await db.close()
    }
  })
})
