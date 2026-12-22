/**
 * End-to-end tests for Hub Browser Extension Bridge ("Overseeker in Chrome"):
 *  - Pairing token mint/list/revoke + cross-user isolation + member offboarding cleanup
 *  - Extension relay heartbeat/poll/result round-trip (JSON & SSE) + chrome-extension Origin safety
 *  - Run-scoped MCP endpoint (`POST/DELETE /api/browser-bridge/mcp`)
 *  - Unapproved tab refusal & password field refusal
 *  - Plan-mode write-tool refusal (reads still permitted)
 *  - Live chat approval gate (`allow-once` / `deny`) for `chrome_click`, `chrome_fill`, `chrome_scroll`
 *  - Untrusted external web page content framing & secret-free audit logging
 *  - Live grant revocation on run end, conversation toggle off, DELETE /mcp, recovery hold, and offboarding
 *  - Sharee SSE redaction for `chrome_*` tool calls & permission requests
 */
import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import type { StreamEvent } from '@overseeker/shared'
import { buildApp } from '../src/app.js'
import { createDb, newId, nowIso, type Db } from '../src/db.js'
import { createSession, hashPassword } from '../src/auth.js'
import { cleanupOrgMemberData, offboardLiveMemberWork } from '../src/member-cleanup.js'
import { resetRateLimits } from '../src/rate-limit.js'
import {
  BROWSER_BRIDGE_MCP_PATH,
  BROWSER_BRIDGE_UNTRUSTED_NOTE,
  createBrowserBridgeRegistry,
  type BrowserBridgeRegistry,
} from '../src/browser-bridge.js'
import { createShareeEventRedactor } from '../src/computer-use.js'

const ORIGIN = 'http://localhost'
const TEST_PASSWORD = 'correct-horse-battery-staple'
const VALID_EXT_ORIGIN = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
// Minimal valid 1x1 PNG bytes for screenshot relay test.
const TINY_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]).toString('base64')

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
  return { userId, cookie: `wb_session=${token}; overseeker_csrf=${csrf}`, csrf }
}

function injectSession(
  app: FastifyInstance,
  auth: { cookie: string; csrf: string },
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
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

function injectMcp(
  app: FastifyInstance,
  grantToken: string,
  body: Record<string, unknown>,
) {
  return app.inject({
    method: 'POST',
    url: BROWSER_BRIDGE_MCP_PATH,
    headers: {
      authorization: `Bearer ${grantToken}`,
      'content-type': 'application/json',
    },
    payload: body,
  })
}

describe('hub Chrome extension browser bridge', () => {
  let db: Db
  let app: FastifyInstance
  let registry: BrowserBridgeRegistry
  let orgId: string
  let alice: Awaited<ReturnType<typeof seedUser>>
  let bob: Awaited<ReturnType<typeof seedUser>>
  let deviceId: string
  let conversationId: string

  beforeEach(async () => {
    resetRateLimits()
    db = await createDb(':memory:')
    registry = createBrowserBridgeRegistry({ approvalTimeoutMs: 5_000, commandTimeoutMs: 5_000 })
    orgId = `org_${newId()}`
    await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, 'Bridge Org', $2, $3)`, [
      orgId,
      `br-${orgId.slice(-6)}`,
      nowIso(),
    ])
    alice = await seedUser(db, orgId, 'owner', 'alice')
    bob = await seedUser(db, orgId, 'member', 'bob')
    deviceId = `dev_${newId()}`
    await db.run(
      `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, config_json, created_at)
       VALUES ($1, $2, $3, 'Test Device', 'local', 'online', '{"terminal":false,"files":false,"browser":false,"desktop":false,"harnesses":["mock"]}', '{}', $4)`,
      [deviceId, orgId, alice.userId, nowIso()],
    )
    conversationId = `conv_${newId()}`
    await db.run(
      `INSERT INTO conversations (id, org_id, user_id, device_id, harness, browser_bridge, title, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'mock', 1, 'Chrome Bridge Chat', $5, $5)`,
      [conversationId, orgId, alice.userId, deviceId, nowIso()],
    )

    app = buildApp(db, {
      enforceLegalAcceptance: false,
      browserBridge: registry,
      browserBridgeCommandTimeoutMs: 5_000,
    })
    await app.ready()
  })

  afterEach(async () => {
    registry.revokeAll()
    await app?.close()
    await db?.close()
  })

  it('mints, lists, enforces isolation, revokes immediately, and cleans up tokens on member offboarding', async () => {
    // Initially unpaired & offline
    const initialStatus = await injectSession(app, alice, 'GET', '/api/browser-bridge/status')
    expect(initialStatus.statusCode).toBe(200)
    expect(initialStatus.json()).toEqual({
      paired: false,
      online: false,
      lastSeenAt: null,
      activeTokenCount: 0,
      approvedTabs: [],
    })

    // Mint a token for Alice
    const minted = await injectSession(app, alice, 'POST', '/api/browser-bridge/tokens', {
      label: 'Work Laptop Chrome',
    })
    expect(minted.statusCode).toBe(201)
    const mintBody = minted.json() as {
      token: { id: string; label: string; tokenPrefix: string; revokedAt: string | null }
      bearerToken: string
    }
    expect(mintBody.bearerToken.startsWith('ovk_ext_')).toBe(true)
    expect(mintBody.token.label).toBe('Work Laptop Chrome')
    expect(mintBody.token.tokenPrefix).toBe(mintBody.bearerToken.slice(0, 16))
    expect(mintBody.token.revokedAt).toBeNull()

    // Listing never returns plaintext bearerToken or token_hash
    const listed = await injectSession(app, alice, 'GET', '/api/browser-bridge/tokens')
    expect(listed.statusCode).toBe(200)
    const listBody = listed.json() as { tokens: Array<Record<string, unknown>> }
    expect(listBody.tokens).toHaveLength(1)
    expect(listBody.tokens[0]?.tokenHash).toBeUndefined()
    expect(listBody.tokens[0]?.token_hash).toBeUndefined()
    expect(listBody.tokens[0]?.bearerToken).toBeUndefined()

    // Bob cannot see or revoke Alice's token
    const bobList = await injectSession(app, bob, 'GET', '/api/browser-bridge/tokens')
    expect(bobList.json().tokens).toEqual([])
    const bobRevoke = await injectSession(
      app,
      bob,
      'DELETE',
      `/api/browser-bridge/tokens/${mintBody.token.id}`,
    )
    expect(bobRevoke.statusCode).toBe(404)

    // Extension heartbeat brings Alice online from a chrome-extension:// origin without CSRF cookie
    const hb = await app.inject({
      method: 'POST',
      url: '/api/browser-bridge/extension/heartbeat',
      headers: {
        authorization: `Bearer ${mintBody.bearerToken}`,
        origin: VALID_EXT_ORIGIN,
        'content-type': 'application/json',
      },
      payload: {
        approvedTabs: [
          { tabId: 42, title: 'Docs Portal', origin: 'https://docs.example.test', url: 'https://docs.example.test/guide', active: true },
        ],
      },
    })
    expect(hb.statusCode).toBe(200)
    expect(hb.json().approvedCount).toBe(1)

    // Evil web origin is STILL blocked by CSRF/same-origin guard even with a valid Bearer header
    const evilHb = await app.inject({
      method: 'POST',
      url: '/api/browser-bridge/extension/heartbeat',
      headers: {
        authorization: `Bearer ${mintBody.bearerToken}`,
        origin: 'https://evil.example',
        'content-type': 'application/json',
      },
      payload: { approvedTabs: [] },
    })
    expect(evilHb.statusCode).toBe(403)

    const onlineStatus = await injectSession(app, alice, 'GET', '/api/browser-bridge/status')
    expect(onlineStatus.json()).toMatchObject({
      paired: true,
      online: true,
      activeTokenCount: 1,
      approvedTabs: [
        { tabId: 42, title: 'Docs Portal', origin: 'https://docs.example.test', active: true },
      ],
    })

    // Revoking immediately rejects further extension calls and marks status offline
    const revoked = await injectSession(
      app,
      alice,
      'DELETE',
      `/api/browser-bridge/tokens/${mintBody.token.id}`,
    )
    expect(revoked.statusCode).toBe(200)

    const afterRevokeHb = await app.inject({
      method: 'POST',
      url: '/api/browser-bridge/extension/heartbeat',
      headers: {
        authorization: `Bearer ${mintBody.bearerToken}`,
        'content-type': 'application/json',
      },
      payload: { approvedTabs: [] },
    })
    expect(afterRevokeHb.statusCode).toBe(401)

    const offlineStatus = await injectSession(app, alice, 'GET', '/api/browser-bridge/status')
    expect(offlineStatus.json()).toMatchObject({
      paired: false,
      online: false,
      activeTokenCount: 0,
      approvedTabs: [],
    })

    // Member offboarding revokes Bob's active tokens and severs his relay session
    const bobMint = await injectSession(app, bob, 'POST', '/api/browser-bridge/tokens', {
      label: 'Bob Chrome',
    })
    const bobBearer = (bobMint.json() as { bearerToken: string }).bearerToken
    const bobHb = await app.inject({
      method: 'POST',
      url: '/api/browser-bridge/extension/heartbeat',
      headers: {
        authorization: `Bearer ${bobBearer}`,
        'content-type': 'application/json',
      },
      payload: {
        approvedTabs: [{ tabId: 7, title: 'Status', origin: 'https://status.example.test' }],
      },
    })
    expect(bobHb.statusCode).toBe(200)

    const cleanup = await cleanupOrgMemberData(db, orgId, bob.userId)
    expect(cleanup.browserExtensionTokensRevoked).toBe(1)

    const bobAfterOffboard = await app.inject({
      method: 'POST',
      url: '/api/browser-bridge/extension/heartbeat',
      headers: {
        authorization: `Bearer ${bobBearer}`,
        'content-type': 'application/json',
      },
      payload: { approvedTabs: [] },
    })
    expect(bobAfterOffboard.statusCode).toBe(401)
  })

  it('executes approved tab read & screenshot round-trips, frames untrusted content, and refuses unapproved tabs', async () => {
    const minted = await injectSession(app, alice, 'POST', '/api/browser-bridge/tokens', {})
    const extBearer = (minted.json() as { bearerToken: string }).bearerToken

    // Heartbeat approves ONLY tab 101
    await app.inject({
      method: 'POST',
      url: '/api/browser-bridge/extension/heartbeat',
      headers: { authorization: `Bearer ${extBearer}`, 'content-type': 'application/json' },
      payload: {
        approvedTabs: [
          {
            tabId: 101,
            title: 'Issue Tracker',
            origin: 'https://issues.example.test',
            url: 'https://issues.example.test/item/42',
            active: true,
          },
        ],
      },
    })

    const grant = registry.issueGrant({
      orgId,
      userId: alice.userId,
      conversationId,
      runId: 'run-read-1',
      planMode: false,
    })

    // tools/list returns all 6 expected Chrome tools
    const listToolsRes = await injectMcp(app, grant.token, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    })
    expect(listToolsRes.statusCode).toBe(200)
    const toolNames = (listToolsRes.json().result.tools as Array<{ name: string }>).map((t) => t.name)
    expect(toolNames).toEqual([
      'chrome_list_approved_tabs',
      'chrome_read_tab',
      'chrome_screenshot_tab',
      'chrome_click',
      'chrome_fill',
      'chrome_scroll',
    ])

    // chrome_list_approved_tabs returns approved tab framed as untrusted content
    const listTabsRes = await injectMcp(app, grant.token, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'chrome_list_approved_tabs', arguments: {} },
    })
    expect(listTabsRes.statusCode).toBe(200)
    const tabsPayload = JSON.parse(listTabsRes.json().result.content[0].text)
    expect(tabsPayload.note).toBe(BROWSER_BRIDGE_UNTRUSTED_NOTE)
    expect(tabsPayload.online).toBe(true)
    expect(tabsPayload.approvedTabs).toHaveLength(1)
    expect(tabsPayload.approvedTabs[0].tabId).toBe(101)

    // Unapproved tab 999 is refused immediately on the hub
    const unapprovedRes = await injectMcp(app, grant.token, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'chrome_read_tab', arguments: { tabId: 999 } },
    })
    expect(unapprovedRes.json().result.isError).toBe(true)
    expect(unapprovedRes.json().result.content[0].text).toMatch(/not approved/i)

    // Round-trip chrome_read_tab through poll -> result
    const pollPromise = app.inject({
      method: 'GET',
      url: '/api/browser-bridge/extension/poll?waitMs=2000',
      headers: { authorization: `Bearer ${extBearer}` },
    })
    const readCallPromise = injectMcp(app, grant.token, {
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'chrome_read_tab', arguments: { tabId: 101, maxChars: 2000 } },
    })

    const pollRes = await pollPromise
    expect(pollRes.statusCode).toBe(200)
    const commands = pollRes.json().commands as Array<{ id: string; tool: string; args: Record<string, unknown> }>
    expect(commands).toHaveLength(1)
    expect(commands[0]?.tool).toBe('chrome_read_tab')
    expect(commands[0]?.args.tabId).toBe(101)

    // Bob cannot submit results for Alice's command id
    const bobMint = await injectSession(app, bob, 'POST', '/api/browser-bridge/tokens', {})
    const bobBearer = (bobMint.json() as { bearerToken: string }).bearerToken
    const crossSubmit = await app.inject({
      method: 'POST',
      url: '/api/browser-bridge/extension/result',
      headers: { authorization: `Bearer ${bobBearer}`, 'content-type': 'application/json' },
      payload: { commandId: commands[0]!.id, ok: true, data: { text: 'hijacked' } },
    })
    expect(crossSubmit.statusCode).toBe(404)

    // Alice's extension submits the real read result
    const submitRes = await app.inject({
      method: 'POST',
      url: '/api/browser-bridge/extension/result',
      headers: { authorization: `Bearer ${extBearer}`, 'content-type': 'application/json' },
      payload: {
        commandId: commands[0]!.id,
        ok: true,
        data: { title: 'Issue Tracker', text: 'Bug #42: fix latency' },
      },
    })
    expect(submitRes.statusCode).toBe(200)

    const readCallRes = await readCallPromise
    expect(readCallRes.statusCode).toBe(200)
    expect(readCallRes.json().result.isError).toBeUndefined()
    const parsedRead = JSON.parse(readCallRes.json().result.content[0].text)
    expect(parsedRead.note).toBe(BROWSER_BRIDGE_UNTRUSTED_NOTE)
    expect(parsedRead.result.text).toBe('Bug #42: fix latency')

    // Round-trip chrome_screenshot_tab using SSE poll mode
    const ssePollPromise = app.inject({
      method: 'GET',
      url: '/api/browser-bridge/extension/poll?waitMs=2000',
      headers: { authorization: `Bearer ${extBearer}`, accept: 'text/event-stream' },
    })
    const shotPromise = injectMcp(app, grant.token, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'chrome_screenshot_tab', arguments: { tabId: 101 } },
    })

    const sseRes = await ssePollPromise
    expect(sseRes.statusCode).toBe(200)
    expect(sseRes.headers['content-type']).toContain('text/event-stream')
    const dataLine = sseRes.body.split('\n').find((line) => line.startsWith('data: {"id":'))
    expect(dataLine).toBeTruthy()
    const sseCmd = JSON.parse(dataLine!.slice('data: '.length)) as { id: string; tool: string }
    expect(sseCmd.tool).toBe('chrome_screenshot_tab')

    const shotSubmit = await app.inject({
      method: 'POST',
      url: '/api/browser-bridge/extension/result',
      headers: { authorization: `Bearer ${extBearer}`, 'content-type': 'application/json' },
      payload: {
        commandId: sseCmd.id,
        ok: true,
        data: { imageBase64: TINY_PNG_BASE64, mimeType: 'image/png' },
      },
    })
    expect(shotSubmit.statusCode).toBe(200)

    const shotRes = await shotPromise
    const shotContent = shotRes.json().result.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>
    expect(shotContent[0]?.text).toBe(BROWSER_BRIDGE_UNTRUSTED_NOTE)
    expect(shotContent[1]).toEqual({
      type: 'image',
      data: TINY_PNG_BASE64,
      mimeType: 'image/png',
    })
  })

  it('blocks write tools in Plan mode, refuses password fields, and enforces live approval cards for chrome_click/chrome_fill', async () => {
    const minted = await injectSession(app, alice, 'POST', '/api/browser-bridge/tokens', {})
    const extBearer = (minted.json() as { bearerToken: string }).bearerToken
    await app.inject({
      method: 'POST',
      url: '/api/browser-bridge/extension/heartbeat',
      headers: { authorization: `Bearer ${extBearer}`, 'content-type': 'application/json' },
      payload: {
        approvedTabs: [
          { tabId: 202, title: 'Settings Form', origin: 'https://app.example.test', active: true },
        ],
      },
    })

    // 1. Plan-mode grant blocks chrome_click, chrome_fill, chrome_scroll immediately
    const planGrant = registry.issueGrant({
      orgId,
      userId: alice.userId,
      conversationId,
      runId: 'run-plan',
      planMode: true,
    })
    for (const [name, args] of [
      ['chrome_click', { tabId: 202, selector: '#save-btn' }],
      ['chrome_fill', { tabId: 202, selector: '#display-name', value: 'Acme' }],
      ['chrome_scroll', { tabId: 202, direction: 'down', amount: 300 }],
    ] as const) {
      const blocked = await injectMcp(app, planGrant.token, {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name, arguments: args },
      })
      expect(blocked.json().result.isError).toBe(true)
      expect(blocked.json().result.content[0].text).toMatch(/Plan mode/i)
    }
    planGrant.revoke()

    // 2. Normal-mode grant with live chat approval host
    const runId = 'run-write-1'
    const writeGrant = registry.issueGrant({
      orgId,
      userId: alice.userId,
      conversationId,
      runId,
      planMode: false,
    })
    const emitted: Array<Extract<StreamEvent, { type: 'permission.request' }>> = []
    writeGrant.bindHost({
      onPermissionRequest: (event) => emitted.push(event),
      onPermissionCleared: () => {},
    })

    // Password selector is refused BEFORE raising any approval card
    const pwRes = await injectMcp(app, writeGrant.token, {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'chrome_fill',
        arguments: { tabId: 202, selector: 'input[type="password"]', value: 'super-secret' },
      },
    })
    expect(pwRes.json().result.isError).toBe(true)
    expect(pwRes.json().result.content[0].text).toMatch(/password/i)
    expect(emitted).toHaveLength(0)

    // Denial on chrome_click refuses without dispatching to the extension
    const denyClickPromise = injectMcp(app, writeGrant.token, {
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'chrome_click', arguments: { tabId: 202, selector: '#delete-btn' } },
    })
    // Wait a tick for the permission.request event to be emitted
    await new Promise((r) => setTimeout(r, 25))
    expect(emitted).toHaveLength(1)
    expect(emitted[0]?.tool).toBe('My Chrome · chrome_click')
    expect(
      registry.answerApproval({
        orgId,
        conversationId,
        runId,
        requestId: emitted[0]!.id,
        optionId: 'deny',
      }),
    ).toBe(true)

    const denyClickRes = await denyClickPromise
    expect(denyClickRes.json().result.isError).toBe(true)
    expect(denyClickRes.json().result.content[0].text).toMatch(/did not approve/i)

    // Approval on chrome_fill dispatches to extension and returns framed result without logging value in audit_events
    const secretTypedValue = 'non-password-sensitive-note-987654'
    const fillPollPromise = app.inject({
      method: 'GET',
      url: '/api/browser-bridge/extension/poll?waitMs=2000',
      headers: { authorization: `Bearer ${extBearer}` },
    })
    const fillCallPromise = injectMcp(app, writeGrant.token, {
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'chrome_fill',
        arguments: { tabId: 202, selector: '#summary-input', value: secretTypedValue },
      },
    })
    await new Promise((r) => setTimeout(r, 25))
    expect(emitted).toHaveLength(2)
    expect(emitted[1]?.tool).toBe('My Chrome · chrome_fill')
    expect(
      registry.answerApproval({
        orgId,
        conversationId,
        runId,
        requestId: emitted[1]!.id,
        optionId: 'allow-once',
      }),
    ).toBe(true)

    const fillPollRes = await fillPollPromise
    const fillCmds = fillPollRes.json().commands as Array<{ id: string; tool: string; args: Record<string, unknown> }>
    expect(fillCmds).toHaveLength(1)
    expect(fillCmds[0]?.tool).toBe('chrome_fill')
    expect(fillCmds[0]?.args.value).toBe(secretTypedValue)

    await app.inject({
      method: 'POST',
      url: '/api/browser-bridge/extension/result',
      headers: { authorization: `Bearer ${extBearer}`, 'content-type': 'application/json' },
      payload: { commandId: fillCmds[0]!.id, ok: true, data: { filled: true, selector: '#summary-input' } },
    })

    const fillCallRes = await fillCallPromise
    expect(fillCallRes.json().result.isError).toBeUndefined()
    const fillParsed = JSON.parse(fillCallRes.json().result.content[0].text)
    expect(fillParsed.note).toBe(BROWSER_BRIDGE_UNTRUSTED_NOTE)
    expect(fillParsed.result.filled).toBe(true)

    // Audit rows must never contain typed values
    const audits = await db.all<{ action: string; metadata_json: string | null }>(
      `SELECT action, metadata_json FROM audit_events WHERE org_id = $1`,
      [orgId],
    )
    expect(audits.some((a) => a.action === 'browser_bridge.approval_requested')).toBe(true)
    expect(audits.some((a) => a.action === 'browser_bridge.approval_resolved')).toBe(true)
    expect(audits.some((a) => a.action === 'browser_bridge.tool_call')).toBe(true)
    for (const row of audits) {
      expect(row.metadata_json ?? '').not.toContain(secretTypedValue)
    }

    writeGrant.revoke()
  })

  it('revokes live grants immediately on run end, conversation toggle off, DELETE /mcp, and offboarding, and redacts sharee events', async () => {
    const grant1 = registry.issueGrant({
      orgId,
      userId: alice.userId,
      conversationId,
      runId: 'run-revoke-1',
      planMode: false,
    })

    // Turning browserBridge off on the conversation revokes the live grant immediately
    const toggleOff = await injectSession(app, alice, 'PATCH', `/api/conversations/${conversationId}`, {
      browserBridge: false,
    })
    expect(toggleOff.statusCode).toBe(200)
    expect(toggleOff.json().browserBridge).toBeUndefined()

    const afterToggle = await injectMcp(app, grant1.token, {
      jsonrpc: '2.0',
      id: 20,
      method: 'tools/call',
      params: { name: 'chrome_list_approved_tabs', arguments: {} },
    })
    expect(afterToggle.statusCode).toBe(401)

    // Re-enable browserBridge, verify DELETE /api/browser-bridge/mcp revokes grant
    await injectSession(app, alice, 'PATCH', `/api/conversations/${conversationId}`, {
      browserBridge: true,
    })
    const grant2 = registry.issueGrant({
      orgId,
      userId: alice.userId,
      conversationId,
      runId: 'run-revoke-2',
      planMode: false,
    })
    const delRes = await app.inject({
      method: 'DELETE',
      url: BROWSER_BRIDGE_MCP_PATH,
      headers: { authorization: `Bearer ${grant2.token}` },
    })
    expect(delRes.statusCode).toBe(204)
    const afterDelete = await injectMcp(app, grant2.token, {
      jsonrpc: '2.0',
      id: 21,
      method: 'ping',
      params: {},
    })
    expect(afterDelete.statusCode).toBe(401)

    // Offboarding immediately revokes active MCP grants
    const grant3 = registry.issueGrant({
      orgId,
      userId: bob.userId,
      conversationId,
      runId: 'run-revoke-3',
      planMode: false,
    })
    await offboardLiveMemberWork({}, orgId, bob.userId)
    expect(registry.resolveGrant(grant3.token)).toBeNull()

    // Sharee redactor scrubs chrome_* tool calls, tool results, and permission requests
    const redact = createShareeEventRedactor()
    const redactedCall = redact({
      type: 'tool.call',
      id: 'tc-chrome-1',
      name: 'overseeker-chrome_chrome_fill',
      args: { tabId: 101, selector: '#email', value: 'private@example.test' },
    })
    expect(redactedCall).toEqual({
      type: 'tool.call',
      id: 'tc-chrome-1',
      name: 'chrome_fill',
      args: { redacted: true, reason: 'computer use on the owner’s device' },
    })
    const redactedResult = redact({
      type: 'tool.result',
      id: 'tc-chrome-1',
      ok: true,
      result: { text: 'sensitive page body' },
    })
    expect(redactedResult).toEqual({
      type: 'tool.result',
      id: 'tc-chrome-1',
      ok: true,
      result: { redacted: true, reason: 'computer use on the owner’s device' },
    })
    const redactedPerm = redact({
      type: 'permission.request',
      id: 'chrome-perm-1',
      tool: 'My Chrome · chrome_fill',
      args: { value: 'private-note' },
      options: [{ id: 'allow-once', label: 'Allow once' }],
    })
    expect(redactedPerm.type).toBe('permission.request')
    if (redactedPerm.type === 'permission.request') {
      expect(redactedPerm.tool).toBe('chrome_fill')
      expect(redactedPerm.args).toEqual({ redacted: true, reason: 'computer use on the owner’s device' })
    }
  })

  it('binds command results to the dequeuing token, cancels only that token on revoke, and blocks revoked heartbeat resurrection', async () => {
    // Mint two separate extension tokens for the same user (e.g. two browsers).
    const mintA = await injectSession(app, alice, 'POST', '/api/browser-bridge/tokens', {
      label: 'Chrome A',
    })
    const mintB = await injectSession(app, alice, 'POST', '/api/browser-bridge/tokens', {
      label: 'Chrome B',
    })
    const tokA = mintA.json() as { token: { id: string }; bearerToken: string }
    const tokB = mintB.json() as { token: { id: string }; bearerToken: string }

    // Token A approves tab 501; Token B approves tab 502.
    const hbA = await app.inject({
      method: 'POST',
      url: '/api/browser-bridge/extension/heartbeat',
      headers: { authorization: `Bearer ${tokA.bearerToken}`, 'content-type': 'application/json' },
      payload: {
        approvedTabs: [
          { tabId: 501, title: 'Tab A', origin: 'https://a.example.test', active: true },
        ],
      },
    })
    expect(hbA.statusCode).toBe(200)

    const hbB = await app.inject({
      method: 'POST',
      url: '/api/browser-bridge/extension/heartbeat',
      headers: { authorization: `Bearer ${tokB.bearerToken}`, 'content-type': 'application/json' },
      payload: {
        approvedTabs: [
          { tabId: 502, title: 'Tab B', origin: 'https://b.example.test', active: true },
        ],
      },
    })
    expect(hbB.statusCode).toBe(200)

    const grant = registry.issueGrant({
      orgId,
      userId: alice.userId,
      conversationId,
      runId: 'run-multi-token-1',
      planMode: false,
    })

    // Token A polls and receives a read command for tab 501.
    const pollAPromise = app.inject({
      method: 'GET',
      url: '/api/browser-bridge/extension/poll?waitMs=2000',
      headers: { authorization: `Bearer ${tokA.bearerToken}` },
    })
    const readAPromise = injectMcp(app, grant.token, {
      jsonrpc: '2.0',
      id: 901,
      method: 'tools/call',
      params: { name: 'chrome_read_tab', arguments: { tabId: 501 } },
    })

    const pollARes = await pollAPromise
    expect(pollARes.statusCode).toBe(200)
    const cmdsA = pollARes.json().commands as Array<{ id: string; tool: string }>
    expect(cmdsA).toHaveLength(1)
    const cmdAId = cmdsA[0]!.id

    // Token B (same user, DIFFERENT token) MUST be rejected when trying to submit Token A's command result.
    const crossTokenSubmit = await app.inject({
      method: 'POST',
      url: '/api/browser-bridge/extension/result',
      headers: { authorization: `Bearer ${tokB.bearerToken}`, 'content-type': 'application/json' },
      payload: { commandId: cmdAId, ok: true, data: { text: 'spoofed-by-token-b' } },
    })
    expect(crossTokenSubmit.statusCode).toBe(404)

    // Revoking Token A cancels Token A's in-flight command immediately WITHOUT knocking Token B offline.
    const revokeA = await injectSession(
      app,
      alice,
      'DELETE',
      `/api/browser-bridge/tokens/${tokA.token.id}`,
    )
    expect(revokeA.statusCode).toBe(200)

    const readARes = await readAPromise
    expect(readARes.json().result.isError).toBe(true)
    expect(readARes.json().result.content[0].text).toMatch(/revoked/i)

    // Token B's relay and approved tab 502 remain live and operational.
    const statusAfterRevokeA = await injectSession(app, alice, 'GET', '/api/browser-bridge/status')
    expect(statusAfterRevokeA.json()).toMatchObject({
      paired: true,
      online: true,
      activeTokenCount: 1,
      approvedTabs: [{ tabId: 502, title: 'Tab B', origin: 'https://b.example.test' }],
    })

    // Simulate a racing heartbeat on Token B where the row is revoked right between auth and UPDATE:
    // the conditional UPDATE returns 0 rows so heartbeat returns 401 and does NOT resurrect relay state.
    const origRun = db.run.bind(db)
    let intercepted = false
    db.run = (async (sql: string, params?: readonly unknown[]) => {
      if (!intercepted && sql.includes('UPDATE browser_extension_tokens') && sql.includes('last_seen_at')) {
        intercepted = true
        await origRun(
          `UPDATE browser_extension_tokens SET revoked_at = $1 WHERE id = $2`,
          [new Date().toISOString(), tokB.token.id],
        )
        registry.revokeForToken(orgId, alice.userId, tokB.token.id)
      }
      return origRun(sql, params)
    }) as typeof db.run
    try {
      const racingHb = await app.inject({
        method: 'POST',
        url: '/api/browser-bridge/extension/heartbeat',
        headers: { authorization: `Bearer ${tokB.bearerToken}`, 'content-type': 'application/json' },
        payload: {
          approvedTabs: [
            { tabId: 502, title: 'Zombie Tab', origin: 'https://b.example.test', active: true },
          ],
        },
      })
      expect(intercepted).toBe(true)
      expect(racingHb.statusCode).toBe(401)
    } finally {
      db.run = origRun
    }

    // Relay must remain offline with zero approved tabs (no resurrection).
    expect(registry.getRelayStatus(orgId, alice.userId)).toMatchObject({
      online: false,
      approvedTabs: [],
    })
    grant.revoke()
  })
})
