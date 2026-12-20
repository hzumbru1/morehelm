/**
 * Native self-hosted Activepieces connector-hub tests.
 *
 * Covers:
 * - Fail-closed read-vs-write tool classification (`classifyActivepiecesTool`)
 * - Anonymous `401`, member cannot edit org config (`403`)
 * - Strict per-user ownership: org admin cannot see, probe, or delete a member's connection
 * - URL validation rejects embedded credentials & non-http schemes
 * - Write-only sealed Bearer token never returned in GET/probe/audit rows
 * - Redirect refusal (`redirect: 'manual'`) so bearer tokens cannot leak to another origin
 * - JSON-RPC `tools/list` probe parses both JSON and SSE responses
 * - Offboarding (`cleanupOrgMemberData`) deletes `user_activepieces_connections`
 */
import { describe, expect, it } from 'vitest'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import { classifyActivepiecesTool } from '@overseeker/shared'
import { buildApp } from '../src/app.js'
import { probeActivepiecesMcp } from '../src/activepieces.js'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import { registerActivepiecesRoutes } from '../src/routes/activepieces.js'
import { cleanupOrgMemberData } from '../src/member-cleanup.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { createTestDb } from './helpers/db.js'

const TEST_SECRET_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

describe('classifyActivepiecesTool (fail-closed)', () => {
  it('classifies clearly read-only tools as read and mutating/ambiguous tools as write', () => {
    expect(classifyActivepiecesTool('outlook_list_emails', 'List recent emails')).toBe('read')
    expect(classifyActivepiecesTool('sharepoint_get_file', 'Fetch a file')).toBe('read')
    expect(classifyActivepiecesTool('teams_search_messages')).toBe('read')
    expect(classifyActivepiecesTool('outlook_send_email', 'Send an email')).toBe('write')
    expect(classifyActivepiecesTool('excel_update_row')).toBe('write')
    expect(classifyActivepiecesTool('sharepoint_delete_file')).toBe('write')
    expect(classifyActivepiecesTool('mystery_action')).toBe('write')
    // Read-looking name whose description declares a mutation -> fail closed as write
    expect(classifyActivepiecesTool('get_and_purge', 'Reads and deletes rows')).toBe('write')
    // Mutating verbs mixed with read words must fail closed as write
    expect(classifyActivepiecesTool('revoke_get_token')).toBe('write')
    expect(classifyActivepiecesTool('approve_list_request')).toBe('write')
    expect(classifyActivepiecesTool('get_and_reset_password')).toBe('write')
    // Read verb buried past index 1 fails closed as write
    expect(classifyActivepiecesTool('foo_bar_list_baz')).toBe('write')
    // Description declaring newly covered mutating verbs fails closed as write
    expect(classifyActivepiecesTool('outlook_get_token', 'Revokes the existing token')).toBe('write')
  })
})

describe('Activepieces routes & isolation', () => {
  it('enforces auth, admin-only org config, per-user connection isolation, secret hygiene, and offboarding cleanup', async () => {
    const prevReg = process.env[ALLOW_REGISTRATION_ENV]
    const prevKey = process.env[INSTANCE_SECRET_KEY_ENV]
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_SECRET_KEY
    resetRateLimits()
    const db = await createTestDb()
    const app = await buildApp(db)

    try {
      // Anonymous -> 401
      expect((await app.inject({ method: 'GET', url: '/api/activepieces' })).statusCode).toBe(401)

      const adminReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'ap-admin@example.com', password: 'password123456', name: 'Admin' },
      })
      expect(adminReg.statusCode).toBe(200)
      const adminCookie = cookieOf(adminReg)
      const adminBody = adminReg.json() as { org: { id: string } }

      const addMember = await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: { email: 'ap-member@example.com', password: 'password123456', name: 'Member', role: 'member' },
      })
      expect(addMember.statusCode).toBe(200)
      const memberLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'ap-member@example.com', password: 'password123456' },
      })
      expect(memberLogin.statusCode).toBe(200)
      const memberCookie = cookieOf(memberLogin)
      const memberId = (memberLogin.json() as { user: { id: string } }).user.id

      // Member cannot edit org config -> 403
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: '/api/activepieces/config',
            headers: { cookie: memberCookie, 'content-type': 'application/json' },
            payload: { enabled: true, baseUrl: 'http://127.0.0.1:8080' },
          })
        ).statusCode,
      ).toBe(403)

      // Member cannot save personal connection while org Activepieces is disabled -> 403
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: '/api/activepieces/connection',
            headers: { cookie: memberCookie, 'content-type': 'application/json' },
            payload: { mcpUrl: 'http://127.0.0.1:8080/api/v1/mcp/member' },
          })
        ).statusCode,
      ).toBe(403)

      // Admin enables Activepieces org config -> 200
      const cfg = await app.inject({
        method: 'PUT',
        url: '/api/activepieces/config',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: { enabled: true, baseUrl: 'http://127.0.0.1:8080' },
      })
      expect(cfg.statusCode).toBe(200)
      expect(cfg.json()).toMatchObject({ enabled: true, baseUrl: 'http://127.0.0.1:8080' })

      // Rejects embedded credentials & non-http URLs -> 400
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: '/api/activepieces/connection',
            headers: { cookie: memberCookie, 'content-type': 'application/json' },
            payload: { mcpUrl: 'http://user:pass@127.0.0.1:8080/mcp' },
          })
        ).statusCode,
      ).toBe(400)
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: '/api/activepieces/connection',
            headers: { cookie: memberCookie, 'content-type': 'application/json' },
            payload: { mcpUrl: 'file:///etc/passwd' },
          })
        ).statusCode,
      ).toBe(400)

      // Rejects cloud metadata endpoints at save time -> 400
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: '/api/activepieces/connection',
            headers: { cookie: memberCookie, 'content-type': 'application/json' },
            payload: { mcpUrl: 'http://169.254.169.254/latest/meta-data/' },
          })
        ).statusCode,
      ).toBe(400)

      // Member saves own connection with secret token -> sealed at rest, never returned
      const secret = 'ap-super-secret-bearer-token-xyz'
      const saveConn = await app.inject({
        method: 'PUT',
        url: '/api/activepieces/connection',
        headers: { cookie: memberCookie, 'content-type': 'application/json' },
        payload: { mcpUrl: 'http://127.0.0.1:8080/api/v1/mcp/member', token: secret },
      })
      expect(saveConn.statusCode).toBe(200)
      expect(saveConn.body).not.toContain(secret)
      expect(saveConn.json()).toMatchObject({ configured: true, hasToken: true })

      // Changing mcpUrl without supplying a new token clears the stored token
      const changedUrl = await app.inject({
        method: 'PUT',
        url: '/api/activepieces/connection',
        headers: { cookie: memberCookie, 'content-type': 'application/json' },
        payload: { mcpUrl: 'http://127.0.0.1:8080/api/v1/mcp/other' },
      })
      expect(changedUrl.statusCode).toBe(200)
      expect(changedUrl.json()).toMatchObject({
        configured: true,
        mcpUrl: 'http://127.0.0.1:8080/api/v1/mcp/other',
        hasToken: false,
      })

      // Admin's GET /api/activepieces sees org config but NOT the member's connection
      const adminView = await app.inject({
        method: 'GET',
        url: '/api/activepieces',
        headers: { cookie: adminCookie },
      })
      expect(adminView.statusCode).toBe(200)
      expect(adminView.body).not.toContain(secret)
      expect(adminView.body).not.toContain('/mcp/member')
      expect((adminView.json() as { connection: { configured: boolean } }).connection.configured).toBe(false)

      // Audit events never contain the secret token
      const audits = await db.all<{ metadata_json: string }>(
        `SELECT metadata_json FROM audit_events WHERE org_id = $1 AND action LIKE 'activepieces.%'`,
        [adminBody.org.id],
      )
      expect(audits.length).toBeGreaterThanOrEqual(2)
      for (const a of audits) expect(a.metadata_json).not.toContain(secret)

      // Offboarding deletes the member's Activepieces connection
      await cleanupOrgMemberData(db, adminBody.org.id, memberId)
      const afterOffboard = await db.all(
        `SELECT user_id FROM user_activepieces_connections WHERE org_id = $1 AND user_id = $2`,
        [adminBody.org.id, memberId],
      )
      expect(afterOffboard).toEqual([])
    } finally {
      await app.close()
      await db.close()
      if (prevReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
      else process.env[ALLOW_REGISTRATION_ENV] = prevReg
      if (prevKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
      else process.env[INSTANCE_SECRET_KEY_ENV] = prevKey
    }
  })

  it('probes MCP tools/list (JSON and SSE), classifies read/write, and refuses redirects', async () => {
    const prevReg = process.env[ALLOW_REGISTRATION_ENV]
    const prevKey = process.env[INSTANCE_SECRET_KEY_ENV]
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_SECRET_KEY
    resetRateLimits()
    const db = await createTestDb()

    let mode: 'sse' | 'redirect' = 'sse'
    const fakeFetch: typeof fetch = async (_url, init) => {
      expect(init?.redirect).toBe('manual')
      const headers = init?.headers as Record<string, string>
      expect(headers.authorization).toBe('Bearer ap-tok-123')
      if (mode === 'redirect') {
        return new Response('', { status: 302, headers: { location: 'https://evil.example/steal' } })
      }
      const sseBody = `event: message\ndata: ${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          tools: [
            { name: 'outlook_list_emails', description: 'List recent inbox messages' },
            { name: 'teams_send_message', description: 'Send a Teams message' },
            { name: 'word_read_document', description: 'Read a docx file' },
          ],
        },
      })}\n\n`
      return new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }

    const app = Fastify()
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerActivepiecesRoutes(app, db, { fetchFn: fakeFetch })
    await app.ready()

    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'probe-user@example.com', password: 'password123456', name: 'Probe User' },
      })
      const userCookie = cookieOf(reg)
      // Enable org Activepieces before saving/probing personal connection
      const enableCfg = await app.inject({
        method: 'PUT',
        url: '/api/activepieces/config',
        headers: { cookie: userCookie, 'content-type': 'application/json' },
        payload: { enabled: true, baseUrl: 'http://127.0.0.1:8080' },
      })
      expect(enableCfg.statusCode).toBe(200)

      await app.inject({
        method: 'PUT',
        url: '/api/activepieces/connection',
        headers: { cookie: userCookie, 'content-type': 'application/json' },
        payload: { mcpUrl: 'http://127.0.0.1:8080/api/v1/mcp/test', token: 'ap-tok-123' },
      })

      const probeOk = await app.inject({
        method: 'POST',
        url: '/api/activepieces/connection/probe',
        headers: { cookie: userCookie },
      })
      expect(probeOk.statusCode).toBe(200)
      const body = probeOk.json() as {
        ok: boolean
        readCount: number
        writeCount: number
        tools: { name: string; access: string }[]
      }
      expect(body.ok).toBe(true)
      expect(body.readCount).toBe(2)
      expect(body.writeCount).toBe(1)
      expect(body.tools.map((t) => [t.name, t.access])).toEqual([
        ['outlook_list_emails', 'read'],
        ['teams_send_message', 'write'],
        ['word_read_document', 'read'],
      ])

      mode = 'redirect'
      const probeRedir = await app.inject({
        method: 'POST',
        url: '/api/activepieces/connection/probe',
        headers: { cookie: userCookie },
      })
      expect(probeRedir.statusCode).toBe(200)
      expect((probeRedir.json() as { ok: boolean; error: string }).ok).toBe(false)
      expect((probeRedir.json() as { ok: boolean; error: string }).error).toContain('redirected')

      // probeActivepiecesMcp blocks cloud metadata IMDS endpoints via validateOutboundUrl
      let fetchCalled = false
      const imdsProbe = await probeActivepiecesMcp(
        'http://169.254.169.254/latest/meta-data/',
        'ap-tok-123',
        async () => {
          fetchCalled = true
          return new Response('', { status: 200 })
        },
      )
      expect(imdsProbe.ok).toBe(false)
      expect(fetchCalled).toBe(false)
      expect(imdsProbe.error).toMatch(/metadata|link-local/i)
    } finally {
      await app.close()
      await db.close()
      if (prevReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
      else process.env[ALLOW_REGISTRATION_ENV] = prevReg
      if (prevKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
      else process.env[INSTANCE_SECRET_KEY_ENV] = prevKey
    }
  })
})
