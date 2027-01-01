/**
 * Warm ACP session grant-lease tests:
 * - Hub-internal MCP and shared-model grants keep stable Bearer tokens across
 *   follow-up turns so `mcpSignature` and `envSignature` match and warm
 *   OpenCode sessions are reused instead of resetting context every turn.
 * - Grants are still strictly disarmed (`revoke()` -> null/401) between turns.
 * - Any pool invalidation (conversation/user/device/org/global disposal or idle
 *   TTL expiry) rotates leased tokens immediately.
 */
import { describe, expect, it } from 'vitest'
import {
  computeAcpConfigFingerprint,
  computeEnvSignature,
  computeMcpSignature,
  createAcpSessionPool,
  type PoolableAcpSession,
} from '../src/acp/session-pool.js'
import { createSharedModelProxyRegistry } from '../src/shared-models.js'
import { createCadMcpRegistry } from '../src/cad-mcp.js'
import { createAgentBrowserMcpRegistry } from '../src/agent-browser/mcp.js'
import { createConnectorProxyRegistry } from '../src/connector-mcp-proxy.js'
import { issueWebSearchGrant } from '../src/routes/web-search.js'

function fakeSession(): PoolableAcpSession {
  let alive = true
  return {
    sessionId: 'sess-1',
    pid: 1234,
    isAlive: () => alive,
    onDead: () => () => undefined,
    dispose: async () => {
      alive = false
    },
  }
}

describe('warm ACP session grant token leases', () => {
  it('keeps mcpSignature and envSignature identical across turns while disarming between runs', async () => {
    let clock = 1_000_000
    const pool = createAcpSessionPool({ idleTtlMs: 60_000, sweepIntervalMs: 0, now: () => clock })
    const sharedModels = createSharedModelProxyRegistry({ now: () => clock })
    const cad = createCadMcpRegistry({ now: () => clock })
    const browser = createAgentBrowserMcpRegistry()
    const connector = createConnectorProxyRegistry({ now: () => clock })

    try {
      const scope = { orgId: 'o1', userId: 'u1', conversationId: 'c1', deviceId: 'd1' }

      // Turn 1: lease tokens, arm grants, compute fingerprint, park warm session, disarm grants
      const t1Shared = sharedModels.issueGrant({
        ...scope,
        runId: 'run-1',
        slug: 'unsloth',
        modelId: 'qwen4',
        token: pool.leaseSessionGrantToken({ ...scope, slot: 'shared-model' }),
      })
      const t1Ws = issueWebSearchGrant({
        ...scope,
        runId: 'run-1',
        token: pool.leaseSessionGrantToken({ ...scope, slot: 'web-search' }),
      })
      const t1Cad = cad.issueGrant({
        ...scope,
        runId: 'run-1',
        token: pool.leaseSessionGrantToken({ ...scope, slot: 'cad' }),
      })
      const t1Ab = browser.issueGrant({
        ...scope,
        runId: 'run-1',
        planMode: false,
        token: pool.leaseSessionGrantToken({ ...scope, slot: 'agent-browser', prefix: 'mhb_' }),
      })
      const t1Hub = connector.issueGrant({
        ...scope,
        runId: 'run-1',
        connectorKey: 'hub-mcp',
        targetKind: 'hub_mcp',
        slug: 'hub-mcp',
        label: 'Hub MCP',
        planMode: false,
        token: pool.leaseSessionGrantToken({ ...scope, slot: 'connector:hub-mcp' }),
      })
      expect(t1Ab.token.startsWith('mhb_')).toBe(true)

      const fp1 = computeAcpConfigFingerprint({
        harness: 'opencode',
        model: 'shared-unsloth/qwen4',
        cwd: '/tmp',
        planMode: false,
        computerUse: false,
        sharedModelSlug: 'unsloth',
        mcpSignature: computeMcpSignature([
          { type: 'http', name: 'web-search', url: 'http://127.0.0.1:8787/api/web-search/mcp', headers: [{ name: 'Authorization', value: `Bearer ${t1Ws.token}` }] },
          { type: 'http', name: 'morehelm-cad', url: 'http://127.0.0.1:8787/api/cad/mcp', headers: [{ name: 'Authorization', value: `Bearer ${t1Cad.token}` }] },
          { type: 'http', name: 'morehelm-agent-browser', url: 'http://127.0.0.1:8787/api/agent-browser/mcp', headers: [{ name: 'Authorization', value: `Bearer ${t1Ab.token}` }] },
          { type: 'http', name: 'morehelm-hub-mcp', url: 'http://127.0.0.1:8787/api/connectors/mcp', headers: [{ name: 'Authorization', value: `Bearer ${t1Hub.token}` }] },
        ]),
        envSignature: computeEnvSignature({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ apiKey: t1Shared.token }) }),
      })
      const key1 = { ...scope, configFingerprint: fp1 }
      const c1 = pool.checkout(key1)
      expect(c1.session).toBeNull()
      const sess = fakeSession()
      expect(await pool.release(key1, sess, c1)).toBe(true)

      // End of Turn 1: disarm all grants -> tokens must NOT resolve between turns
      t1Shared.revoke()
      t1Ws.revoke()
      t1Cad.revoke()
      t1Ab.revoke()
      t1Hub.revoke()
      expect(sharedModels.resolveGrant(t1Shared.token)).toBeNull()
      expect(cad.resolveGrant(t1Cad.token)).toBeNull()
      expect(browser.lookupGrant(t1Ab.token)).toBeNull()
      expect(connector.resolveGrant(t1Hub.token)).toBeNull()

      // Turn 2 (10s later): same leases -> identical fingerprint -> warm pool HIT, freshly armed for run-2
      clock += 10_000
      const t2Shared = sharedModels.issueGrant({
        ...scope,
        runId: 'run-2',
        slug: 'unsloth',
        modelId: 'qwen4',
        token: pool.leaseSessionGrantToken({ ...scope, slot: 'shared-model' }),
      })
      const t2Ws = issueWebSearchGrant({
        ...scope,
        runId: 'run-2',
        token: pool.leaseSessionGrantToken({ ...scope, slot: 'web-search' }),
      })
      const t2Cad = cad.issueGrant({
        ...scope,
        runId: 'run-2',
        token: pool.leaseSessionGrantToken({ ...scope, slot: 'cad' }),
      })
      const t2Ab = browser.issueGrant({
        ...scope,
        runId: 'run-2',
        planMode: false,
        token: pool.leaseSessionGrantToken({ ...scope, slot: 'agent-browser', prefix: 'mhb_' }),
      })
      const t2Hub = connector.issueGrant({
        ...scope,
        runId: 'run-2',
        connectorKey: 'hub-mcp',
        targetKind: 'hub_mcp',
        slug: 'hub-mcp',
        label: 'Hub MCP',
        planMode: false,
        token: pool.leaseSessionGrantToken({ ...scope, slot: 'connector:hub-mcp' }),
      })
      expect(t2Shared.token).toBe(t1Shared.token)
      expect(t2Ws.token).toBe(t1Ws.token)
      expect(sharedModels.resolveGrant(t2Shared.token)?.runId).toBe('run-2')
      expect(cad.resolveGrant(t2Cad.token)?.runId).toBe('run-2')

      const fp2 = computeAcpConfigFingerprint({
        harness: 'opencode',
        model: 'shared-unsloth/qwen4',
        cwd: '/tmp',
        planMode: false,
        computerUse: false,
        sharedModelSlug: 'unsloth',
        mcpSignature: computeMcpSignature([
          { type: 'http', name: 'web-search', url: 'http://127.0.0.1:8787/api/web-search/mcp', headers: [{ name: 'Authorization', value: `Bearer ${t2Ws.token}` }] },
          { type: 'http', name: 'morehelm-cad', url: 'http://127.0.0.1:8787/api/cad/mcp', headers: [{ name: 'Authorization', value: `Bearer ${t2Cad.token}` }] },
          { type: 'http', name: 'morehelm-agent-browser', url: 'http://127.0.0.1:8787/api/agent-browser/mcp', headers: [{ name: 'Authorization', value: `Bearer ${t2Ab.token}` }] },
          { type: 'http', name: 'morehelm-hub-mcp', url: 'http://127.0.0.1:8787/api/connectors/mcp', headers: [{ name: 'Authorization', value: `Bearer ${t2Hub.token}` }] },
        ]),
        envSignature: computeEnvSignature({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ apiKey: t2Shared.token }) }),
      })
      expect(fp2).toBe(fp1)
      const c2 = pool.checkout({ ...scope, configFingerprint: fp2 })
      expect(c2.session).toBe(sess)
      expect(pool.stats().hits).toBe(1)

      // Disposing conversation/user/org/all or expiring idle TTL immediately rotates the lease
      await pool.disposeForConversation('o1', 'c1')
      const rotatedConv = pool.leaseSessionGrantToken({ ...scope, slot: 'web-search' })
      expect(rotatedConv).not.toBe(t1Ws.token)

      await pool.disposeForUser('o1', 'u1')
      const rotatedUser = pool.leaseSessionGrantToken({ ...scope, slot: 'web-search' })
      expect(rotatedUser).not.toBe(rotatedConv)

      clock += 120_000
      const rotatedIdle = pool.leaseSessionGrantToken({ ...scope, slot: 'web-search' })
      expect(rotatedIdle).not.toBe(rotatedUser)

      await pool.disposeAll()
      const rotatedAll = pool.leaseSessionGrantToken({ ...scope, slot: 'web-search' })
      expect(rotatedAll).not.toBe(rotatedIdle)
    } finally {
      await pool.close()
    }
  })
})
