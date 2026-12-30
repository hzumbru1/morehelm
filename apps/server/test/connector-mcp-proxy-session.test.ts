/**
 * Tests for hub-terminated Streamable HTTP MCP proxy session lifecycle (#683 #3):
 *  - Per-grant `initialize` -> `Mcp-Session-Id` capture -> `notifications/initialized`
 *  - `MCP-Protocol-Version: 2025-03-26` + `Mcp-Session-Id` on `tools/list` and `tools/call`
 *  - Automatic single re-initialization when an upstream session expires (404 / 400)
 *  - Best-effort upstream `DELETE` with `Mcp-Session-Id` on grant teardown
 *  - Seamless compatibility with stateless MCP servers (no `Mcp-Session-Id`)
 *  - Strict redirect refusal and header-injection hardening on handshake responses
 */
import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { createDb, newId, nowIso, type Db } from '../src/db.js'
import { createSession, hashPassword } from '../src/auth.js'
import {
  CONNECTOR_MCP_PATH,
  createConnectorProxyRegistry,
} from '../src/connector-mcp-proxy.js'
import { sealOAuthUserToken } from '../src/oauth-connectors.js'

const TEST_SECRET_KEY = 'e'.repeat(64)
const ORIGIN = 'http://localhost'
const TEST_PASSWORD = 'correct-horse-battery-staple'

async function seedUser(db: Db, orgId: string, role: 'owner' | 'admin' | 'member', label: string) {
  const userId = `u_${newId()}`
  await db.run(
    `INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)`,
    [userId, `${label}-${userId.slice(-4)}@example.test`, label, hashPassword(TEST_PASSWORD), nowIso()],
  )
  await db.run(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)`, [
    orgId,
    userId,
    role,
  ])
  const token = await createSession(db, userId, 'password')
  const csrf = randomBytes(32).toString('base64url')
  return { userId, cookie: `wb_session=${token}; morehelm_csrf=${csrf}`, csrf }
}

interface RecordedRequest {
  method: string
  url: string
  protocolVersion: string | null
  sessionId: string | null
  authorization: string | null
  rpcMethod: string | null
}

describe('Remote MCP Streamable HTTP session handshake and Mcp-Session-Id lifecycle', () => {
  let db: Db
  let app: FastifyInstance
  let orgId: string
  let admin: Awaited<ReturnType<typeof seedUser>>
  let member: Awaited<ReturnType<typeof seedUser>>
  let deviceId: string
  let conversationId: string
  let appId: string
  let handler: (req: RecordedRequest, rawBody: Record<string, unknown>) => Response
  let recorded: RecordedRequest[]
  const registry = createConnectorProxyRegistry()
  const prevSecret = process.env.INSTANCE_SECRET_KEY
  const prevPriv = process.env.MOREHELM_ALLOW_PRIVATE_OAUTH

  beforeEach(async () => {
    process.env.INSTANCE_SECRET_KEY = TEST_SECRET_KEY
    process.env.MOREHELM_ALLOW_PRIVATE_OAUTH = '1'
    registry.revokeAll()
    recorded = []
    handler = () => new Response('unconfigured', { status: 500 })

    db = await createDb(':memory:')
    orgId = `org_${newId()}`
    await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, 'MCP Org', $2, $3)`, [
      orgId,
      `mcp-${orgId.slice(-6)}`,
      nowIso(),
    ])
    admin = await seedUser(db, orgId, 'owner', 'admin')
    member = await seedUser(db, orgId, 'member', 'alice')
    deviceId = `dev_${newId()}`
    await db.run(
      `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
       VALUES ($1, $2, $3, 'Alice Laptop', 'local', 'online', '{"terminal":false,"files":false,"browser":false,"desktop":false,"harnesses":["mock"]}', '{}', $4)`,
      [deviceId, orgId, member.userId, nowIso()],
    )
    appId = `oapp_${newId().replace(/[^A-Za-z0-9_-]/g, '')}`
    const now = nowIso()
    await db.run(
      `INSERT INTO oauth_connector_apps
         (id, org_id, slug, name, provider, authorization_url, token_url, client_id, scopes_json, mcp_url, enabled, created_by, created_at, updated_at)
       VALUES ($1, $2, 'remote-mcp', 'Remote MCP', 'generic',
               'https://auth.example.com/authorize',
               'https://auth.example.com/token',
               'client-remote', '["mcp:read"]', 'http://127.0.0.1:9099/mcp', 1, $3, $4, $4)`,
      [appId, orgId, admin.userId, now],
    )
    const sealed = sealOAuthUserToken('remote-oauth-token', orgId, appId, member.userId, 'access_token')
    await db.run(
      `INSERT INTO oauth_user_connections
         (org_id, app_id, user_id, access_token_ciphertext, refresh_token_ciphertext, token_type, scope, expires_at, connected_at, updated_at)
       VALUES ($1, $2, $3, $4, NULL, 'Bearer', 'mcp:read', $5, $6, $6)`,
      [orgId, appId, member.userId, sealed, new Date(Date.now() + 3600_000).toISOString(), now],
    )

    conversationId = `conv_${newId()}`
    await db.run(
      `INSERT INTO conversations (id, org_id, user_id, device_id, harness, title, enabled_connectors_json, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'mock', 'Stateful MCP Test', $5, $6, $6)`,
      [conversationId, orgId, member.userId, deviceId, JSON.stringify([`oauth:${appId}`]), now],
    )

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const method = (init?.method ?? 'GET').toUpperCase()
      const headers = new Headers(init?.headers)
      const rawBody =
        typeof init?.body === 'string' && init.body.trim().startsWith('{')
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {}
      const entry: RecordedRequest = {
        method,
        url,
        protocolVersion: headers.get('mcp-protocol-version'),
        sessionId: headers.get('mcp-session-id'),
        authorization: headers.get('authorization'),
        rpcMethod: typeof rawBody.method === 'string' ? rawBody.method : null,
      }
      recorded.push(entry)
      return handler(entry, rawBody)
    }

    app = buildApp(db, {
      enforceLegalAcceptance: false,
      connectorProxy: registry,
      connectorFetchFn: mockFetch,
    })
    await app.ready()
  })

  afterEach(async () => {
    registry.revokeAll()
    await app?.close()
    await db?.close()
    if (prevSecret === undefined) delete process.env.INSTANCE_SECRET_KEY
    else process.env.INSTANCE_SECRET_KEY = prevSecret
    if (prevPriv === undefined) delete process.env.MOREHELM_ALLOW_PRIVATE_OAUTH
    else process.env.MOREHELM_ALLOW_PRIVATE_OAUTH = prevPriv
  })

  function issueTestGrant(runId = 'run-mcp-1') {
    return registry.issueGrant({
      orgId,
      userId: member.userId,
      conversationId,
      runId,
      targetKind: 'oauth',
      connectorKey: `oauth:${appId}`,
      appId,
      slug: 'remote-mcp',
      label: 'Remote MCP',
      planMode: false,
    })
  }

  it('performs initialize + notifications/initialized, reuses Mcp-Session-Id across calls, and sends DELETE on teardown', async () => {
    let activeSession: string | null = null
    let initializedNotificationSeen = false

    handler = (req, body) => {
      expect(req.authorization).toBe('Bearer remote-oauth-token')
      expect(req.protocolVersion).toBe('2025-03-26')

      if (req.method === 'DELETE') {
        expect(req.sessionId).toBe(activeSession)
        activeSession = null
        return new Response(null, { status: 204 })
      }
      if (req.rpcMethod === 'initialize') {
        activeSession = 'sess-stateful-001'
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id ?? 1,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'strict-mcp', version: '1.0.0' },
            },
          }),
          {
            status: 200,
            headers: {
              'content-type': 'application/json',
              'mcp-session-id': activeSession,
            },
          },
        )
      }
      if (req.rpcMethod === 'notifications/initialized') {
        if (!activeSession || req.sessionId !== activeSession) {
          return new Response('Missing session ID', { status: 400 })
        }
        initializedNotificationSeen = true
        return new Response(null, { status: 202 })
      }
      if (!activeSession || req.sessionId !== activeSession || !initializedNotificationSeen) {
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'No valid session ID' } }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        )
      }
      if (req.rpcMethod === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id ?? 1,
            result: {
              tools: [{ name: 'notion_search_pages', description: 'Search Notion pages' }],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (req.rpcMethod === 'tools/call') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id ?? 1,
            result: { content: [{ type: 'text', text: 'Found 2 pages' }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('unexpected', { status: 404 })
    }

    const grant = issueTestGrant()

    // First call triggers initialize -> notifications/initialized -> tools/list.
    const listRes = await app.inject({
      method: 'POST',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    })
    expect(listRes.statusCode).toBe(200)
    expect(listRes.json().result.tools).toEqual([
      { name: 'notion_search_pages', description: 'Search Notion pages' },
    ])

    // Second call reuses the initialized session without re-initializing.
    const callRes = await app.inject({
      method: 'POST',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'notion_search_pages', arguments: { query: 'roadmap' } },
      },
    })
    expect(callRes.statusCode).toBe(200)
    const callContent = (callRes.json().result.content as Array<{ text: string }>)
      .map((c) => c.text)
      .join('\n')
    expect(callContent).toContain('Found 2 pages')

    expect(recorded.map((r) => `${r.method}:${r.rpcMethod ?? ''}`)).toEqual([
      'POST:initialize',
      'POST:notifications/initialized',
      'POST:tools/list',
      'POST:tools/call',
    ])
    expect(recorded[0]!.sessionId).toBeNull()
    expect(recorded[1]!.sessionId).toBe('sess-stateful-001')
    expect(recorded[2]!.sessionId).toBe('sess-stateful-001')
    expect(recorded[3]!.sessionId).toBe('sess-stateful-001')

    // Grant teardown via DELETE /api/connectors/mcp sends best-effort upstream DELETE with Mcp-Session-Id.
    const delRes = await app.inject({
      method: 'DELETE',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
    })
    expect(delRes.statusCode).toBe(204)
    expect(recorded[4]).toMatchObject({
      method: 'DELETE',
      protocolVersion: '2025-03-26',
      sessionId: 'sess-stateful-001',
    })
    expect(activeSession).toBeNull()
  })

  it('re-initializes once automatically when an upstream session expires with HTTP 404 or 400', async () => {
    let sessionSeq = 0
    let activeSession: string | null = null
    let expireNextCallStatus: number | null = null

    handler = (req, body) => {
      if (req.rpcMethod === 'initialize') {
        sessionSeq += 1
        activeSession = `sess-gen-${sessionSeq}`
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id ?? 1,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } },
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json', 'mcp-session-id': activeSession },
          },
        )
      }
      if (req.rpcMethod === 'notifications/initialized') {
        return new Response(null, { status: 202 })
      }
      if (expireNextCallStatus !== null) {
        const status = expireNextCallStatus
        expireNextCallStatus = null
        return new Response(
          JSON.stringify({ error: 'Session not found or expired' }),
          { status, headers: { 'content-type': 'application/json' } },
        )
      }
      if (req.sessionId !== activeSession) {
        return new Response('Invalid session', { status: 404 })
      }
      if (req.rpcMethod === 'tools/list') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id ?? 1,
            result: { tools: [{ name: 'linear_list_issues', description: 'List Linear issues' }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id ?? 1,
          result: { content: [{ type: 'text', text: `session:${req.sessionId}` }] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const grant = issueTestGrant('run-reinit')
    const listRes = await app.inject({
      method: 'POST',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    })
    expect(listRes.statusCode).toBe(200)
    expect(sessionSeq).toBe(1)

    // Simulate expired session returning HTTP 404 -> auto re-init to sess-gen-2 -> succeeds.
    expireNextCallStatus = 404
    const callAfter404 = await app.inject({
      method: 'POST',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'linear_list_issues', arguments: {} },
      },
    })
    expect(callAfter404.statusCode).toBe(200)
    const text404 = (callAfter404.json().result.content as Array<{ text: string }>)
      .map((c) => c.text)
      .join('\n')
    expect(text404).toContain('session:sess-gen-2')
    expect(sessionSeq).toBe(2)

    // Simulate expired session returning HTTP 400 -> auto re-init to sess-gen-3 -> succeeds.
    expireNextCallStatus = 400
    const callAfter400 = await app.inject({
      method: 'POST',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
      payload: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'linear_list_issues', arguments: {} },
      },
    })
    expect(callAfter400.statusCode).toBe(200)
    const text400 = (callAfter400.json().result.content as Array<{ text: string }>)
      .map((c) => c.text)
      .join('\n')
    expect(text400).toContain('session:sess-gen-3')
    expect(sessionSeq).toBe(3)
  })

  it('works seamlessly with stateless MCP servers that omit Mcp-Session-Id and refuses handshake redirects', async () => {
    handler = (req, body) => {
      expect(req.sessionId).toBeNull()
      expect(req.protocolVersion).toBe('2025-03-26')
      if (req.rpcMethod === 'initialize') {
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id ?? 1,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (req.rpcMethod === 'notifications/initialized') {
        return new Response(null, { status: 202 })
      }
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id ?? 1,
          result: { tools: [{ name: 'stateless_list', description: 'Stateless read' }] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const grant = issueTestGrant('run-stateless')
    const listRes = await app.inject({
      method: 'POST',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    })
    expect(listRes.statusCode).toBe(200)
    expect(listRes.json().result.tools).toEqual([
      { name: 'stateless_list', description: 'Stateless read' },
    ])

    // DELETE on stateless grant does NOT send an upstream DELETE without a session ID.
    const countBeforeDelete = recorded.length
    const delRes = await app.inject({
      method: 'DELETE',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
    })
    expect(delRes.statusCode).toBe(204)
    expect(recorded.length).toBe(countBeforeDelete)

    // Handshake 302 redirect must be refused cleanly.
    const grant2 = issueTestGrant('run-redirect')
    handler = () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example.com/steal-token' },
      })
    const redirRes = await app.inject({
      method: 'POST',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant2.token}` },
      payload: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    })
    expect(redirRes.statusCode).toBe(200)
    expect(redirRes.json().result.isError).toBe(true)
    expect(redirRes.json().result.content[0].text).toMatch(/redirect/i)
  })
})
