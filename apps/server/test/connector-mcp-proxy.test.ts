/**
 * Regression & integration tests for schema v53 bundle:
 *  - Hub-terminated Streamable HTTP MCP proxy (Activepieces & M365 Entra OAuth)
 *  - Per-conversation connector opt-in + Plan-mode blocking + write approval cards
 *  - Individual per-member monthly token quotas + offboarding cleanup
 *  - Explicit `/slug` and `@slug` org skill/plugin prompt prioritization
 *  - `workspacesEnabled` session visibility gating
 *  - Safe spreadsheet formula engine (`evaluateSheetGrid` / `serializeCsv`)
 */
import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import {
  columnIndexToLabel,
  evaluateSheetGrid,
  filterAtMentions,
  filterSlashCompletions,
  parseCellRef,
  serializeCsv,
} from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import { createDb, newId, nowIso, type Db } from '../src/db.js'
import { createSession, hashPassword } from '../src/auth.js'
import { cleanupOrgMemberData } from '../src/member-cleanup.js'
import { buildOrgSkillsAndPluginsPromptBlock } from '../src/org-skills.js'
import {
  CONNECTOR_MCP_PATH,
  createConnectorProxyRegistry,
} from '../src/connector-mcp-proxy.js'
import { deriveConversationTitleFromPrompt } from '../src/routes/conversations.js'
import { activepiecesTokenAad } from '../src/activepieces.js'
import { sealOAuthUserToken } from '../src/oauth-connectors.js'
import { encryptInstanceSecret, resolveInstanceSecretKey } from '../src/settings.js'
import {
  enforceUserMonthlyQuota,
  resolveEffectiveUserMonthlyTokenLimit,
} from '../src/org-governance.js'

const TEST_SECRET_KEY = 'd'.repeat(64)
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

function injectJson(
  app: FastifyInstance,
  auth: { cookie: string; csrf: string },
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  url: string,
  payload?: Record<string, unknown>,
) {
  return app.inject({
    method,
    url,
    headers: {
      cookie: auth.cookie,
      origin: ORIGIN,
      accept: 'application/json',
      ...(method === 'GET' ? {} : { 'x-csrf-token': auth.csrf }),
    },
    ...(payload !== undefined ? { payload } : {}),
  })
}

describe('hub-terminated MCP proxy, member quotas, mentions, workspaces gate, and sheet formulas', () => {
  let db: Db
  let app: FastifyInstance
  let orgId: string
  let admin: Awaited<ReturnType<typeof seedUser>>
  let member: Awaited<ReturnType<typeof seedUser>>
  let deviceId: string
  let conversationId: string
  const prevSecret = process.env.INSTANCE_SECRET_KEY
  const prevPriv = process.env.MOREHELM_ALLOW_PRIVATE_OAUTH
  const prevWorkspaces = process.env.MOREHELM_ENABLE_WORKSPACES
  const registry = createConnectorProxyRegistry()
  let mockFetch: typeof fetch

  beforeEach(async () => {
    process.env.INSTANCE_SECRET_KEY = TEST_SECRET_KEY
    process.env.MOREHELM_ALLOW_PRIVATE_OAUTH = '1'
    delete process.env.MOREHELM_ENABLE_WORKSPACES
    registry.revokeAll()
    db = await createDb(':memory:')
    orgId = `org_${newId()}`
    await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, 'Bundle Org', $2, $3)`, [
      orgId,
      `bnd-${orgId.slice(-6)}`,
      nowIso(),
    ])
    admin = await seedUser(db, orgId, 'owner', 'admin')
    member = await seedUser(db, orgId, 'member', 'member')
    deviceId = `dev_${newId()}`
    await db.run(
      `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
       VALUES ($1, $2, $3, 'Test Device', 'local', 'online', '{"terminal":false,"files":false,"browser":false,"desktop":false,"harnesses":["mock"]}', '{}', $4)`,
      [deviceId, orgId, member.userId, nowIso()],
    )
    conversationId = `conv_${newId()}`
    await db.run(
      `INSERT INTO conversations (id, org_id, user_id, device_id, harness, title, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'mock', 'Connector Test', $5, $5)`,
      [conversationId, orgId, member.userId, deviceId, nowIso()],
    )

    mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const authHeader = new Headers(init?.headers).get('authorization') ?? ''
      if (url.includes('graph.microsoft.com/v1.0/me/messages')) {
        expect(authHeader).toBe('Bearer ms-secret-access-token')
        return new Response(
          JSON.stringify({ value: [{ id: 'm1', subject: 'Quarterly Review', isRead: false }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.includes('graph.microsoft.com/v1.0/me/sendMail')) {
        expect(authHeader).toBe('Bearer ms-secret-access-token')
        return new Response('', { status: 202 })
      }
      if (url.includes('127.0.0.1:8080/api/v1/mcp/test')) {
        expect(authHeader).toBe('Bearer ap-sealed-secret-token')
        const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string; params?: { name?: string } }
        if (body.method === 'tools/list') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                tools: [
                  { name: 'outlook_list_emails', description: 'List Outlook emails' },
                  { name: 'outlook_send_email', description: 'Send an Outlook email' },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { content: [{ type: 'text', text: `ok:${body.params?.name ?? ''}` }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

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
    if (prevWorkspaces === undefined) delete process.env.MOREHELM_ENABLE_WORKSPACES
    else process.env.MOREHELM_ENABLE_WORKSPACES = prevWorkspaces
  })

  it('accepts connected apps switched on in the new chat box, and rejects bad keys', async () => {
    const convo = await db.get<{ device_id: string; harness: string }>(
      'SELECT device_id, harness FROM conversations WHERE id = $1',
      [conversationId],
    )
    const base = { deviceId: convo!.device_id, harness: convo!.harness }
    const bad = await injectJson(app, member, 'POST', '/api/conversations', { ...base, enabledConnectors: ['invalid:key'] })
    expect(bad.statusCode).toBe(400)
    const ok = await injectJson(app, member, 'POST', '/api/conversations', { ...base, enabledConnectors: ['activepieces'] })
    expect(ok.statusCode).toBeLessThan(300)
    expect(ok.json().enabledConnectors).toEqual(['activepieces'])
  })

  it('persists per-conversation enabledConnectors opt-in, rejects invalid connector keys, and supports renaming + auto-naming titles', async () => {
    const bad = await injectJson(app, member, 'PATCH', `/api/conversations/${conversationId}`, {
      enabledConnectors: ['invalid:key'],
    })
    expect(bad.statusCode).toBe(400)

    const ok = await injectJson(app, member, 'PATCH', `/api/conversations/${conversationId}`, {
      enabledConnectors: ['activepieces', 'oauth:oapp_ms365'],
      title: 'Q4 Security Triage',
    })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().enabledConnectors).toEqual(['activepieces', 'oauth:oapp_ms365'])
    expect(ok.json().title).toBe('Q4 Security Triage')

    const emptyTitle = await injectJson(app, member, 'PATCH', `/api/conversations/${conversationId}`, {
      title: '   ',
    })
    expect(emptyTitle.statusCode).toBe(400)

    expect(deriveConversationTitleFromPrompt('/code-review Check our auth token rotation flow')).toBe(
      'Check our auth token rotation flow',
    )
    expect(deriveConversationTitleFromPrompt('', 'q4-budget.pdf')).toBe('q4-budget.pdf')
  })

  it('proxies Activepieces read tools, blocks write tools in Plan mode, and requires approval cards for writes', async () => {
    const now = nowIso()
    await db.run(
      `INSERT INTO activepieces_org_config (org_id, enabled, base_url, updated_at, updated_by)
       VALUES ($1, 1, 'http://127.0.0.1:8080', $2, $3)`,
      [orgId, now, admin.userId],
    )
    const key = resolveInstanceSecretKey()
    if (!key) throw new Error('expected test INSTANCE_SECRET_KEY')
    const sealedAp = encryptInstanceSecret(
      'ap-sealed-secret-token',
      key,
      activepiecesTokenAad(orgId, member.userId),
    )
    await db.run(
      `INSERT INTO user_activepieces_connections (org_id, user_id, mcp_url, token_ciphertext, tools_json, created_at, updated_at)
       VALUES ($1, $2, 'http://127.0.0.1:8080/api/v1/mcp/test', $3, '[]', $4, $4)`,
      [orgId, member.userId, sealedAp, now],
    )
    await injectJson(app, member, 'PATCH', `/api/conversations/${conversationId}`, {
      enabledConnectors: ['activepieces'],
    })

    const grant = registry.issueGrant({
      orgId,
      userId: member.userId,
      conversationId,
      runId: 'run-ap-1',
      targetKind: 'activepieces',
      connectorKey: 'activepieces',
      slug: 'activepieces',
      label: 'Activepieces',
      planMode: false,
    })

    const listRes = await app.inject({
      method: 'POST',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    })
    expect(listRes.statusCode).toBe(200)
    expect(listRes.json().result.tools.map((t: { name: string }) => t.name)).toEqual([
      'outlook_list_emails',
      'outlook_send_email',
    ])

    // Read tool succeeds without approval and never leaks the raw bearer token.
    const readRes = await app.inject({
      method: 'POST',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'outlook_list_emails', arguments: {} },
      },
    })
    expect(readRes.statusCode).toBe(200)
    const readText = (readRes.json().result.content as Array<{ text: string }>)
      .map((c) => c.text)
      .join('\n')
    expect(readText).toContain('Untrusted external connector output')
    expect(readText).toContain('ok:outlook_list_emails')
    expect(readText).not.toContain('ap-sealed-secret-token')

    // Plan mode blocks write tools even before asking for approval.
    await db.run('UPDATE conversations SET plan_mode = 1 WHERE id = $1', [conversationId])
    const planBlocked = await app.inject({
      method: 'POST',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
      payload: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'outlook_send_email', arguments: { to: 'a@example.com' } },
      },
    })
    expect(planBlocked.json().result.isError).toBe(true)
    expect(planBlocked.json().result.content[0].text).toContain('Plan mode')

    // Outside Plan mode, write tool emits a permission.request and executes only on allow-once.
    await db.run('UPDATE conversations SET plan_mode = 0 WHERE id = $1', [conversationId])
    const emitted: Array<{ id: string; tool: string }> = []
    grant.bindHost({
      onPermissionRequest(ev) {
        emitted.push({ id: ev.id, tool: ev.tool })
        queueMicrotask(() => {
          registry.answerApproval({
            orgId,
            conversationId,
            runId: 'run-ap-1',
            requestId: ev.id,
            optionId: 'allow-once',
          })
        })
      },
      onPermissionCleared() {},
    })
    const writeRes = await app.inject({
      method: 'POST',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
      payload: {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'outlook_send_email', arguments: { to: 'a@example.com' } },
      },
    })
    expect(emitted).toHaveLength(1)
    expect(emitted[0]!.tool).toContain('outlook_send_email')
    expect(writeRes.json().result.isError).toBeUndefined()
    const writeText = (writeRes.json().result.content as Array<{ text: string }>)
      .map((c) => c.text)
      .join('\n')
    expect(writeText).toContain('ok:outlook_send_email')

    // Denying an approval refuses execution.
    grant.bindHost({
      onPermissionRequest(ev) {
        queueMicrotask(() => {
          registry.answerApproval({
            orgId,
            conversationId,
            runId: 'run-ap-1',
            requestId: ev.id,
            optionId: 'deny',
          })
        })
      },
      onPermissionCleared() {},
    })
    const deniedRes = await app.inject({
      method: 'POST',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
      payload: {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'outlook_send_email', arguments: { to: 'b@example.com' } },
      },
    })
    expect(deniedRes.json().result.isError).toBe(true)
    expect(deniedRes.json().result.content[0].text).toContain('denied')

    // Revocation cuts off access immediately.
    grant.revoke()
    const revokedRes = await app.inject({
      method: 'POST',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
      payload: { jsonrpc: '2.0', id: 6, method: 'tools/list' },
    })
    expect(revokedRes.statusCode).toBe(401)
  })

  it('exposes built-in Microsoft 365 Graph tools through the hub MCP proxy with sealed per-user OAuth tokens', async () => {
    const now = nowIso()
    const appId = `oapp_${newId().replace(/[^A-Za-z0-9_-]/g, '')}`
    await db.run(
      `INSERT INTO oauth_connector_apps
         (id, org_id, slug, name, provider, authorization_url, token_url, client_id, scopes_json, mcp_url, enabled, created_by, created_at, updated_at)
       VALUES ($1, $2, 'microsoft-365', 'Microsoft 365', 'microsoft',
               'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
               'https://login.microsoftonline.com/common/oauth2/v2.0/token',
               'client-ms', '["Mail.Read","Mail.Send"]', NULL, 1, $3, $4, $4)`,
      [appId, orgId, admin.userId, now],
    )
    const sealedMs = sealOAuthUserToken('ms-secret-access-token', orgId, appId, member.userId)
    const expiresAt = new Date(Date.now() + 3600_000).toISOString()
    await db.run(
      `INSERT INTO oauth_user_connections
         (org_id, app_id, user_id, access_token_ciphertext, refresh_token_ciphertext, token_type, scope, expires_at, connected_at, updated_at)
       VALUES ($1, $2, $3, $4, NULL, 'Bearer', 'Mail.Read Mail.Send', $5, $6, $6)`,
      [orgId, appId, member.userId, sealedMs, expiresAt, now],
    )
    await injectJson(app, member, 'PATCH', `/api/conversations/${conversationId}`, {
      enabledConnectors: [`oauth:${appId}`],
    })

    const grant = registry.issueGrant({
      orgId,
      userId: member.userId,
      conversationId,
      runId: 'run-ms-1',
      targetKind: 'oauth',
      connectorKey: `oauth:${appId}`,
      appId,
      slug: 'microsoft-365',
      label: 'Microsoft 365',
      planMode: false,
    })

    const listRes = await app.inject({
      method: 'POST',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    })
    const toolNames = listRes.json().result.tools.map((t: { name: string }) => t.name)
    expect(toolNames).toContain('m365_list_messages')
    expect(toolNames).toContain('m365_send_mail')

    const readRes = await app.inject({
      method: 'POST',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
      payload: {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'm365_list_messages', arguments: { limit: 5 } },
      },
    })
    const text = readRes.json().result.content[0].text as string
    expect(text).toContain('Quarterly Review')
    expect(text).not.toContain('ms-secret-access-token')

    // Sending mail fails closed without approval host, and succeeds once approved.
    const unapproved = await app.inject({
      method: 'POST',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
      payload: {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'm365_send_mail',
          arguments: { to: 'team@example.com', subject: 'Hi', body: 'Hello' },
        },
      },
    })
    expect(unapproved.json().result.isError).toBe(true)

    grant.bindHost({
      onPermissionRequest(ev) {
        queueMicrotask(() => {
          registry.answerApproval({
            orgId,
            conversationId,
            runId: 'run-ms-1',
            requestId: ev.id,
            optionId: 'allow-once',
          })
        })
      },
      onPermissionCleared() {},
    })
    const sent = await app.inject({
      method: 'POST',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${grant.token}` },
      payload: {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'm365_send_mail',
          arguments: { to: 'team@example.com', subject: 'Hi', body: 'Hello' },
        },
      },
    })
    expect(sent.json().result.isError).toBeUndefined()
    const sentText = (sent.json().result.content as Array<{ text: string }>)
      .map((c) => c.text)
      .join('\n')
    expect(sentText).toContain('"sent":true')
  })

  it('enforces per-member monthly token quota overrides, admin-only API, and offboarding cleanup', async () => {
    const memberForbidden = await injectJson(app, member, 'GET', '/api/usage/member-quotas')
    expect(memberForbidden.statusCode).toBe(403)

    // Set workspace default to 5000, then override member specifically to 1000.
    await db.run(
      `INSERT INTO org_governance_policies (org_id, per_user_monthly_token_limit, updated_at)
       VALUES ($1, 5000, $2)`,
      [orgId, nowIso()],
    )
    const putRes = await injectJson(
      app,
      admin,
      'PUT',
      `/api/usage/member-quotas/${member.userId}`,
      { monthlyTokenLimit: 1000 },
    )
    expect(putRes.statusCode).toBe(200)
    expect(putRes.json().customMonthlyTokenLimit).toBe(1000)
    expect(putRes.json().effectiveMonthlyTokenLimit).toBe(1000)

    expect((await resolveEffectiveUserMonthlyTokenLimit(db, orgId, member.userId)).effectiveLimit).toBe(1000)
    expect((await resolveEffectiveUserMonthlyTokenLimit(db, orgId, admin.userId)).effectiveLimit).toBe(5000)

    // Record 1200 tokens for member -> individual cap blocks even though org default is 5000.
    await db.run(
      `INSERT INTO usage_events (id, org_id, user_id, conversation_id, device_id, input_tokens, output_tokens, created_at)
       VALUES ($1, $2, $3, $4, $5, 600, 600, $6)`,
      [newId(), orgId, member.userId, conversationId, deviceId, nowIso()],
    )
    await expect(enforceUserMonthlyQuota(db, orgId, member.userId)).rejects.toThrow(/1,?000/)

    // Setting override to null clears back to workspace default (5000).
    await injectJson(app, admin, 'PUT', `/api/usage/member-quotas/${member.userId}`, {
      monthlyTokenLimit: null,
    })
    expect((await resolveEffectiveUserMonthlyTokenLimit(db, orgId, member.userId)).effectiveLimit).toBe(5000)
    await expect(enforceUserMonthlyQuota(db, orgId, member.userId)).resolves.toBe(5000)

    // Offboarding cleans up member quota override rows.
    await injectJson(app, admin, 'PUT', `/api/usage/member-quotas/${member.userId}`, {
      monthlyTokenLimit: 250,
    })
    await cleanupOrgMemberData(db, orgId, member.userId)
    const remaining = await db.get<{ cnt: number | string }>(
      'SELECT COUNT(*) AS cnt FROM user_monthly_token_quotas WHERE org_id = $1 AND user_id = $2',
      [orgId, member.userId],
    )
    expect(Number(remaining?.cnt ?? 0)).toBe(0)
  })

  it('prioritizes explicitly referenced /slug and @slug org skills in prompt assembly & omits workspacesEnabled when unused', async () => {
    const now = nowIso()
    await db.run(
      `INSERT INTO org_skills (org_id, slug, name, description, content, content_sha256, enabled, created_at, updated_at)
       VALUES ($1, 'alpha-skill', 'Alpha', 'First', 'Alpha instructions', 'sha-alpha', 1, $2, $2),
              ($1, 'zebra-skill', 'Zebra', 'Last', 'Zebra instructions', 'sha-zebra', 1, $2, $2)`,
      [orgId, now],
    )
    const block = await buildOrgSkillsAndPluginsPromptBlock(
      db,
      orgId,
      member.userId,
      'Please apply @zebra-skill to this ticket',
    )
    expect(block).toBeTruthy()
    expect(block!.indexOf('Zebra instructions')).toBeLessThan(block!.indexOf('Alpha instructions'))

    // /api/auth/me omits workspacesEnabled when no workspaces exist and env flag is unset.
    const meBefore = await injectJson(app, admin, 'GET', '/api/auth/me')
    expect(meBefore.statusCode).toBe(200)
    expect(meBefore.json().workspacesEnabled).toBeUndefined()

    // Once MOREHELM_ENABLE_WORKSPACES=1 is set, workspacesEnabled becomes true.
    process.env.MOREHELM_ENABLE_WORKSPACES = '1'
    const meEnv = await injectJson(app, admin, 'GET', '/api/auth/me')
    expect(meEnv.json().workspacesEnabled).toBe(true)
  })

  it('supports slash/at autocomplete and safe spreadsheet formulas', () => {
    const slashItems = filterSlashCompletions('rev', {
      prompts: [{ id: 'p1', orgId, name: 'review-pr', body: 'Review this PR', scope: 'user', createdAt: '', updatedAt: '' }],
      skills: [{ slug: 'code-review', name: 'Code Review', description: 'Review checklist', enabled: true }],
      plugins: [],
    })
    expect(slashItems.map((i) => i.trigger)).toContain('review-pr')
    expect(slashItems.map((i) => i.trigger)).toContain('code-review')

    const atItems = filterAtMentions('micro', {
      skills: [],
      plugins: [],
      mcps: [],
      connectors: [{ slug: 'microsoft-365', name: 'Microsoft 365', connected: true }],
    })
    expect(atItems).toHaveLength(1)
    expect(atItems[0]!.kind).toBe('connector')

    expect(columnIndexToLabel(0)).toBe('A')
    expect(columnIndexToLabel(26)).toBe('AA')
    expect(parseCellRef('$B$12')).toEqual({ row: 11, col: 1 })

    const grid = [
      ['Item', 'Planned', 'Actual', 'Variance', 'Status'],
      ['Hosting', '1000', '800', '=B2-C2', '=IF(D2>=0,"Under","Over")'],
      ['Tools', '500', '650', '=B3-C3', '=IF(D3>=0,"Under","Over")'],
      ['Total', '=SUM(B2:B3)', '=SUM(C2:C3)', '=SUM(D2:D3)', '=AVERAGE(B2:B3)'],
      ['Cycle', '=B5', '=1/0', '', ''],
    ]
    const evaluated = evaluateSheetGrid(grid)
    expect(evaluated[1]![3]!.display).toBe('200')
    expect(evaluated[1]![4]!.display).toBe('Under')
    expect(evaluated[2]![3]!.display).toBe('-150')
    expect(evaluated[2]![4]!.display).toBe('Over')
    expect(evaluated[3]![1]!.display).toBe('1500')
    expect(evaluated[3]![2]!.display).toBe('1450')
    expect(evaluated[3]![3]!.display).toBe('50')
    expect(evaluated[3]![4]!.display).toBe('750')
    expect(evaluated[4]![1]!.display).toBe('#CYCLE!')
    expect(evaluated[4]![2]!.display).toBe('#DIV/0!')
    expect(serializeCsv([['a,b', 'c"d']])).toBe('"a,b","c""d"')
  })
})
