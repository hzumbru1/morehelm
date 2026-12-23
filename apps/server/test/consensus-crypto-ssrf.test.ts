/**
 * Focused regression tests for Consensus Security Findings:
 *   - [F-C2] & [F-C10.2] & isLoopbackOrUnspecifiedHost (ssrf.ts)
 *   - [F-C3] & [F-G1] lock (settings.ts, oauth-connectors.ts, backup.ts)
 *   - [F-C4] (backup.ts, web-search.ts)
 *   - [F-C5] & [F-C10.3] (db.ts, oauth-connectors.ts, routes/oauth-connectors.ts, routes/activepieces.ts, routes/web-search.ts)
 *   - [F-C6] (activepieces.ts, routes/activepieces.ts)
 *   - [F-C7] & [F-G5] web-search parity (local-providers.ts, web-search.ts, routes/web-search.ts)
 *   - [F-C10.1] & [F-C1] (mcp.ts, routes/mcp.ts)
 */
import { randomBytes } from 'node:crypto'
import net from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import cookie from '@fastify/cookie'
import { buildApp } from '../src/app.js'
import { createSession, hashPassword } from '../src/auth.js'
import {
  assertBackupSecretsReadable,
  exportBackup,
  restoreBackup,
  validateBackup,
  type BackupArchive,
} from '../src/backup.js'
import { createDb, newId, nowIso, SCHEMA_VERSION, type Db } from '../src/db.js'
import { CURRENT_TERMS_VERSION } from '../src/legal-acceptance.js'
import { normalizeLocalProviderBaseUrl } from '../src/local-providers.js'
import {
  mcpServerTargetHash,
  mergeUserMcpCredentials,
  parseMcpStringMap,
  parseMcpUrl,
  sealMcpServerMap,
  userMcpCredentialAad,
  type McpServerDefinition,
  type UserMcpCredentialRow,
} from '../src/mcp.js'
import {
  beginOAuthConnectDb,
  computeOAuthAppIdentityHash,
  consumeOAuthStateDb,
  exchangeOAuthCode,
  getFreshOAuthAccessToken,
  invalidateInFlightOAuthRefreshes,
  oauthUserTokenAad,
  openOAuthUserToken,
  sealOAuthUserToken,
  type OAuthConnectorAppRow,
} from '../src/oauth-connectors.js'
import { probeActivepiecesMcp } from '../src/activepieces.js'
import { AUTH_RATE_LIMIT_MAX_ENV, resetRateLimits } from '../src/rate-limit.js'
import { registerActivepiecesRoutes } from '../src/routes/activepieces.js'
import { registerOAuthConnectorRoutes } from '../src/routes/oauth-connectors.js'
import {
  WEB_SEARCH_MCP_PATH,
  issueWebSearchGrant,
  registerWebSearchRoutes,
  revokeAllWebSearchGrants,
} from '../src/routes/web-search.js'
import {
  INSTANCE_SECRET_KEY_ENV,
  decryptInstanceSecret,
  encryptInstanceSecret,
  grantInstanceAdmin,
  listInstanceAdmins,
  revokeInstanceAdmin,
  transferInstanceAdmin,
} from '../src/settings.js'
import {
  SsrfBlockedError,
  SsrfRedirectError,
  getBlockedIpReason,
  isLoopbackOrUnspecifiedHost,
  ssrfSafeFetch,
  validateOutboundUrl,
} from '../src/ssrf.js'
import { openWebSearchKey, sealWebSearchKey, webSearchKeyAad } from '../src/web-search.js'

const TEST_KEY_HEX = 'a'.repeat(64)
const TEST_KEY_BUF = Buffer.from(TEST_KEY_HEX, 'hex')
const OTHER_KEY_HEX = 'b'.repeat(64)
const ORIGIN = 'http://localhost'
const TEST_PASSWORD = 'correct-horse-battery-staple'

async function seedOrg(db: Db, name = 'Consensus Org'): Promise<string> {
  const orgId = `org_${newId()}`
  await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)`, [
    orgId,
    name,
    `org-${orgId.slice(-6)}`,
    nowIso(),
  ])
  return orgId
}

async function seedUser(
  db: Db,
  orgId: string,
  role: 'owner' | 'admin' | 'member',
  label: string,
) {
  const userId = `u_${newId()}`
  await db.run(
    `INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)`,
    [
      userId,
      `${label}-${userId.slice(-6)}@example.test`,
      label,
      hashPassword(TEST_PASSWORD),
      nowIso(),
    ],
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

function injectJson(
  app: FastifyInstance,
  auth: { cookie: string; csrf: string },
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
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

async function withRawTcpServer(
  onConnection: (socket: net.Socket, rawRequest: string) => void,
  fn: (port: number) => Promise<void>,
): Promise<void> {
  const server = net.createServer((socket) => {
    let buf = ''
    socket.on('data', (chunk) => {
      buf += chunk.toString('latin1')
      if (buf.includes('\r\n\r\n')) {
        onConnection(socket, buf)
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as net.AddressInfo
  try {
    await fn(addr.port)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

describe('[F-C2] & [F-C10.2] & isLoopbackOrUnspecifiedHost (ssrf.ts)', () => {
  it('rejects out-of-range HTTP status (<200 or >599) and malformed response headers cleanly without crashing', async () => {
    // 1. Status 600 -> clean promise rejection (no uncaught RangeError)
    await withRawTcpServer(
      (socket) => {
        socket.end('HTTP/1.1 600 Boom\r\nContent-Length: 0\r\n\r\n')
      },
      async (port) => {
        await expect(
          ssrfSafeFetch(`http://127.0.0.1:${port}/`, { policy: 'device', timeoutMs: 2000 }),
        ).rejects.toThrow(/invalid HTTP status 600/i)
      },
    )

    // 2. Status 999 -> clean promise rejection via status > 599 check
    await withRawTcpServer(
      (socket) => {
        socket.end('HTTP/1.1 999 Overflow\r\nContent-Length: 0\r\n\r\n')
      },
      async (port) => {
        await expect(
          ssrfSafeFetch(`http://127.0.0.1:${port}/`, { policy: 'device', timeoutMs: 2000 }),
        ).rejects.toThrow(/invalid HTTP status 999/i)
      },
    )

    // 2b. Informational 1xx followed by close -> clean rejection, no crash
    await withRawTcpServer(
      (socket) => {
        socket.end('HTTP/1.1 199 Odd\r\nContent-Length: 0\r\n\r\n')
      },
      async (port) => {
        await expect(
          ssrfSafeFetch(`http://127.0.0.1:${port}/`, { policy: 'device', timeoutMs: 2000 }),
        ).rejects.toThrow()
      },
    )

    // 2c. Invalid statusText / control char in res.on('end') and cap==='discard' -> caught & rejected cleanly
    await withRawTcpServer(
      (socket) => {
        socket.end('HTTP/1.1 200 OK\x01Bad\r\nContent-Length: 2\r\n\r\nok')
      },
      async (port) => {
        await expect(
          ssrfSafeFetch(`http://127.0.0.1:${port}/`, { policy: 'device', timeoutMs: 2000 }),
        ).rejects.toThrow()
        await expect(
          ssrfSafeFetch(`http://127.0.0.1:${port}/`, {
            policy: 'device',
            timeoutMs: 2000,
            maxResponseBytes: () => 'discard',
          }),
        ).rejects.toThrow()
      },
    )

    // 3. Throwing maxResponseBytes callback -> caught & rejected cleanly
    await withRawTcpServer(
      (socket) => {
        socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
      },
      async (port) => {
        await expect(
          ssrfSafeFetch(`http://127.0.0.1:${port}/`, {
            policy: 'device',
            timeoutMs: 2000,
            maxResponseBytes: () => {
              throw new Error('custom cap boom')
            },
          }),
        ).rejects.toThrow('custom cap boom')
      },
    )

    // 4. 204 with body bytes -> returns clean 204 Response (null body)
    await withRawTcpServer(
      (socket) => {
        socket.end('HTTP/1.1 204 No Content\r\n\r\n')
      },
      async (port) => {
        const res = await ssrfSafeFetch(`http://127.0.0.1:${port}/`, {
          policy: 'device',
          timeoutMs: 2000,
        })
        expect(res.status).toBe(204)
        expect(await res.text()).toBe('')
      },
    )

    // 5. Normal 200, 404, and 302 (SsrfRedirectError) continue working
    await withRawTcpServer(
      (socket, rawReq) => {
        if (rawReq.startsWith('GET /ok ')) {
          socket.end('HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello')
        } else if (rawReq.startsWith('GET /missing ')) {
          socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 4\r\n\r\nnope')
        } else {
          socket.end('HTTP/1.1 302 Found\r\nLocation: https://example.com\r\nContent-Length: 0\r\n\r\n')
        }
      },
      async (port) => {
        const ok = await ssrfSafeFetch(`http://127.0.0.1:${port}/ok`, { policy: 'device' })
        expect(ok.status).toBe(200)
        expect(await ok.text()).toBe('hello')

        const missing = await ssrfSafeFetch(`http://127.0.0.1:${port}/missing`, { policy: 'device' })
        expect(missing.status).toBe(404)

        await expect(
          ssrfSafeFetch(`http://127.0.0.1:${port}/redir`, { policy: 'device' }),
        ).rejects.toBeInstanceOf(SsrfRedirectError)
      },
    )
  })

  it('throws SsrfBlockedError on malformed rawUrl even when options.validated is supplied', async () => {
    const validated = await validateOutboundUrl('http://127.0.0.1:8080/ok', { policy: 'device' })
    await expect(
      ssrfSafeFetch('not a url', { validated, policy: 'device' }),
    ).rejects.toBeInstanceOf(SsrfBlockedError)
  })

  it('[F-C10.2] blocks NAT64 local-use under private policy and strips case-insensitive Host headers', async () => {
    expect(getBlockedIpReason('64:ff9b:1::1', { policy: 'private' })).toMatch(/NAT64 local-use/i)
    expect(getBlockedIpReason('64:ff9b:1::1', { policy: 'device' })).toMatch(/NAT64 local-use/i)

    let capturedRequest = ''
    await withRawTcpServer(
      (socket, rawReq) => {
        capturedRequest = rawReq
        socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok')
      },
      async (port) => {
        const res = await ssrfSafeFetch(`http://127.0.0.1:${port}/`, {
          policy: 'device',
          headers: {
            Host: 'spoofed.evil.example',
            HOST: 'spoofed2.evil.example',
            'x-custom': 'keep-me',
          },
        })
        expect(res.status).toBe(200)
        const hostLines = capturedRequest
          .split('\r\n')
          .filter((line) => line.toLowerCase().startsWith('host:'))
        expect(hostLines).toHaveLength(1)
        expect(hostLines[0]?.toLowerCase()).toBe(`host: 127.0.0.1:${port}`)
        expect(capturedRequest).not.toContain('spoofed')
        expect(capturedRequest.toLowerCase()).toContain('x-custom: keep-me')
      },
    )
  })

  it('isLoopbackOrUnspecifiedHost matches loopback/unspecified forms and allows non-loopback hosts', () => {
    for (const loopbackUrl of [
      'http://localhost:3001',
      'http://LOCALHOST.:3001',
      'http://sub.localhost:3001',
      'http://127.0.0.1:3001',
      'http://127.255.254.1:3001',
      'http://0.0.0.0:3001',
      'http://0.1.2.3:3001',
      'http://[::1]:3001',
      'http://[::]:3001',
      'http://[::ffff:127.0.0.1]:3001',
      'http://[::ffff:127.10.20.30]:3001',
      'http://[::ffff:0.0.0.0]:3001',
      'http://[::ffff:0.1.2.3]:3001',
    ]) {
      expect(isLoopbackOrUnspecifiedHost(loopbackUrl), loopbackUrl).toBe(true)
    }

    for (const remoteUrl of [
      'http://192.168.1.50:8080',
      'http://10.0.0.5:8080',
      'http://100.64.0.1:8080',
      'https://hub.example.com',
      'http://[fd7a:115c:a1e0::1]:8080',
      'http://[::ffff:192.168.1.50]:8080',
      'not-a-url',
      '',
    ]) {
      expect(isLoopbackOrUnspecifiedHost(remoteUrl), remoteUrl).toBe(false)
    }
  })
})

describe('[F-C3] & [F-G1] lock (settings.ts, oauth-connectors.ts)', () => {
  const prevKey = process.env[INSTANCE_SECRET_KEY_ENV]
  const prevPriv = process.env.OVERSEEKER_ALLOW_PRIVATE_OAUTH

  afterEach(() => {
    if (prevKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = prevKey
    if (prevPriv === undefined) delete process.env.OVERSEEKER_ALLOW_PRIVATE_OAUTH
    else process.env.OVERSEEKER_ALLOW_PRIVATE_OAUTH = prevPriv
  })

  it('refuses v1 ciphertext when an AAD is required while still opening v1 without AAD', () => {
    const v1 = encryptInstanceSecret('legacy-secret', TEST_KEY_BUF)
    expect(v1.startsWith('v1.')).toBe(true)
    expect(decryptInstanceSecret(v1, TEST_KEY_BUF)).toBe('legacy-secret')
    expect(() => decryptInstanceSecret(v1, TEST_KEY_BUF, 'expected-aad')).toThrow(/not bound/i)
  })

  it('serializes concurrent revokeInstanceAdmin calls and preserves >= 1 admin (and transferInstanceAdmin works)', async () => {
    const db = await createDb(':memory:')
    try {
      const orgId = await seedOrg(db)
      const admin1 = await seedUser(db, orgId, 'owner', 'ia1')
      const admin2 = await seedUser(db, orgId, 'admin', 'ia2')
      const target = await seedUser(db, orgId, 'member', 'ia3')
      await grantInstanceAdmin(db, admin1.userId)
      await grantInstanceAdmin(db, admin2.userId)

      const results = await Promise.allSettled([
        revokeInstanceAdmin(db, admin1.userId),
        revokeInstanceAdmin(db, admin2.userId),
      ])
      const fulfilled = results.filter((r) => r.status === 'fulfilled')
      const rejected = results.filter((r) => r.status === 'rejected')
      expect(fulfilled).toHaveLength(1)
      expect(rejected).toHaveLength(1)

      const remaining = await listInstanceAdmins(db)
      expect(remaining).toHaveLength(1)

      await transferInstanceAdmin(db, remaining[0]!.userId, target.userId)
      const afterTransfer = await listInstanceAdmins(db)
      expect(afterTransfer.map((a) => a.userId)).toEqual([target.userId])
    } finally {
      await db.close()
    }
  })

  it('separates OAuth access_token and refresh_token AAD, rejects swapped columns, and upgrades v50 legacy tokens on refresh', async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_KEY_HEX
    process.env.OVERSEEKER_ALLOW_PRIVATE_OAUTH = '1'

    const accAad = oauthUserTokenAad('org-1', 'app-1', 'user-1', 'access_token')
    const refAad = oauthUserTokenAad('org-1', 'app-1', 'user-1', 'refresh_token')
    expect(accAad).not.toBe(refAad)

    const accCipher = sealOAuthUserToken('acc-secret', 'org-1', 'app-1', 'user-1', 'access_token')
    const refCipher = sealOAuthUserToken('ref-secret', 'org-1', 'app-1', 'user-1', 'refresh_token')
    expect(openOAuthUserToken(accCipher, 'org-1', 'app-1', 'user-1', 'access_token')).toBe('acc-secret')
    expect(openOAuthUserToken(refCipher, 'org-1', 'app-1', 'user-1', 'refresh_token')).toBe('ref-secret')
    // Swapping access <-> refresh fails GCM auth
    expect(() =>
      openOAuthUserToken(accCipher, 'org-1', 'app-1', 'user-1', 'refresh_token'),
    ).toThrow()
    expect(() =>
      openOAuthUserToken(refCipher, 'org-1', 'app-1', 'user-1', 'access_token'),
    ).toThrow()

    // Legacy v50 row still opens and lazily upgrades refresh_token_ciphertext on refresh without rotation
    const db = await createDb(':memory:')
    try {
      const orgId = await seedOrg(db)
      const member = await seedUser(db, orgId, 'member', 'legacy-oa')
      const appId = `oapp_${newId()}`
      const now = nowIso()
      await db.run(
        `INSERT INTO oauth_connector_apps
           (id, org_id, slug, name, provider, authorization_url, token_url, client_id,
            client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at)
         VALUES ($1, $2, 'legacy', 'Legacy', 'generic',
                 'http://127.0.0.1:9999/authorize', 'http://127.0.0.1:9999/token',
                 'cid', NULL, '["read"]', NULL, 1, $3, $4, $4)`,
        [appId, orgId, member.userId, now],
      )
      const legacyAccess = sealOAuthUserToken('old-acc', orgId, appId, member.userId)
      const legacyRefresh = sealOAuthUserToken('old-ref', orgId, appId, member.userId)
      const expiredAt = new Date(Date.now() - 60_000).toISOString()
      await db.run(
        `INSERT INTO oauth_user_connections
           (org_id, app_id, user_id, access_token_ciphertext, refresh_token_ciphertext,
            token_type, scope, expires_at, account_label, connected_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'Bearer', 'read', $6, NULL, $7, $7)`,
        [orgId, appId, member.userId, legacyAccess, legacyRefresh, expiredAt, now],
      )

      const refreshed = await getFreshOAuthAccessToken(db, {
        orgId,
        appId,
        userId: member.userId,
        fetchFn: async () =>
          new Response(JSON.stringify({ access_token: 'new-acc', expires_in: 3600 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      })
      expect(refreshed.accessToken).toBe('new-acc')

      const stored = await db.get<{
        access_token_ciphertext: string
        refresh_token_ciphertext: string
      }>(
        `SELECT access_token_ciphertext, refresh_token_ciphertext
           FROM oauth_user_connections
          WHERE org_id = $1 AND app_id = $2 AND user_id = $3`,
        [orgId, appId, member.userId],
      )
      // Upgraded refresh ciphertext must now open strictly under refresh_token AAD and fail access_token AAD
      expect(
        decryptInstanceSecret(
          stored!.refresh_token_ciphertext,
          TEST_KEY_BUF,
          oauthUserTokenAad(orgId, appId, member.userId, 'refresh_token'),
        ),
      ).toBe('old-ref')
      expect(() =>
        openOAuthUserToken(
          stored!.refresh_token_ciphertext,
          orgId,
          appId,
          member.userId,
          'access_token',
        ),
      ).toThrow()
    } finally {
      await db.close()
    }
  })

  it('invalidateInFlightOAuthRefreshes prevents pre-restore in-flight refresh from writing post-restore', async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_KEY_HEX
    process.env.OVERSEEKER_ALLOW_PRIVATE_OAUTH = '1'
    const db = await createDb(':memory:')
    try {
      const orgId = await seedOrg(db)
      const member = await seedUser(db, orgId, 'member', 'inflight')
      const appId = `oapp_${newId()}`
      const now = nowIso()
      await db.run(
        `INSERT INTO oauth_connector_apps
           (id, org_id, slug, name, provider, authorization_url, token_url, client_id,
            client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at)
         VALUES ($1, $2, 'inflight', 'Inflight', 'generic',
                 'http://127.0.0.1:9999/authorize', 'http://127.0.0.1:9999/token',
                 'cid', NULL, '["read"]', NULL, 1, $3, $4, $4)`,
        [appId, orgId, member.userId, now],
      )
      const origAccess = sealOAuthUserToken('orig-acc', orgId, appId, member.userId, 'access_token')
      const origRefresh = sealOAuthUserToken('orig-ref', orgId, appId, member.userId, 'refresh_token')
      await db.run(
        `INSERT INTO oauth_user_connections
           (org_id, app_id, user_id, access_token_ciphertext, refresh_token_ciphertext,
            token_type, scope, expires_at, account_label, connected_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'Bearer', 'read', $6, NULL, $7, $7)`,
        [orgId, appId, member.userId, origAccess, origRefresh, new Date(Date.now() - 60_000).toISOString(), now],
      )

      let releaseFetch!: () => void
      const fetchStarted = new Promise<void>((resolve) => {
        void resolve
      })
      let markStarted!: () => void
      const started = new Promise<void>((resolve) => {
        markStarted = resolve
      })
      const blocked = new Promise<void>((resolve) => {
        releaseFetch = resolve
      })
      void fetchStarted

      const refreshPromise = getFreshOAuthAccessToken(db, {
        orgId,
        appId,
        userId: member.userId,
        fetchFn: async () => {
          markStarted()
          await blocked
          return new Response(JSON.stringify({ access_token: 'stale-post-restore', expires_in: 3600 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
      })
      await started
      invalidateInFlightOAuthRefreshes()
      releaseFetch()

      await expect(refreshPromise).rejects.toThrow(/invalidated/i)
      const rowAfter = await db.get<{ access_token_ciphertext: string }>(
        `SELECT access_token_ciphertext FROM oauth_user_connections WHERE org_id = $1 AND app_id = $2 AND user_id = $3`,
        [orgId, appId, member.userId],
      )
      expect(rowAfter?.access_token_ciphertext).toBe(origAccess)
    } finally {
      await db.close()
    }
  })
})

describe('[F-C4] backup restore with Web Search key & aadTables sealed count integrity', () => {
  const prevKey = process.env[INSTANCE_SECRET_KEY_ENV]

  afterEach(() => {
    if (prevKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = prevKey
  })

  it('round-trips Web Search API key through exportBackup -> restoreBackup, rejects wrong key/transplant/v1, and ignores non-secret ciphertext lookalikes', async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_KEY_HEX
    const source = await createDb(':memory:')
    const target = await createDb(':memory:')
    try {
      const orgId = await seedOrg(source, 'WS Backup Org')
      const owner = await seedUser(source, orgId, 'owner', 'ws-owner')
      const sealedKey = sealWebSearchKey('brave-live-key-999', orgId)
      const now = nowIso()

      await source.run(
        `INSERT INTO web_search_settings (org_id, provider, base_url, api_key_ciphertext, updated_by, updated_at)
         VALUES ($1, 'brave', NULL, $2, $3, $4)`,
        [orgId, sealedKey, owner.userId, now],
      )
      // Non-secret text matching SEALED_VALUE_PATTERN inside an aadTable must NOT skew total or fail restore
      const fakePattern = 'v2.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBB.CCCCCCCC'
      await source.run(
        `INSERT INTO oauth_connector_apps
           (id, org_id, slug, name, provider, authorization_url, token_url, client_id,
            client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at)
         VALUES ($1, $2, 'lookalike', $3, 'generic',
                 'https://auth.example.test/a', 'https://auth.example.test/t',
                 'cid', NULL, '[]', NULL, 1, $4, $5, $5)`,
        [`oapp_${newId()}`, orgId, fakePattern, owner.userId, now],
      )

      const archive = await exportBackup(source)

      // Same key passes validation & full restore
      const validated = await validateBackup(target, archive)
      await restoreBackup(target, validated)
      const restoredRow = await target.get<{
        org_id: string
        provider: string
        base_url: string | null
        api_key_ciphertext: string | null
        updated_at: string
      }>(`SELECT org_id, provider, base_url, api_key_ciphertext, updated_at FROM web_search_settings WHERE org_id = $1`, [
        orgId,
      ])
      expect(restoredRow).toBeTruthy()
      expect(openWebSearchKey(restoredRow!)).toBe('brave-live-key-999')
      expect(webSearchKeyAad(orgId)).toContain('web-search')

      // Wrong key -> 400
      expect(() =>
        assertBackupSecretsReadable(archive, { INSTANCE_SECRET_KEY: OTHER_KEY_HEX }),
      ).toThrow()

      // Transplanted ciphertext to another org_id -> 400
      const transplanted: BackupArchive = JSON.parse(JSON.stringify(archive))
      transplanted.tables.web_search_settings![0]!.org_id = 'org_other'
      expect(() =>
        assertBackupSecretsReadable(transplanted, { INSTANCE_SECRET_KEY: TEST_KEY_HEX }),
      ).toThrow()

      // Unbound v1 ciphertext in web_search_settings -> rejected by BOTH backup & openWebSearchKey
      const v1Key = encryptInstanceSecret('unbound-v1-key', TEST_KEY_BUF)
      const v1Archive: BackupArchive = JSON.parse(JSON.stringify(archive))
      v1Archive.tables.web_search_settings![0]!.api_key_ciphertext = v1Key
      expect(() =>
        assertBackupSecretsReadable(v1Archive, { INSTANCE_SECRET_KEY: TEST_KEY_HEX }),
      ).toThrow()
      expect(
        openWebSearchKey({
          org_id: orgId,
          provider: 'brave',
          base_url: null,
          api_key_ciphertext: v1Key,
          updated_at: now,
        }),
      ).toBeNull()
    } finally {
      await source.close()
      await target.close()
    }
  })
})

describe('[F-C5] & [F-C10.3] OAuth state identity binding, races, disabled-app check & whitespace secrets', () => {
  const prevKey = process.env[INSTANCE_SECRET_KEY_ENV]
  const prevPriv = process.env.OVERSEEKER_ALLOW_PRIVATE_OAUTH

  afterEach(() => {
    if (prevKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = prevKey
    if (prevPriv === undefined) delete process.env.OVERSEEKER_ALLOW_PRIVATE_OAUTH
    else process.env.OVERSEEKER_ALLOW_PRIVATE_OAUTH = prevPriv
    resetRateLimits()
  })

  it('purges pending states on identity edit/disable, fails closed on NULL/mismatched hash, blocks disabled-app token reads, and guards post-exchange race', async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_KEY_HEX
    process.env.OVERSEEKER_ALLOW_PRIVATE_OAUTH = '1'
    resetRateLimits()

    const db = await createDb(':memory:')
    let fetchCalls = 0
    const app = Fastify()
    await app.register(cookie)
    registerOAuthConnectorRoutes(app, db, {
      hubOrigin: ORIGIN,
      fetchFn: async () => {
        fetchCalls += 1
        return new Response(
          JSON.stringify({ access_token: 'tok-ok', refresh_token: 'ref-ok', expires_in: 3600 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })
    await app.ready()

    try {
      expect(SCHEMA_VERSION).toBe('58')
      const orgId = await seedOrg(db)
      const admin = await seedUser(db, orgId, 'owner', 'oa-adm')
      const member = await seedUser(db, orgId, 'member', 'oa-mem')

      const created = await injectJson(app, admin, 'POST', '/api/oauth-connectors/apps', {
        slug: 'gh-oauth',
        name: 'GitHub',
        provider: 'generic',
        authorizationUrl: 'http://127.0.0.1:9999/authorize',
        tokenUrl: 'http://127.0.0.1:9999/token',
        clientId: 'cid-1',
        clientSecret: 'sec-1',
        scopes: ['read'],
      })
      expect(created.statusCode).toBe(201)
      const appId = created.json().app.id as string

      // 1. Start connect -> admin mutates tokenUrl -> pending state deleted & callback fails without calling token endpoint
      const start1 = await injectJson(
        app,
        member,
        'POST',
        `/api/oauth-connectors/apps/${appId}/connect`,
        {},
      )
      expect(start1.statusCode).toBe(200)
      const state1 = new URL(start1.json().authorizeUrl as string).searchParams.get('state')!
      const pendingBefore = await db.get<{ app_identity_hash: string | null }>(
        `SELECT app_identity_hash FROM oauth_pending_states WHERE org_id = $1 AND app_id = $2`,
        [orgId, appId],
      )
      expect(pendingBefore?.app_identity_hash).toMatch(/^[0-9a-f]{64}$/)

      const mutated = await injectJson(app, admin, 'PUT', `/api/oauth-connectors/apps/${appId}`, {
        tokenUrl: 'http://127.0.0.1:9998/token',
      })
      expect(mutated.statusCode).toBe(200)
      expect(
        await db.all(`SELECT state_hash FROM oauth_pending_states WHERE org_id = $1 AND app_id = $2`, [
          orgId,
          appId,
        ]),
      ).toEqual([])

      const cb1 = await injectJson(
        app,
        member,
        'GET',
        `/api/oauth-connectors/callback?state=${encodeURIComponent(state1)}&code=secret-code`,
      )
      expect(cb1.statusCode).toBe(400)
      expect(fetchCalls).toBe(0)

      // 2. Start connect -> admin disables app -> pending state deleted & callback fails
      const start2 = await injectJson(
        app,
        member,
        'POST',
        `/api/oauth-connectors/apps/${appId}/connect`,
        {},
      )
      const state2 = new URL(start2.json().authorizeUrl as string).searchParams.get('state')!
      const disabled = await injectJson(app, admin, 'PUT', `/api/oauth-connectors/apps/${appId}`, {
        enabled: false,
      })
      expect(disabled.statusCode).toBe(200)
      const cb2 = await injectJson(
        app,
        member,
        'GET',
        `/api/oauth-connectors/callback?state=${encodeURIComponent(state2)}&code=secret-code`,
      )
      expect(cb2.statusCode).toBe(400)
      expect(fetchCalls).toBe(0)

      // Re-enable app
      await injectJson(app, admin, 'PUT', `/api/oauth-connectors/apps/${appId}`, { enabled: true })

      // 3. NULL app_identity_hash fails closed in consumeOAuthStateDb
      const appRow = (await db.get<OAuthConnectorAppRow>(
        `SELECT * FROM oauth_connector_apps WHERE id = $1 AND org_id = $2`,
        [appId, orgId],
      ))!
      const nullState = await beginOAuthConnectDb(db, {
        app: appRow,
        userId: member.userId,
        redirectUri: `${ORIGIN}/api/oauth-connectors/callback`,
      })
      await db.run(`UPDATE oauth_pending_states SET app_identity_hash = NULL WHERE org_id = $1`, [
        orgId,
      ])
      await expect(
        consumeOAuthStateDb(db, nullState.state, orgId, member.userId),
      ).rejects.toThrow(/missing app identity/i)

      // 4. Legitimate connect & callback succeeds
      const startOk = await injectJson(
        app,
        member,
        'POST',
        `/api/oauth-connectors/apps/${appId}/connect`,
        {},
      )
      const stateOk = new URL(startOk.json().authorizeUrl as string).searchParams.get('state')!
      const cbOk = await injectJson(
        app,
        member,
        'GET',
        `/api/oauth-connectors/callback?state=${encodeURIComponent(stateOk)}&code=good-code`,
      )
      expect(cbOk.statusCode).toBe(200)
      expect(fetchCalls).toBe(1)

      // Token read works while enabled
      const tokEnabled = await getFreshOAuthAccessToken(db, {
        orgId,
        appId,
        userId: member.userId,
      })
      expect(tokEnabled.accessToken).toBe('tok-ok')

      // Disabling app blocks non-expired (!needsRefresh) token read with ConflictError
      await injectJson(app, admin, 'PUT', `/api/oauth-connectors/apps/${appId}`, { enabled: false })
      await expect(
        getFreshOAuthAccessToken(db, { orgId, appId, userId: member.userId }),
      ).rejects.toThrow(/disabled/i)

      // 5. Post-exchange race: admin mutates app while exchangeOAuthCode is in-flight -> refuses to commit
      await injectJson(app, admin, 'PUT', `/api/oauth-connectors/apps/${appId}`, { enabled: true })
      await db.run(`DELETE FROM oauth_user_connections WHERE org_id = $1 AND app_id = $2`, [
        orgId,
        appId,
      ])
      const liveApp = (await db.get<OAuthConnectorAppRow>(
        `SELECT * FROM oauth_connector_apps WHERE id = $1 AND org_id = $2`,
        [appId, orgId],
      ))!
      let releaseExchange!: () => void
      let markExchangeStarted!: () => void
      const exchangeStarted = new Promise<void>((r) => {
        markExchangeStarted = r
      })
      const exchangeGate = new Promise<void>((r) => {
        releaseExchange = r
      })
      const exchangePromise = exchangeOAuthCode(db, {
        app: liveApp,
        userId: member.userId,
        code: 'race-code',
        codeVerifier: 'race-ver',
        redirectUri: `${ORIGIN}/api/oauth-connectors/callback`,
        expectedAppIdentityHash: computeOAuthAppIdentityHash(liveApp),
        fetchFn: async () => {
          markExchangeStarted()
          await exchangeGate
          return new Response(JSON.stringify({ access_token: 'raced-tok', expires_in: 3600 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
      })
      await exchangeStarted
      await injectJson(app, admin, 'PUT', `/api/oauth-connectors/apps/${appId}`, {
        mcpUrl: 'http://127.0.0.1:9997/mcp',
      })
      releaseExchange()
      await expect(exchangePromise).rejects.toThrow(/changed or was disabled/i)
      expect(
        await db.all(`SELECT user_id FROM oauth_user_connections WHERE org_id = $1 AND app_id = $2`, [
          orgId,
          appId,
        ]),
      ).toEqual([])

      // 6. [F-C10.3] Whitespace-only clientSecret clears secret to NULL rather than sealing ""
      const wsSecret = await injectJson(app, admin, 'PUT', `/api/oauth-connectors/apps/${appId}`, {
        clientSecret: '   ',
      })
      expect(wsSecret.statusCode).toBe(200)
      expect(wsSecret.json().app.hasClientSecret).toBe(false)
      const rowWs = await db.get<{ client_secret_ciphertext: string | null }>(
        `SELECT client_secret_ciphertext FROM oauth_connector_apps WHERE id = $1`,
        [appId],
      )
      expect(rowWs?.client_secret_ciphertext).toBeNull()
    } finally {
      await app.close()
      await db.close()
    }
  })
})

describe('[F-C6] & [F-C10.3] Activepieces SSRF policy, segment-boundary containment, probe rate limit', () => {
  const prevKey = process.env[INSTANCE_SECRET_KEY_ENV]
  const prevRateMax = process.env[AUTH_RATE_LIMIT_MAX_ENV]

  afterEach(() => {
    if (prevKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = prevKey
    if (prevRateMax === undefined) delete process.env[AUTH_RATE_LIMIT_MAX_ENV]
    else process.env[AUTH_RATE_LIMIT_MAX_ENV] = prevRateMax
    resetRateLimits()
  })

  it('enforces public policy when baseUrl is null, device policy & path-prefix when pinned, trims whitespace tokens, and rate-limits probe', async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_KEY_HEX
    process.env[AUTH_RATE_LIMIT_MAX_ENV] = '2'
    resetRateLimits()

    const db = await createDb(':memory:')
    const app = Fastify()
    await app.register(cookie)
    registerActivepiecesRoutes(app, db, {
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: { tools: [{ name: 'list_items', description: 'List items' }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    })
    await app.ready()

    try {
      const orgId = await seedOrg(db)
      const admin = await seedUser(db, orgId, 'owner', 'ap-adm')
      const member = await seedUser(db, orgId, 'member', 'ap-mem')

      // Enable with baseUrl: null -> member cannot target loopback or private RFC1918
      expect(
        (
          await injectJson(app, admin, 'PUT', '/api/activepieces/config', {
            enabled: true,
            baseUrl: null,
          })
        ).statusCode,
      ).toBe(200)

      for (const blocked of [
        'http://127.0.0.1:8080/mcp',
        'http://10.0.0.1:8080/mcp',
        'http://localhost:8080/mcp',
      ]) {
        const res = await injectJson(app, member, 'PUT', '/api/activepieces/connection', {
          mcpUrl: blocked,
        })
        expect(res.statusCode, blocked).toBe(400)
      }

      // Direct probeActivepiecesMcp with default/public policy refuses loopback without fetching
      let called = false
      const pubProbe = await probeActivepiecesMcp(
        'http://127.0.0.1:8080/mcp',
        null,
        async () => {
          called = true
          return new Response('{}', { status: 200 })
        },
        undefined,
        { policy: 'public' },
      )
      expect(pubProbe.ok).toBe(false)
      expect(called).toBe(false)
      expect(pubProbe.error).toMatch(/loopback/i)

      // Admin baseUrl rejects IMDS, 0.0.0.0, query, and hash under device policy + normalizeLocalProviderBaseUrl
      for (const badBase of [
        'http://169.254.169.254/ap',
        'http://0.0.0.0:8080/ap',
        'http://127.0.0.1:8080/ap?x=1',
        'http://127.0.0.1:8080/ap#frag',
        'http://127.0.0.1:8080/ap#',
      ]) {
        const res = await injectJson(app, admin, 'PUT', '/api/activepieces/config', {
          enabled: true,
          baseUrl: badBase,
        })
        expect(res.statusCode, badBase).toBe(400)
      }

      // Admin pins self-hosted loopback baseUrl with path prefix `/ap`
      const pinned = await injectJson(app, admin, 'PUT', '/api/activepieces/config', {
        enabled: true,
        baseUrl: 'http://127.0.0.1:8080/ap',
      })
      expect(pinned.statusCode).toBe(200)

      // Prefix-boundary confusion (`/ap-other`), dot traversal, and IMDS are rejected
      for (const badMcp of [
        'http://127.0.0.1:8080/ap-other',
        'http://127.0.0.1:8080/ap/%2e%2e/secret',
        'http://169.254.169.254/ap/mcp',
        'http://127.0.0.1:8080/ap/mcp#frag',
      ]) {
        const res = await injectJson(app, member, 'PUT', '/api/activepieces/connection', {
          mcpUrl: badMcp,
        })
        expect(res.statusCode, badMcp).toBe(400)
      }

      // Legitimate `/ap/mcp?project=1` (non-secret query param) + whitespace-only token (`[F-C10.3]`)
      const okSave = await injectJson(app, member, 'PUT', '/api/activepieces/connection', {
        mcpUrl: 'http://127.0.0.1:8080/ap/mcp?project=1',
        token: '   ',
      })
      expect(okSave.statusCode).toBe(200)
      expect(okSave.json().hasToken).toBe(false)

      // Probe succeeds twice and hits 429 on the 3rd rapid call
      const p1 = await injectJson(app, member, 'POST', '/api/activepieces/connection/probe')
      expect(p1.statusCode).toBe(200)
      expect(p1.json().ok).toBe(true)
      const p2 = await injectJson(app, member, 'POST', '/api/activepieces/connection/probe')
      expect(p2.statusCode).toBe(200)
      const p3 = await injectJson(app, member, 'POST', '/api/activepieces/connection/probe')
      expect(p3.statusCode).toBe(429)

      // If admin clears baseUrl to null, probing the previously-saved loopback URL fails 400
      resetRateLimits()
      await injectJson(app, admin, 'PUT', '/api/activepieces/config', {
        enabled: true,
        baseUrl: null,
      })
      const pAfterUnpin = await injectJson(app, member, 'POST', '/api/activepieces/connection/probe')
      expect(pAfterUnpin.statusCode).toBe(400)
    } finally {
      await app.close()
      await db.close()
    }
  })
})

describe('[F-C7] & [F-G5] web-search parity & local-provider URL hardening', () => {
  const prevKey = process.env[INSTANCE_SECRET_KEY_ENV]
  const prevRateMax = process.env[AUTH_RATE_LIMIT_MAX_ENV]

  afterEach(() => {
    if (prevKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = prevKey
    if (prevRateMax === undefined) delete process.env[AUTH_RATE_LIMIT_MAX_ENV]
    else process.env[AUTH_RATE_LIMIT_MAX_ENV] = prevRateMax
    resetRateLimits()
    revokeAllWebSearchGrants()
  })

  it('rejects #fragment and ?query by default in normalizeLocalProviderBaseUrl while allowing ?query only when opted in', () => {
    expect(normalizeLocalProviderBaseUrl('http://127.0.0.1:8080/x#')).toBeNull()
    expect(normalizeLocalProviderBaseUrl('http://127.0.0.1:8080/x#frag')).toBeNull()
    expect(normalizeLocalProviderBaseUrl('http://127.0.0.1:8080/x?a=b')).toBeNull()
    expect(normalizeLocalProviderBaseUrl('http://127.0.0.1:8080/x?')).toBeNull()
    expect(normalizeLocalProviderBaseUrl('http://127.0.0.1:8080/v1')).toBe('http://127.0.0.1:8080/v1')
    expect(
      normalizeLocalProviderBaseUrl('http://127.0.0.1:8080/mcp?project=1', { allowQuery: true }),
    ).toBe('http://127.0.0.1:8080/mcp?project=1')
    expect(
      normalizeLocalProviderBaseUrl('http://127.0.0.1:8080/mcp?project=1#frag', { allowQuery: true }),
    ).toBeNull()
  })

  it('enforces device policy, rate limiting, whitespace trim, sanitized MCP errors, terms/recovery checks, and revokeAllWebSearchGrants', async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_KEY_HEX
    process.env[AUTH_RATE_LIMIT_MAX_ENV] = '2'
    resetRateLimits()

    const db = await createDb(':memory:')
    let fetchMode: 'ok' | 'crash' = 'crash'
    const app = Fastify()
    await app.register(cookie)
    registerWebSearchRoutes(app, db, {
      enforceLegalAcceptance: true,
      fetchFn: async () => {
        if (fetchMode === 'crash') {
          throw new Error('connect ECONNREFUSED 10.99.88.77:8899 secret-internal-host')
        }
        return new Response(
          JSON.stringify({
            results: [{ title: 'Clean', url: 'https://example.com', content: 'ok' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })
    await app.ready()

    try {
      const orgId = await seedOrg(db)
      const admin = await seedUser(db, orgId, 'owner', 'ws-adm')

      // Rejects fragment, query, and 0.0.0.0 (policy: 'device')
      for (const bad of [
        'http://127.0.0.1:8899/x#',
        'http://127.0.0.1:8899/x?a=b',
        'http://0.0.0.0:8899',
        'http://169.254.169.254',
      ]) {
        const res = await injectJson(app, admin, 'PUT', '/api/web-search/settings', {
          provider: 'searxng',
          baseUrl: bad,
        })
        expect(res.statusCode, bad).toBe(400)
      }

      // Clean loopback SearXNG + whitespace-only apiKey clears key ([F-C10.3])
      const cfg = await injectJson(app, admin, 'PUT', '/api/web-search/settings', {
        provider: 'searxng',
        baseUrl: 'http://127.0.0.1:8899',
        apiKey: '   ',
      })
      expect(cfg.statusCode).toBe(200)
      expect(cfg.json().hasApiKey).toBe(false)

      // Repeated failing POST /api/web-search calls hit 429 even though quota is refunded
      const f1 = await injectJson(app, admin, 'POST', '/api/web-search', { query: 'fail1' })
      expect(f1.statusCode).toBe(500)
      const f2 = await injectJson(app, admin, 'POST', '/api/web-search', { query: 'fail2' })
      expect(f2.statusCode).toBe(500)
      const f3 = await injectJson(app, admin, 'POST', '/api/web-search', { query: 'fail3' })
      expect(f3.statusCode).toBe(429)

      // MCP grant: unaccepted terms -> isError + grant revoked
      const grantNoTerms = issueWebSearchGrant({
        orgId,
        userId: admin.userId,
        conversationId: 'c1',
        runId: 'r1',
      })
      const noTermsRes = await app.inject({
        method: 'POST',
        url: WEB_SEARCH_MCP_PATH,
        headers: { authorization: `Bearer ${grantNoTerms.token}` },
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'web_search', arguments: { query: 'test' } },
        },
      })
      expect(noTermsRes.statusCode).toBe(200)
      expect(noTermsRes.json().result.isError).toBe(true)
      expect(noTermsRes.json().result.content[0].text).toMatch(/terms/i)
      // Grant was revoked -> subsequent call returns 401
      const afterNoTerms = await app.inject({
        method: 'POST',
        url: WEB_SEARCH_MCP_PATH,
        headers: { authorization: `Bearer ${grantNoTerms.token}` },
        payload: { jsonrpc: '2.0', id: 2, method: 'ping' },
      })
      expect(afterNoTerms.statusCode).toBe(401)

      // Accept current terms -> unexpected internal error is sanitized
      await db.run(
        `INSERT INTO legal_acceptances (user_id, org_id, terms_version, accepted_at, accepted_ip)
         VALUES ($1, $2, $3, $4, '127.0.0.1')`,
        [admin.userId, orgId, CURRENT_TERMS_VERSION, nowIso()],
      )
      const grant1 = issueWebSearchGrant({
        orgId,
        userId: admin.userId,
        conversationId: 'c1',
        runId: 'r2',
      })
      const crashRes = await app.inject({
        method: 'POST',
        url: WEB_SEARCH_MCP_PATH,
        headers: { authorization: `Bearer ${grant1.token}` },
        payload: {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'web_search', arguments: { query: 'boom' } },
        },
      })
      expect(crashRes.statusCode).toBe(200)
      expect(crashRes.json().result.isError).toBe(true)
      expect(crashRes.json().result.content[0].text).toBe('web search failed')
      expect(crashRes.body).not.toContain('10.99.88.77')
      expect(crashRes.body).not.toContain('secret-internal-host')

      // Legitimate call succeeds once upstream recovers
      fetchMode = 'ok'
      const okMcp = await app.inject({
        method: 'POST',
        url: WEB_SEARCH_MCP_PATH,
        headers: { authorization: `Bearer ${grant1.token}` },
        payload: {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'web_search', arguments: { query: 'good' } },
        },
      })
      expect(okMcp.statusCode).toBe(200)
      expect(okMcp.json().result.isError).toBeUndefined()

      // Pending recovery hold blocks MCP tools/call and revokes grant
      await db.run(
        `INSERT INTO account_recoveries
           (id, token_hash, user_id, org_id, created_by, reset_password, clear_totp,
            proof, attempts, pending_totp_secret_ciphertext, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $3, 1, 0, 'admin', 0, NULL, $5, $6)`,
        [
          `rec_${newId()}`,
          'rec-hash-1',
          admin.userId,
          orgId,
          new Date(Date.now() + 3600_000).toISOString(),
          nowIso(),
        ],
      )
      const recRes = await app.inject({
        method: 'POST',
        url: WEB_SEARCH_MCP_PATH,
        headers: { authorization: `Bearer ${grant1.token}` },
        payload: {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'web_search', arguments: { query: 'blocked' } },
        },
      })
      expect(recRes.statusCode).toBe(200)
      expect(recRes.json().result.isError).toBe(true)
      expect(recRes.json().result.content[0].text).toMatch(/recovery/i)

      // revokeAllWebSearchGrants invalidates all active grants immediately
      const grant2 = issueWebSearchGrant({
        orgId,
        userId: admin.userId,
        conversationId: 'c2',
        runId: 'r3',
      })
      revokeAllWebSearchGrants()
      const afterRevokeAll = await app.inject({
        method: 'POST',
        url: WEB_SEARCH_MCP_PATH,
        headers: { authorization: `Bearer ${grant2.token}` },
        payload: { jsonrpc: '2.0', id: 6, method: 'ping' },
      })
      expect(afterRevokeAll.statusCode).toBe(401)
    } finally {
      await app.close()
      await db.close()
    }
  })
})

describe('[F-C10.1] & [F-C1] MCP URL credentials, type enforcement, CRLF/hop-by-hop headers & env filtering', () => {
  const prevKey = process.env[INSTANCE_SECRET_KEY_ENV]

  afterEach(() => {
    if (prevKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = prevKey
  })

  it('rejects embedded URL credentials in parseMcpUrl and splits parseMcpStringMap validation by kind', () => {
    expect(parseMcpUrl('https://user:pass@mcp.example.com/sse')).toBeNull()
    expect(parseMcpUrl('https://user@mcp.example.com/sse')).toBeNull()
    expect(parseMcpUrl('https://:pass@mcp.example.com/sse')).toBeNull()
    expect(parseMcpUrl('https://mcp.example.com/sse')).toBe('https://mcp.example.com/sse')

    const pem = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADAN\n-----END PRIVATE KEY-----'
    expect(parseMcpStringMap({ MY_PEM: pem }, 'environment')).toEqual({ MY_PEM: pem })
    expect(parseMcpStringMap({ BAD: 'abc\0def' }, 'environment')).toBeNull()
    expect(parseMcpStringMap({ Authorization: 'Bearer ok' }, 'headers')).toEqual({
      Authorization: 'Bearer ok',
    })
    expect(parseMcpStringMap({ 'X-Inject': 'a\r\nEvil: 1' }, 'headers')).toBeNull()
    expect(parseMcpStringMap({ 'X-Ctrl': 'a\x00b' }, 'headers')).toBeNull()
    expect(parseMcpStringMap({ 'X-Del': 'a\x7fb' }, 'headers')).toBeNull()
  })

  it('enforces MCP URL creds, orgServer.type, hop-by-hop/CRLF headers, and dangerous env keys in routes and mergeUserMcpCredentials', async () => {
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_KEY_HEX
    const db = await createDb(':memory:')
    const app = buildApp(db, {
      enforceLegalAcceptance: false,
      mcpDnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    })
    await app.ready()

    try {
      const orgId = await seedOrg(db)
      const admin = await seedUser(db, orgId, 'owner', 'mcp-adm')
      const member = await seedUser(db, orgId, 'member', 'mcp-mem')

      // Rejects user:pass@ in remote MCP URL
      const credUrl = await injectJson(app, admin, 'PUT', '/api/mcp/servers/bad-remote', {
        type: 'remote',
        url: 'https://user:pass@mcp.example.com/sse',
      })
      expect(credUrl.statusCode).toBe(400)

      // Clean remote MCP server succeeds and GET exposes no secrets
      const okRemote = await injectJson(app, admin, 'PUT', '/api/mcp/servers/linear', {
        type: 'remote',
        url: 'https://mcp.example.com/sse',
        headers: { Authorization: 'Bearer org-tok' },
      })
      expect(okRemote.statusCode).toBe(200)
      const listRes = await injectJson(app, member, 'GET', '/api/mcp/servers')
      expect(listRes.statusCode).toBe(200)
      expect(listRes.body).not.toContain('org-tok')

      // Clean local MCP server succeeds
      const okLocal = await injectJson(app, admin, 'PUT', '/api/mcp/servers/github', {
        type: 'local',
        command: ['npx', '-y', 'gh-mcp'],
        environment: { SHARED: '1' },
      })
      expect(okLocal.statusCode).toBe(200)

      // Type mismatch on PUT /api/account/mcp-credentials/:name -> 400
      expect(
        (
          await injectJson(app, member, 'PUT', '/api/account/mcp-credentials/linear', {
            environment: { TOKEN: 'x' },
          })
        ).statusCode,
      ).toBe(400)
      expect(
        (
          await injectJson(app, member, 'PUT', '/api/account/mcp-credentials/github', {
            headers: { Authorization: 'Bearer x' },
          })
        ).statusCode,
      ).toBe(400)

      // Hop-by-hop / Host / CRLF headers rejected on remote credentials
      for (const badHeaders of [
        { Host: 'evil.example' },
        { 'Transfer-Encoding': 'chunked' },
        { 'Content-Length': '0' },
        { Connection: 'keep-alive' },
        { Upgrade: 'websocket' },
        { TE: 'trailers' },
        { Trailer: 'X-Foo' },
        { 'X-Test': 'val\r\nInjected: yes' },
      ]) {
        const res = await injectJson(app, member, 'PUT', '/api/account/mcp-credentials/linear', {
          headers: badHeaders,
        })
        expect(res.statusCode, JSON.stringify(badHeaders)).toBe(400)
      }

      // Valid remote header override succeeds
      const goodHdr = await injectJson(app, member, 'PUT', '/api/account/mcp-credentials/linear', {
        headers: { Authorization: 'Bearer member-tok' },
      })
      expect(goodHdr.statusCode).toBe(200)

      // Dangerous env keys and NUL values rejected on local credentials
      for (const badEnv of [
        { NODE_OPTIONS: '--require /tmp/evil.js' },
        { LD_PRELOAD: '/tmp/evil.so' },
        { DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib' },
        { BASH_ENV: '/tmp/evil.sh' },
        { PATH: '/tmp/evil' },
        { GITHUB_TOKEN: 'abc\0def' },
      ]) {
        const res = await injectJson(app, member, 'PUT', '/api/account/mcp-credentials/github', {
          environment: badEnv,
        })
        expect(res.statusCode, JSON.stringify(badEnv)).toBe(400)
      }

      // Legitimate API-key override + multiline PEM pass
      const pem = '-----BEGIN PRIVATE KEY-----\nLINE1\nLINE2\n-----END PRIVATE KEY-----'
      const goodEnv = await injectJson(app, member, 'PUT', '/api/account/mcp-credentials/github', {
        environment: { GITHUB_TOKEN: 'ghp_legit_123', APP_PEM: pem },
      })
      expect(goodEnv.statusCode).toBe(200)

      // Defense-in-depth in mergeUserMcpCredentials strips dangerous env keys & hop-by-hop headers
      const localDef: McpServerDefinition = {
        name: 'github',
        type: 'local',
        command: ['npx', '-y', 'gh-mcp'],
        url: null,
        environment: { SHARED: '1' },
        headers: {},
        enabled: true,
      }
      const localCred: UserMcpCredentialRow = {
        org_id: orgId,
        user_id: member.userId,
        server_name: 'github',
        environment_ciphertext: sealMcpServerMap(
          { NODE_OPTIONS: '--inspect', LD_PRELOAD: '/x.so', GITHUB_TOKEN: 'ghp_ok' },
          userMcpCredentialAad({
            orgId,
            userId: member.userId,
            serverName: 'github',
            field: 'environment',
          }),
        ),
        headers_ciphertext: sealMcpServerMap(
          { Authorization: 'should-not-merge-on-local' },
          userMcpCredentialAad({
            orgId,
            userId: member.userId,
            serverName: 'github',
            field: 'headers',
          }),
        ),
        definition_sha256: mcpServerTargetHash(localDef),
        updated_at: nowIso(),
      }
      const mergedLocal = mergeUserMcpCredentials(localDef, localCred)!
      expect(mergedLocal.environment).toEqual({ SHARED: '1', GITHUB_TOKEN: 'ghp_ok' })
      expect(mergedLocal.headers).toEqual({})

      const remoteDef: McpServerDefinition = {
        name: 'linear',
        type: 'remote',
        command: null,
        url: 'https://mcp.example.com/sse',
        environment: {},
        headers: { 'X-Org': '1' },
        enabled: true,
      }
      const remoteCred: UserMcpCredentialRow = {
        org_id: orgId,
        user_id: member.userId,
        server_name: 'linear',
        environment_ciphertext: sealMcpServerMap(
          { GITHUB_TOKEN: 'should-not-merge-on-remote' },
          userMcpCredentialAad({
            orgId,
            userId: member.userId,
            serverName: 'linear',
            field: 'environment',
          }),
        ),
        headers_ciphertext: sealMcpServerMap(
          { Host: 'evil.example', 'Transfer-Encoding': 'chunked', Authorization: 'Bearer ok' },
          userMcpCredentialAad({
            orgId,
            userId: member.userId,
            serverName: 'linear',
            field: 'headers',
          }),
        ),
        definition_sha256: mcpServerTargetHash(remoteDef),
        updated_at: nowIso(),
      }
      const mergedRemote = mergeUserMcpCredentials(remoteDef, remoteCred)!
      expect(mergedRemote.headers).toEqual({ 'X-Org': '1', Authorization: 'Bearer ok' })
      expect(mergedRemote.environment).toEqual({})
    } finally {
      await app.close()
      await db.close()
    }
  })
})
