/**
 * Per-chat tool search & budgeting tests (Slice 31).
 */
import { describe, expect, it } from 'vitest'
import { searchAndBudgetTools } from '@overseeker/shared'
import { buildApp } from '../src/app.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

describe('searchAndBudgetTools (Slice 31)', () => {
  it('never leaks disabled or write-gated tools in readOnly mode, pins used tools, and refuses oversized tools', () => {
    const result = searchAndBudgetTools(
      [
        { name: 'outlook_list_emails', source: 'activepieces', access: 'read', description: 'List inbox emails' },
        { name: 'outlook_send_email', source: 'activepieces', access: 'write', description: 'Send email' },
        { name: 'disabled_get_secret', source: 'activepieces', access: 'read', enabled: false },
        { name: 'huge_schema_read', source: 'activepieces', access: 'read', schemaChars: 40_000 },
        { name: 'teams_search_messages', source: 'activepieces', access: 'read', description: 'Search Teams' },
      ],
      'email',
      {
        readOnly: true,
        servedWindowTokens: 8_000, // half = 4,000 est tokens -> huge_schema_read (~10,000) refused!
        previouslyUsedNames: ['teams_search_messages'],
      },
    )

    expect(result.oversized).toEqual(['huge_schema_read'])
    expect(result.matched.map((m) => m.name)).toEqual([
      'teams_search_messages', // pinned for prompt caching
      'outlook_list_emails',
    ])
    expect(result.matched.some((m) => m.name === 'outlook_send_email')).toBe(false)
    expect(result.matched.some((m) => m.name === 'disabled_get_secret')).toBe(false)
    expect(result.readOnly).toBe(true)
  })
})

describe('POST /api/conversations/:id/tools/search', () => {
  it('enforces creator-only access and Plan-mode read-only filtering', async () => {
    const prevReg = process.env[ALLOW_REGISTRATION_ENV]
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    resetRateLimits()
    const db = await createTestDb()
    const app = await buildApp(db)

    try {
      const ownerReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'ts-owner@example.com', password: 'password123456', name: 'Owner' },
      })
      const ownerCookie = cookieOf(ownerReg)
      const ownerBody = ownerReg.json() as { user: { id: string }; org: { id: string } }

      const addMember = await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        payload: { email: 'ts-other@example.com', password: 'password123456', name: 'Other', role: 'member' },
      })
      expect(addMember.statusCode).toBe(200)
      const otherLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'ts-other@example.com', password: 'password123456' },
      })
      const otherCookie = cookieOf(otherLogin)

      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        payload: { name: 'TS Box', kind: 'local' },
      })
      const deviceId = (devRes.json() as { id: string }).id

      const convRes = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        payload: { deviceId, harness: 'mock', title: 'Tool Search', planMode: true },
      })
      const convId = (convRes.json() as { id: string }).id

      // Seed owner's discovered Activepieces tools directly.
      const now = new Date().toISOString()
      await db.run(
        `INSERT INTO user_activepieces_connections (org_id, user_id, mcp_url, tools_json, created_at, updated_at)
         VALUES ($1, $2, 'http://127.0.0.1:8080/mcp', $3, $4, $4)`,
        [
          ownerBody.org.id,
          ownerBody.user.id,
          JSON.stringify([
            { name: 'outlook_list_emails', access: 'read', description: 'List inbox' },
            { name: 'outlook_send_email', access: 'write', description: 'Send email' },
          ]),
          now,
        ],
      )

      // Anonymous -> 401
      expect(
        (await app.inject({ method: 'POST', url: `/api/conversations/${convId}/tools/search`, payload: {} }))
          .statusCode,
      ).toBe(401)

      // Other user -> 404
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/conversations/${convId}/tools/search`,
            headers: { cookie: otherCookie },
            payload: { query: 'email' },
          })
        ).statusCode,
      ).toBe(404)

      // Owner in Plan mode: write tool NEVER leaks even if readOnly: false is requested!
      const ok = await app.inject({
        method: 'POST',
        url: `/api/conversations/${convId}/tools/search`,
        headers: { cookie: ownerCookie },
        payload: { query: 'email', readOnly: false },
      })
      expect(ok.statusCode).toBe(200)
      const body = ok.json() as { readOnly: boolean; matched: { name: string }[] }
      expect(body.readOnly).toBe(true)
      expect(body.matched.map((m) => m.name)).toEqual(['outlook_list_emails'])
    } finally {
      await app.close()
      await db.close()
      if (prevReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
      else process.env[ALLOW_REGISTRATION_ENV] = prevReg
    }
  })
})
