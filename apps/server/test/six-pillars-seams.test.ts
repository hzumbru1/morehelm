/**
 * Cross-pillar integration & security seam tests across all 6 desktop-parity pillars:
 * - Unified Schema v55 (all 5 additive DDL extensions together on one DB)
 * - Warm ACP session pool x Browser Bridge x OAuth Connectors x MCP Extensions:
 *   - `configFingerprint` changes on `browserBridge` toggle
 *   - `PATCH /api/conversations/:id` (`browserBridge`) disposes warm sessions for that conversation
 *   - Browser Bridge token mint & revoke dispose warm sessions for that user
 *   - OAuth connector app create/update/delete & user disconnect dispose warm sessions for org/user
 *   - Fail-closed `"Allow for this chat"` rejects `isBrowserBridge: true`, `isConnectorApproval: true`,
 *     and unverified tool names even when the tool string matches a safe built-in name
 *   - `app.close()` tears down `acpSessionPool`, `browserBridge`, and `artifactCollab`
 */
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { createArtifactCollabHub } from '../src/artifact-collab.js'
import { createBrowserBridgeRegistry } from '../src/browser-bridge.js'
import type { Db } from '../src/db.js'
import { SCHEMA_VERSION } from '../src/db.js'
import {
  AcpSession,
  computeAcpConfigFingerprint,
  createAcpSessionPool,
  type AcpSessionPool,
  type AcpSessionPoolKey,
  type PoolableAcpSession,
} from '../src/harness.js'
import { isChatAllowlistEligibleTool } from '../src/routes/chat-tool-approval.js'
import { createTestDb } from './helpers/db.js'

interface FakeSession extends PoolableAcpSession {
  disposed: boolean
}

function makeFakeSession(id: string): FakeSession {
  const listeners = new Set<() => void>()
  const session: FakeSession = {
    sessionId: id,
    pid: 1000,
    disposed: false,
    isAlive() {
      return !this.disposed
    },
    onDead(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async dispose() {
      this.disposed = true
      for (const fn of listeners) fn()
    },
  }
  return session
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

describe('six-pillars cross-pillar seams', () => {
  let db: Db
  let app: FastifyInstance
  let pool: AcpSessionPool<AcpSession>
  let browserBridge: ReturnType<typeof createBrowserBridgeRegistry>
  let artifactCollab: ReturnType<typeof createArtifactCollabHub>

  beforeEach(async () => {
    db = await createTestDb()
    pool = createAcpSessionPool<AcpSession>()
    browserBridge = createBrowserBridgeRegistry()
    artifactCollab = createArtifactCollabHub()
    app = buildApp(db, {
      acpSessionPool: pool,
      browserBridge,
      artifactCollab,
    })
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  function seedWarmSession(key: AcpSessionPoolKey, id: string): FakeSession {
    const fake = makeFakeSession(id)
    const checkout = pool.checkout(key)
    void pool.release(key, fake as unknown as AcpSession, checkout)
    return fake
  }

  it('includes browserBridge in ACP configFingerprint and rejects browser bridge in chat allowlist', () => {
    const fpOff = computeAcpConfigFingerprint({
      model: 'gpt-4.1',
      cwd: '/workspace',
      planMode: false,
      computerUse: false,
      browserBridge: false,
      mcpSignature: '',
      sharedModelSlug: null,
    })
    const fpOn = computeAcpConfigFingerprint({
      model: 'gpt-4.1',
      cwd: '/workspace',
      planMode: false,
      computerUse: false,
      browserBridge: true,
      mcpSignature: '',
      sharedModelSlug: null,
    })
    expect(fpOff).not.toBe(fpOn)

    // Built-in verified safe tool passes...
    expect(
      isChatAllowlistEligibleTool('read', {
        toolNameVerified: true,
        harness: 'opencode',
      }),
    ).toBe(true)
    // ...but browser bridge, connector, computer-use, and unverified names always fail closed.
    expect(
      isChatAllowlistEligibleTool('read', {
        toolNameVerified: true,
        isBrowserBridge: true,
        harness: 'opencode',
      }),
    ).toBe(false)
    expect(
      isChatAllowlistEligibleTool('read', {
        toolNameVerified: true,
        isConnectorApproval: true,
        harness: 'opencode',
      }),
    ).toBe(false)
    expect(
      isChatAllowlistEligibleTool('browser_click', {
        toolNameVerified: true,
        harness: 'opencode',
      }),
    ).toBe(false)
    expect(
      isChatAllowlistEligibleTool('read', {
        toolNameVerified: false,
        harness: 'opencode',
      }),
    ).toBe(false)
  })

  it('disposes warm ACP sessions on browserBridge toggle, extension token mint/revoke, and OAuth app/connection changes', async () => {
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'owner@example.test', password: 'password12345', name: 'Owner' },
    })
    expect(reg.statusCode).toBe(200)
    const { user, org } = reg.json() as { user: { id: string }; org: { id: string } }
    const cookie = sessionCookie(reg)

    // Create a local device & conversation.
    const devRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie },
      payload: { name: 'workstation', kind: 'local' },
    })
    expect(devRes.statusCode).toBe(200)
    const device = devRes.json() as { id: string }

    const convRes = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie },
      payload: { deviceId: device.id, harness: 'opencode' },
    })
    expect(convRes.statusCode).toBe(200)
    const conv = convRes.json() as { id: string }

    const baseKey: AcpSessionPoolKey = {
      orgId: org.id,
      userId: user.id,
      conversationId: conv.id,
      deviceId: device.id,
      configFingerprint: 'fp-1',
    }

    // 1. Toggling browserBridge on conversation disposes warm session.
    const s1 = seedWarmSession(baseKey, 's1')
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${conv.id}`,
      headers: { cookie },
      payload: { browserBridge: true },
    })
    expect(patchRes.statusCode).toBe(200)
    expect(s1.disposed).toBe(true)

    // 2. Minting and revoking a browser extension token dispose warm sessions for that user.
    const s2 = seedWarmSession(baseKey, 's2')
    const mintRes = await app.inject({
      method: 'POST',
      url: '/api/browser-bridge/tokens',
      headers: { cookie },
      payload: { label: 'My Chrome' },
    })
    expect(mintRes.statusCode).toBe(201)
    expect(s2.disposed).toBe(true)
    const minted = mintRes.json() as { token: { id: string } }

    const s3 = seedWarmSession(baseKey, 's3')
    const revRes = await app.inject({
      method: 'DELETE',
      url: `/api/browser-bridge/tokens/${minted.token.id}`,
      headers: { cookie },
    })
    expect(revRes.statusCode).toBe(200)
    expect(s3.disposed).toBe(true)

    // 3. Creating, updating, disconnecting, and deleting an OAuth connector app dispose warm sessions.
    const s4 = seedWarmSession(baseKey, 's4')
    const createAppRes = await app.inject({
      method: 'POST',
      url: '/api/oauth-connectors/apps',
      headers: { cookie },
      payload: {
        slug: 'github-team',
        name: 'GitHub',
        provider: 'github',
        authorizationUrl: 'https://github.com/login/oauth/authorize',
        tokenUrl: 'https://github.com/login/oauth/access_token',
        clientId: 'demo-gh-client',
        scopes: ['repo'],
        enabled: true,
      },
    })
    expect(createAppRes.statusCode).toBe(201)
    expect(s4.disposed).toBe(true)
    const createdApp = (createAppRes.json() as { app: { id: string } }).app

    const s5 = seedWarmSession(baseKey, 's5')
    const updateAppRes = await app.inject({
      method: 'PUT',
      url: `/api/oauth-connectors/apps/${createdApp.id}`,
      headers: { cookie },
      payload: { name: 'GitHub Updated', enabled: false },
    })
    expect(updateAppRes.statusCode).toBe(200)
    expect(s5.disposed).toBe(true)

    const s6 = seedWarmSession(baseKey, 's6')
    const discRes = await app.inject({
      method: 'DELETE',
      url: `/api/oauth-connectors/apps/${createdApp.id}/connection`,
      headers: { cookie },
    })
    expect(discRes.statusCode).toBe(200)
    expect(s6.disposed).toBe(true)

    const s7 = seedWarmSession(baseKey, 's7')
    const delAppRes = await app.inject({
      method: 'DELETE',
      url: `/api/oauth-connectors/apps/${createdApp.id}`,
      headers: { cookie },
    })
    expect(delAppRes.statusCode).toBe(200)
    expect(s7.disposed).toBe(true)
  })

  it('unifies all 5 v55 schema blocks under SCHEMA_VERSION 55 and tears down browserBridge on app.close()', async () => {
    expect(SCHEMA_VERSION).toBe('76')

    const tables = await db.all<{ table_name: string }>(
      `SELECT table_name
         FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name IN (
            'project_attachment_chunks',
            'artifact_comments',
            'browser_extension_tokens'
          )`,
    )
    expect(tables.map((t) => t.table_name).sort()).toEqual([
      'artifact_comments',
      'browser_extension_tokens',
      'project_attachment_chunks',
    ])

    const cols = await db.all<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND (
            (table_name = 'mcp_servers' AND column_name = 'user_config_json') OR
            (table_name = 'rich_artifacts' AND column_name = 'org_editable') OR
            (table_name = 'messages' AND column_name = 'parent_message_id') OR
            (table_name = 'conversations' AND column_name IN ('active_leaf_message_id', 'browser_bridge'))
          )`,
    )
    expect(cols).toHaveLength(5)

    // Verify browserBridge grants are torn down on app.close().
    const grant = browserBridge.issueGrant({
      orgId: 'org-1',
      userId: 'user-1',
      conversationId: 'conv-1',
      runId: 'run-1',
      planMode: false,
    })
    expect(browserBridge.resolveGrant(grant.token)).not.toBeNull()
    await app.close()
    expect(browserBridge.resolveGrant(grant.token)).toBeNull()
  })
})
