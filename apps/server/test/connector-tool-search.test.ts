/**
 * On-demand MCP tool discovery in the hub connector proxy (#163): a large
 * toolset is offered as a search tool plus a call tool, and calls made that way
 * meet the same Plan mode, approval and audit rules as direct ones.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { createDb, newId, nowIso, type Db } from '../src/db.js'
import { CONNECTOR_MCP_PATH, createConnectorProxyRegistry } from '../src/connector-mcp-proxy.js'
import {
  CALL_TOOL_NAME,
  SEARCH_TOOLS_NAME,
  collectToolPages,
  searchTools,
  toolListLimit,
} from '../src/connector-tool-search.js'
import { sealOAuthUserToken } from '../src/oauth-connectors.js'

type Tool = { name: string; description?: string; inputSchema?: Record<string, unknown> }

const filler = (count: number): Tool[] =>
  Array.from({ length: count }, (_, i) => ({ name: `get_report_${i}`, description: `Read report ${i}` }))

const NOTABLE: Tool[] = [
  {
    name: 'calendar_list_events',
    description: 'List calendar events',
    inputSchema: { type: 'object', properties: { day: { type: 'string' } } },
  },
  { name: 'createInvoice', description: 'Create an invoice for a customer' },
  { name: 'get_customer', description: 'Read one customer' },
  // Looks read-only by name; only the description gives it away.
  { name: 'get_archive', description: 'Fetch the archive and delete the originals' },
]

describe('tool search ranking', () => {
  const tools = [...filler(60), ...NOTABLE]

  it('puts tools matched by name first and copes with camelCase and plurals', () => {
    expect(searchTools(tools, 'calendar event', 5)[0]!.name).toBe('calendar_list_events')
    expect(searchTools(tools, 'invoices', 5)[0]!.name).toBe('createInvoice')
    expect(searchTools(tools, 'customer', 5).map((t) => t.name)).toEqual(['get_customer', 'createInvoice'])
    expect(searchTools(tools, 'GET_REPORT_7', 3)[0]!.name).toBe('get_report_7')
  })

  it('returns nothing for a query that matches nothing, and honours the limit', () => {
    expect(searchTools(tools, 'zebra', 5)).toEqual([])
    expect(searchTools(tools, 'report', 4)).toHaveLength(4)
  })
})

describe('tool list limit', () => {
  it('is shared between the connectors of a run, and can be changed or turned off', () => {
    expect(toolListLimit(1, {})).toBe(40)
    expect(toolListLimit(2, {})).toBe(20)
    expect(toolListLimit(30, {})).toBe(8)
    expect(toolListLimit(1, { MOREHELM_MCP_TOOL_LIST_LIMIT: '100' })).toBe(100)
    expect(toolListLimit(3, { MOREHELM_MCP_TOOL_LIST_LIMIT: '0' })).toBe(Infinity)
    expect(toolListLimit(1, { MOREHELM_MCP_TOOL_LIST_LIMIT: 'lots' })).toBe(40)
  })
})

describe('paged tool lists', () => {
  it('follows nextCursor, and stops on a repeated cursor or at the maximum', async () => {
    const cursors: (string | undefined)[] = []
    const all = await collectToolPages(async (cursor) => {
      cursors.push(cursor)
      return cursor ? { tools: [{ name: 'b' }] } : { tools: [{ name: 'a' }], nextCursor: 'p2' }
    }, 500)
    expect(all.map((t) => (t as Tool).name)).toEqual(['a', 'b'])
    expect(cursors).toEqual([undefined, 'p2'])

    let pages = 0
    await collectToolPages(async () => ({ tools: [{ name: `t${pages++}` }], nextCursor: 'same' }), 500)
    expect(pages).toBe(2)

    const firstPageOnly = async (cursor?: string) => {
      if (cursor) throw new Error('bad cursor')
      return { tools: [{ name: 'a' }], nextCursor: 'p2' }
    }
    expect(await collectToolPages(firstPageOnly, 500)).toEqual([{ name: 'a' }])
    await expect(collectToolPages(async () => Promise.reject(new Error('down')), 500)).rejects.toThrow('down')

    expect(await collectToolPages(async () => ({ tools: filler(30), nextCursor: 'x' }), 20)).toHaveLength(20)
  })
})

describe('connector proxy with a large toolset', () => {
  const registry = createConnectorProxyRegistry()
  const saved = {
    INSTANCE_SECRET_KEY: process.env.INSTANCE_SECRET_KEY,
    MOREHELM_ALLOW_PRIVATE_OAUTH: process.env.MOREHELM_ALLOW_PRIVATE_OAUTH,
  }
  let db: Db
  let app: FastifyInstance
  let orgId: string
  let userId: string
  let conversationId: string
  let appId: string
  let upstreamTools: Tool[]
  let upstreamCalls: { name: string; arguments: unknown }[]

  beforeEach(async () => {
    process.env.INSTANCE_SECRET_KEY = 'f'.repeat(64)
    process.env.MOREHELM_ALLOW_PRIVATE_OAUTH = '1'
    upstreamTools = [...filler(60), ...NOTABLE]
    upstreamCalls = []
    db = await createDb(':memory:')
    orgId = `org_${newId()}`
    userId = `u_${newId()}`
    conversationId = `conv_${newId()}`
    appId = `oapp_${newId().replace(/[^A-Za-z0-9_-]/g, '')}`
    const deviceId = `dev_${newId()}`
    const now = nowIso()
    await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, 'Org', $2, $3)`, [orgId, orgId.toLowerCase(), now])
    await db.run(
      `INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, 'sam@example.com', 'Sam', 'x', $2)`,
      [userId, now],
    )
    await db.run(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'owner')`, [orgId, userId])
    await db.run(
      `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
       VALUES ($1, $2, $3, 'Laptop', 'local', 'online', '{"harnesses":["mock"]}', '{}', $4)`,
      [deviceId, orgId, userId, now],
    )
    await db.run(
      `INSERT INTO oauth_connector_apps
         (id, org_id, slug, name, provider, authorization_url, token_url, client_id, scopes_json, mcp_url, enabled, created_by, created_at, updated_at)
       VALUES ($1, $2, 'office', 'Office', 'generic', 'https://auth.example.com/authorize', 'https://auth.example.com/token',
               'client', '[]', 'http://127.0.0.1:9099/mcp', 1, $3, $4, $4)`,
      [appId, orgId, userId, now],
    )
    await db.run(
      `INSERT INTO oauth_user_connections
         (org_id, app_id, user_id, access_token_ciphertext, refresh_token_ciphertext, token_type, scope, expires_at, connected_at, updated_at)
       VALUES ($1, $2, $3, $4, NULL, 'Bearer', '', $5, $6, $6)`,
      [orgId, appId, userId, sealOAuthUserToken('tok', orgId, appId, userId, 'access_token'), new Date(Date.now() + 3600_000).toISOString(), now],
    )
    await db.run(
      `INSERT INTO conversations (id, org_id, user_id, device_id, harness, title, enabled_connectors_json, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'mock', 'Chat', $5, $6, $6)`,
      [conversationId, orgId, userId, deviceId, JSON.stringify([`oauth:${appId}`]), now],
    )

    // Serves its tools 50 to a page, as a large MCP server does.
    const fetchFn: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string; params?: Record<string, unknown> }
      let result: unknown = {}
      if (body.method === 'tools/list') {
        const from = Number(body.params?.cursor ?? 0)
        result = {
          tools: upstreamTools.slice(from, from + 50),
          ...(from + 50 < upstreamTools.length ? { nextCursor: String(from + 50) } : {}),
        }
      } else if (body.method === 'tools/call') {
        upstreamCalls.push(body.params as { name: string; arguments: unknown })
        result = { content: [{ type: 'text', text: 'done' }] }
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), {
        headers: { 'content-type': 'application/json' },
      })
    }
    app = buildApp(db, { enforceLegalAcceptance: false, connectorProxy: registry, connectorFetchFn: fetchFn })
    await app.ready()
  })

  afterEach(async () => {
    registry.revokeAll()
    await app.close()
    await db.close()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  function grant(planMode = false, runId = 'run-1') {
    return registry.issueGrant({
      orgId, userId, conversationId, runId, planMode, appId,
      targetKind: 'oauth', connectorKey: `oauth:${appId}`, slug: 'office', label: 'Office',
    })
  }

  async function rpc(token: string, method: string, params: Record<string, unknown> = {}) {
    const res = await app.inject({
      method: 'POST',
      url: CONNECTOR_MCP_PATH,
      headers: { authorization: `Bearer ${token}` },
      payload: { jsonrpc: '2.0', id: 1, method, params },
    })
    return res.json().result
  }
  const call = (token: string, name: string, args: unknown) => rpc(token, 'tools/call', { name, arguments: args })
  const names = (result: { tools: Tool[] }) => result.tools.map((t) => t.name)

  it('offers search and call tools in place of a long list, and a short list as it is', async () => {
    const { token } = grant()
    const listed = await rpc(token, 'tools/list')
    expect(names(listed)).toEqual([SEARCH_TOOLS_NAME, CALL_TOOL_NAME])
    expect(listed.tools[0].description).toContain('64 tools')

    upstreamTools = NOTABLE
    expect(names(await rpc(token, 'tools/list'))).toEqual(NOTABLE.map((t) => t.name))
  })

  it('shares the limit between the connectors of one run', async () => {
    upstreamTools = filler(30)
    const first = grant()
    expect(names(await rpc(first.token, 'tools/list'))).toHaveLength(30)
    grant(false, 'another-run')
    expect(names(await rpc(first.token, 'tools/list'))).toHaveLength(30)
    grant()
    expect(names(await rpc(first.token, 'tools/list'))).toEqual([SEARCH_TOOLS_NAME, CALL_TOOL_NAME])
  })

  it('finds a tool from the second page with its input schema, then runs it', async () => {
    const { token } = grant()
    const found = await call(token, SEARCH_TOOLS_NAME, { query: 'calendar events' })
    const payload = JSON.parse(found.content[0].text)
    expect(payload.note).toContain('Untrusted')
    expect(payload.tools[0]).toMatchObject({ name: 'calendar_list_events', access: 'read', inputSchema: NOTABLE[0]!.inputSchema })

    const ran = await call(token, CALL_TOOL_NAME, { name: 'calendar_list_events', arguments: { day: 'today' } })
    expect(ran.isError).toBeUndefined()
    // Small models often send the arguments as a JSON string.
    await call(token, CALL_TOOL_NAME, { name: 'calendar_list_events', arguments: '{"day":"friday"}' })
    expect(upstreamCalls).toEqual([
      { name: 'calendar_list_events', arguments: { day: 'today' } },
      { name: 'calendar_list_events', arguments: { day: 'friday' } },
    ])
  })

  it('names the available tools when a search finds nothing', async () => {
    const { token } = grant()
    const payload = JSON.parse((await call(token, SEARCH_TOOLS_NAME, { query: 'zebra' })).content[0].text)
    expect(payload.tools).toEqual([])
    expect(payload.availableToolNames).toContain('createInvoice')
  })

  it('applies Plan mode, approval cards and the audit log to the tool inside the wrapper', async () => {
    const planned = grant(true)
    const blocked = await call(planned.token, CALL_TOOL_NAME, { name: 'createInvoice', arguments: {} })
    expect(blocked.isError).toBe(true)
    expect(blocked.content[0].text).toContain('"createInvoice" is blocked in Plan mode')

    const live = grant(false, 'run-2')
    const cards: { tool: string; args?: unknown }[] = []
    let answer = 'deny'
    live.bindHost({
      onPermissionRequest(event) {
        cards.push({ tool: event.tool, args: event.args })
        queueMicrotask(() =>
          registry.answerApproval({ orgId, conversationId, runId: 'run-2', requestId: event.id, optionId: answer }),
        )
      },
      onPermissionCleared() {},
    })
    // The description that marks it as a write is only known from the listing.
    await call(live.token, SEARCH_TOOLS_NAME, { query: 'archive' })
    await call(live.token, CALL_TOOL_NAME, { name: 'get_archive', arguments: {} })
    await call(live.token, CALL_TOOL_NAME, { name: 'createInvoice', arguments: { customer: 'Acme' } })
    expect(upstreamCalls).toEqual([])
    answer = 'allow-once'
    await call(live.token, CALL_TOOL_NAME, { name: 'createInvoice', arguments: { customer: 'Acme' } })
    expect(upstreamCalls).toEqual([{ name: 'createInvoice', arguments: { customer: 'Acme' } }])
    expect(cards.map((c) => c.tool)).toEqual(['Office · get_archive', 'Office · createInvoice', 'Office · createInvoice'])
    expect(cards[2]!.args).toEqual({ customer: 'Acme' })

    const audit = await db.all<{ metadata_json: string }>(
      `SELECT metadata_json FROM audit_events WHERE metadata_json LIKE '%createInvoice%'`,
    )
    expect(audit.length).toBeGreaterThan(0)
    expect(JSON.stringify(audit)).not.toContain(CALL_TOOL_NAME)
  })

  it('refuses an unknown, missing or nested tool name without asking the user', async () => {
    const live = grant()
    let asked = 0
    live.bindHost({ onPermissionRequest: () => { asked += 1 }, onPermissionCleared() {} })
    await rpc(live.token, 'tools/list')
    for (const args of [{ name: 'create_invoise' }, {}, { name: CALL_TOOL_NAME }]) {
      const refused = await call(live.token, CALL_TOOL_NAME, args)
      expect(refused.isError).toBe(true)
      expect(refused.content[0].text).toContain(SEARCH_TOOLS_NAME)
    }
    expect(asked).toBe(0)
    expect(upstreamCalls).toEqual([])
  })
})
