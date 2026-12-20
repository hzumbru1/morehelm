/**
 * Focused tests for backend remediation issues #111, #114, #117, and #119:
 *  - #111: Full `restoreBackup` round-trip with OAuth apps/connections + pre-v49
 *          archive containing duplicate active device grants and pending requests.
 *  - #114: Concurrent refresh deduplication, `expires_at === null` >50m stale refresh,
 *          admin disconnect-only `DELETE /api/oauth-connectors/apps/:id/connections/:userId`,
 *          and rate limiting on `POST /api/oauth-connectors/apps/:id/connect`.
 *  - #117: Combined `MAX_INJECTED_MEMORY_CHARS` budget across rolling summary and
 *          `user_memories`, plus owner-scoped `DELETE /api/memories/summaries/:id`.
 *  - #119: Org-wide daily web-search quota ceiling, failure quota refund via
 *          `refundWebSearchQuotaDb` (REST & MCP), and 7-day opportunistic row pruning.
 */
import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import cookie from '@fastify/cookie'
import { buildApp } from '../src/app.js'
import { createSession, hashPassword } from '../src/auth.js'
import { exportBackup, restoreBackup, validateBackup } from '../src/backup.js'
import { createDb, newId, nowIso, type Db } from '../src/db.js'
import { MAX_INJECTED_MEMORY_CHARS, buildMemoryPromptBlock } from '../src/memories.js'
import {
  exchangeOAuthCode,
  getFreshOAuthAccessToken,
  openOAuthAppSecret,
  resetPendingOAuthStates,
  sealOAuthAppSecret,
  sealOAuthUserToken,
} from '../src/oauth-connectors.js'
import { AUTH_RATE_LIMIT_MAX_ENV, resetRateLimits } from '../src/rate-limit.js'
import {
  WEB_SEARCH_MCP_PATH,
  issueWebSearchGrant,
  registerWebSearchRoutes,
} from '../src/routes/web-search.js'
import {
  WEB_SEARCH_DAILY_QUOTA_ENV,
  WEB_SEARCH_ORG_DAILY_QUOTA_ENV,
  checkAndConsumeWebSearchQuotaDb,
  refundWebSearchQuotaDb,
} from '../src/web-search.js'

const TEST_SECRET_KEY = 'd'.repeat(64)
const ORIGIN = 'http://localhost'
const TEST_PASSWORD = 'correct-horse-battery-staple'

async function seedOrg(db: Db, name: string): Promise<string> {
  const orgId = `org_${newId()}`
  await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)`, [
    orgId,
    name,
    `org-${orgId.slice(-6)}`,
    nowIso(),
  ])
  return orgId
}

async function seedUser(db: Db, orgId: string, role: 'owner' | 'admin' | 'member', label: string) {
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

describe('#111 backup restore round-trip with OAuth connectors and pre-v49 duplicate grants', () => {
  const prevSecret = process.env.INSTANCE_SECRET_KEY
  const prevPriv = process.env.OVERSEEKER_ALLOW_PRIVATE_OAUTH

  beforeEach(() => {
    process.env.INSTANCE_SECRET_KEY = TEST_SECRET_KEY
    process.env.OVERSEEKER_ALLOW_PRIVATE_OAUTH = '1'
  })

  afterEach(() => {
    if (prevSecret === undefined) delete process.env.INSTANCE_SECRET_KEY
    else process.env.INSTANCE_SECRET_KEY = prevSecret
    if (prevPriv === undefined) delete process.env.OVERSEEKER_ALLOW_PRIVATE_OAUTH
    else process.env.OVERSEEKER_ALLOW_PRIVATE_OAUTH = prevPriv
  })

  it('round-trips OAuth apps/connections and reconciles pre-v49 duplicate active grants & pending requests', async () => {
    const source = await createDb(':memory:')
    const targetCurrent = await createDb(':memory:')
    const targetPre49 = await createDb(':memory:')
    const targetSameVersionDup = await createDb(':memory:')

    try {
      const orgId = await seedOrg(source, 'Backup Org')
      const owner = await seedUser(source, orgId, 'owner', 'owner')
      const grantee = await seedUser(source, orgId, 'member', 'grantee')
      const now = nowIso()

      const deviceId = `dev_${newId()}`
      await source.run(
        `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, created_at)
         VALUES ($1, $2, $3, 'Workstation', 'local', 'online', '{}', $4)`,
        [deviceId, orgId, owner.userId, now],
      )

      const appId = `oapp_${newId()}`
      const appSecretCipher = sealOAuthAppSecret('client-secret-roundtrip', orgId, appId)
      await source.run(
        `INSERT INTO oauth_connector_apps
           (id, org_id, slug, name, provider, authorization_url, token_url, client_id,
            client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at)
         VALUES ($1, $2, 'm365', 'Microsoft 365', 'microsoft',
                 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
                 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
                 'cid-1', $3, '["User.Read"]', NULL, 1, $4, $5, $5)`,
        [appId, orgId, appSecretCipher, owner.userId, now],
      )

      const futureExpiry = new Date(Date.now() + 3600_000).toISOString()
      await source.run(
        `INSERT INTO oauth_user_connections
           (org_id, app_id, user_id, access_token_ciphertext, refresh_token_ciphertext,
            token_type, scope, expires_at, account_label, connected_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'Bearer', 'User.Read', $6, NULL, $7, $7)`,
        [
          orgId,
          appId,
          grantee.userId,
          sealOAuthUserToken('access-roundtrip', orgId, appId, grantee.userId),
          sealOAuthUserToken('refresh-roundtrip', orgId, appId, grantee.userId),
          futureExpiry,
          now,
        ],
      )

      // Seed transient v51 rows to verify they are excluded from backup/restore.
      await source.run(
        `INSERT INTO web_search_daily_quotas (org_id, user_id, day_key, count, updated_at)
         VALUES ($1, $2, '2026-12-19', 5, $3)`,
        [orgId, grantee.userId, now],
      )
      await source.run(
        `INSERT INTO oauth_pending_states
           (state_hash, org_id, app_id, user_id, code_verifier, redirect_uri, expires_at)
         VALUES ('hash-transient', $1, $2, $3, 'ver', 'http://localhost/cb', $4)`,
        [orgId, appId, grantee.userId, futureExpiry],
      )

      // 1. Full current-version round-trip restore with OAuth apps + connections.
      const archive = await exportBackup(source)
      expect(archive.tables.web_search_daily_quotas).toBeUndefined()
      expect(archive.tables.oauth_pending_states).toBeUndefined()

      const validatedCurrent = await validateBackup(targetCurrent, archive)
      await restoreBackup(targetCurrent, validatedCurrent)

      const restoredApp = await targetCurrent.get<{ client_secret_ciphertext: string }>(
        `SELECT client_secret_ciphertext FROM oauth_connector_apps WHERE id = $1 AND org_id = $2`,
        [appId, orgId],
      )
      expect(restoredApp).toBeTruthy()
      expect(openOAuthAppSecret(restoredApp!.client_secret_ciphertext, orgId, appId)).toBe(
        'client-secret-roundtrip',
      )

      const fresh = await getFreshOAuthAccessToken(targetCurrent, {
        orgId,
        appId,
        userId: grantee.userId,
      })
      expect(fresh.accessToken).toBe('access-roundtrip')
      expect(await targetCurrent.all('SELECT * FROM web_search_daily_quotas')).toHaveLength(0)
      expect(await targetCurrent.all('SELECT * FROM oauth_pending_states')).toHaveLength(0)

      // 2. Simulated pre-v49 archive with duplicate active grants + duplicate pending requests.
      const pre49 = JSON.parse(JSON.stringify(archive)) as typeof archive
      pre49.manifest.schemaVersion = '48'
      pre49.tables.device_grants = [
        {
          id: 'grant-old',
          org_id: orgId,
          device_id: deviceId,
          grantee_user_id: grantee.userId,
          granted_by_user_id: owner.userId,
          level: 'read',
          reason: 'earlier',
          expires_at: futureExpiry,
          ended_at: null,
          end_reason: null,
          ended_by_user_id: null,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'grant-new',
          org_id: orgId,
          device_id: deviceId,
          grantee_user_id: grantee.userId,
          granted_by_user_id: owner.userId,
          level: 'full',
          reason: 'newer',
          expires_at: futureExpiry,
          ended_at: null,
          end_reason: null,
          ended_by_user_id: null,
          created_at: '2026-02-01T00:00:00.000Z',
          updated_at: '2026-02-01T00:00:00.000Z',
        },
      ]
      pre49.tables.device_grant_requests = [
        {
          id: 'req-old',
          org_id: orgId,
          device_id: deviceId,
          requester_user_id: grantee.userId,
          requested_level: 'read',
          requested_duration_hours: 1,
          reason: 'first ask',
          status: 'pending',
          resolved_by_user_id: null,
          resolved_at: null,
          grant_id: null,
          created_at: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'req-new',
          org_id: orgId,
          device_id: deviceId,
          requester_user_id: grantee.userId,
          requested_level: 'full',
          requested_duration_hours: 2,
          reason: 'second ask',
          status: 'pending',
          resolved_by_user_id: null,
          resolved_at: null,
          grant_id: null,
          created_at: '2026-02-01T00:00:00.000Z',
        },
      ]

      const validatedPre49 = await validateBackup(targetPre49, pre49)
      await restoreBackup(targetPre49, validatedPre49)

      // Both partial unique indexes are recreated before commit.
      const indexes = await targetPre49.all<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes
          WHERE indexname IN ('idx_device_grants_unique_active', 'idx_device_grant_requests_unique_pending')
          ORDER BY indexname`,
      )
      expect(indexes.map((i) => i.indexname)).toEqual([
        'idx_device_grant_requests_unique_pending',
        'idx_device_grants_unique_active',
      ])

      // All restored grants are ended (`revoked`), and duplicate pending requests were reconciled.
      const restoredGrants = await targetPre49.all<{ id: string; ended_at: string | null; end_reason: string | null }>(
        `SELECT id, ended_at, end_reason FROM device_grants ORDER BY id`,
      )
      expect(restoredGrants).toHaveLength(2)
      expect(restoredGrants.every((g) => g.ended_at !== null && g.end_reason === 'revoked')).toBe(true)

      const restoredReqs = await targetPre49.all<{ id: string; status: string }>(
        `SELECT id, status FROM device_grant_requests ORDER BY id`,
      )
      expect(restoredReqs).toEqual([
        { id: 'req-new', status: 'pending' },
        { id: 'req-old', status: 'cancelled' },
      ])

      // Restored OAuth connection still opens cleanly on targetPre49.
      const freshPre49 = await getFreshOAuthAccessToken(targetPre49, {
        orgId,
        appId,
        userId: grantee.userId,
      })
      expect(freshPre49.accessToken).toBe('access-roundtrip')

      // 3. Same-version (>= 49) archive with duplicate active grants still fails the unique index.
      const sameVerDup = JSON.parse(JSON.stringify(archive)) as typeof archive
      sameVerDup.tables.device_grants = pre49.tables.device_grants
      const validatedSameVer = await validateBackup(targetSameVersionDup, sameVerDup)
      await expect(restoreBackup(targetSameVersionDup, validatedSameVer)).rejects.toThrow()
    } finally {
      await source.close()
      await targetCurrent.close()
      await targetPre49.close()
      await targetSameVersionDup.close()
    }
  })
})

describe('#114 OAuth refresh dedup, null-expiry staleness, admin disconnect, and connect rate limit', () => {
  let db: Db
  let app: FastifyInstance
  let orgId: string
  let otherOrgId: string
  let admin: Awaited<ReturnType<typeof seedUser>>
  let memberA: Awaited<ReturnType<typeof seedUser>>
  let memberB: Awaited<ReturnType<typeof seedUser>>
  let otherAdmin: Awaited<ReturnType<typeof seedUser>>
  const prevSecret = process.env.INSTANCE_SECRET_KEY
  const prevPriv = process.env.OVERSEEKER_ALLOW_PRIVATE_OAUTH
  const prevRateMax = process.env[AUTH_RATE_LIMIT_MAX_ENV]

  beforeEach(async () => {
    process.env.INSTANCE_SECRET_KEY = TEST_SECRET_KEY
    process.env.OVERSEEKER_ALLOW_PRIVATE_OAUTH = '1'
    resetPendingOAuthStates()
    resetRateLimits()
    db = await createDb(':memory:')
    orgId = await seedOrg(db, 'OAuth Org 1')
    otherOrgId = await seedOrg(db, 'OAuth Org 2')
    admin = await seedUser(db, orgId, 'owner', 'admin')
    memberA = await seedUser(db, orgId, 'member', 'membera')
    memberB = await seedUser(db, orgId, 'member', 'memberb')
    otherAdmin = await seedUser(db, otherOrgId, 'owner', 'otheradmin')
    app = buildApp(db, { enforceLegalAcceptance: false })
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    resetRateLimits()
    if (prevSecret === undefined) delete process.env.INSTANCE_SECRET_KEY
    else process.env.INSTANCE_SECRET_KEY = prevSecret
    if (prevPriv === undefined) delete process.env.OVERSEEKER_ALLOW_PRIVATE_OAUTH
    else process.env.OVERSEEKER_ALLOW_PRIVATE_OAUTH = prevPriv
    if (prevRateMax === undefined) delete process.env[AUTH_RATE_LIMIT_MAX_ENV]
    else process.env[AUTH_RATE_LIMIT_MAX_ENV] = prevRateMax
  })

  async function createTestOAuthApp() {
    const res = await injectJson(app, admin, 'POST', '/api/oauth-connectors/apps', {
      slug: 'entra-test',
      name: 'Entra Test',
      provider: 'microsoft',
      authorizationUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
      tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
      clientId: 'cid-test',
      clientSecret: 'csec-test',
      scopes: ['offline_access', 'User.Read'],
    })
    expect(res.statusCode).toBe(201)
    const appId = res.json().app.id as string
    const appRow = await db.get<Parameters<typeof exchangeOAuthCode>[1]['app']>(
      `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
              client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
         FROM oauth_connector_apps WHERE id = $1`,
      [appId],
    )
    return { appId, appRow: appRow! }
  }

  it('deduplicates concurrent refreshes and cleans up on error', async () => {
    const { appId, appRow } = await createTestOAuthApp()
    await exchangeOAuthCode(db, {
      app: appRow,
      userId: memberA.userId,
      code: 'c1',
      codeVerifier: 'v1',
      redirectUri: 'http://localhost/api/oauth-connectors/callback',
      fetchFn: async () =>
        new Response(
          JSON.stringify({ access_token: 'old-acc', refresh_token: 'ref-1', expires_in: 1 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    })

    // First, verify a failing concurrent refresh cleans up so later retries succeed.
    let failCalls = 0
    const failingFetch: typeof fetch = async () => {
      failCalls += 1
      await new Promise((r) => setTimeout(r, 20))
      return new Response(JSON.stringify({ error: 'temporarily_unavailable' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      })
    }
    const failResults = await Promise.allSettled([
      getFreshOAuthAccessToken(db, { orgId, appId, userId: memberA.userId, fetchFn: failingFetch }),
      getFreshOAuthAccessToken(db, { orgId, appId, userId: memberA.userId, fetchFn: failingFetch }),
    ])
    expect(failCalls).toBe(1)
    expect(failResults.every((r) => r.status === 'rejected')).toBe(true)

    // Now fire 3 concurrent refreshes that succeed — only 1 token endpoint call should occur.
    let refreshCalls = 0
    const slowRefreshFetch: typeof fetch = async () => {
      refreshCalls += 1
      await new Promise((r) => setTimeout(r, 30))
      return new Response(
        JSON.stringify({
          access_token: 'fresh-dedup-token',
          refresh_token: 'ref-2',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const [r1, r2, r3] = await Promise.all([
      getFreshOAuthAccessToken(db, { orgId, appId, userId: memberA.userId, fetchFn: slowRefreshFetch }),
      getFreshOAuthAccessToken(db, { orgId, appId, userId: memberA.userId, fetchFn: slowRefreshFetch }),
      getFreshOAuthAccessToken(db, { orgId, appId, userId: memberA.userId, fetchFn: slowRefreshFetch }),
    ])
    expect(refreshCalls).toBe(1)
    expect(r1.accessToken).toBe('fresh-dedup-token')
    expect(r2.accessToken).toBe('fresh-dedup-token')
    expect(r3.accessToken).toBe('fresh-dedup-token')
  })

  it('refreshes tokens without expires_at when refresh_token is set and updated_at is >50 minutes old', async () => {
    const { appId, appRow } = await createTestOAuthApp()
    await exchangeOAuthCode(db, {
      app: appRow,
      userId: memberA.userId,
      code: 'c-no-exp',
      codeVerifier: 'v-no-exp',
      redirectUri: 'http://localhost/api/oauth-connectors/callback',
      fetchFn: async () =>
        new Response(
          JSON.stringify({ access_token: 'initial-no-exp', refresh_token: 'ref-no-exp' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    })

    // Fresh (< 50 min old) without expires_at -> no refresh triggered.
    let calls = 0
    const mockRefresh: typeof fetch = async () => {
      calls += 1
      return new Response(
        JSON.stringify({ access_token: 'refreshed-no-exp', refresh_token: 'ref-no-exp-2' }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    const freshCheck = await getFreshOAuthAccessToken(db, {
      orgId,
      appId,
      userId: memberA.userId,
      fetchFn: mockRefresh,
    })
    expect(freshCheck.accessToken).toBe('initial-no-exp')
    expect(calls).toBe(0)

    // Age updated_at to 51 minutes ago -> triggers refresh.
    const staleAt = new Date(Date.now() - 51 * 60_000).toISOString()
    await db.run(
      `UPDATE oauth_user_connections SET updated_at = $1 WHERE org_id = $2 AND app_id = $3 AND user_id = $4`,
      [staleAt, orgId, appId, memberA.userId],
    )
    const refreshed = await getFreshOAuthAccessToken(db, {
      orgId,
      appId,
      userId: memberA.userId,
      fetchFn: mockRefresh,
    })
    expect(calls).toBe(1)
    expect(refreshed.accessToken).toBe('refreshed-no-exp')

    // Immediately calling again uses the newly updated_at timestamp -> no second refresh.
    const afterRefresh = await getFreshOAuthAccessToken(db, {
      orgId,
      appId,
      userId: memberA.userId,
      fetchFn: mockRefresh,
    })
    expect(calls).toBe(1)
    expect(afterRefresh.accessToken).toBe('refreshed-no-exp')
  })

  it('allows org admins to disconnect a member connection (disconnect-only, audited) and denies non-admins / cross-org', async () => {
    const { appId, appRow } = await createTestOAuthApp()
    await exchangeOAuthCode(db, {
      app: appRow,
      userId: memberA.userId,
      code: 'c-disc',
      codeVerifier: 'v-disc',
      redirectUri: 'http://localhost/api/oauth-connectors/callback',
      fetchFn: async () =>
        new Response(
          JSON.stringify({ access_token: 'secret-tok-xyz', refresh_token: 'secret-ref-xyz', expires_in: 3600 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    })

    // Non-admin member cannot disconnect another member.
    const memberDenied = await injectJson(
      app,
      memberB,
      'DELETE',
      `/api/oauth-connectors/apps/${appId}/connections/${memberA.userId}`,
    )
    expect(memberDenied.statusCode).toBe(403)

    // Admin in another org gets 404 and cannot touch org 1's connection.
    const crossOrg = await injectJson(
      app,
      otherAdmin,
      'DELETE',
      `/api/oauth-connectors/apps/${appId}/connections/${memberA.userId}`,
    )
    expect(crossOrg.statusCode).toBe(404)

    // Org 1 owner disconnects Member A's connection.
    const disconnected = await injectJson(
      app,
      admin,
      'DELETE',
      `/api/oauth-connectors/apps/${appId}/connections/${memberA.userId}`,
    )
    expect(disconnected.statusCode).toBe(200)
    expect(disconnected.json()).toEqual({ ok: true, disconnected: true })
    expect(disconnected.body).not.toContain('secret-tok-xyz')
    expect(disconnected.body).not.toContain('secret-ref-xyz')

    const remaining = await db.get<{ user_id: string }>(
      `SELECT user_id FROM oauth_user_connections WHERE org_id = $1 AND app_id = $2 AND user_id = $3`,
      [orgId, appId, memberA.userId],
    )
    expect(remaining).toBeUndefined()

    const audits = await db.all<{ action: string; target_id: string; metadata_json: string }>(
      `SELECT action, target_id, metadata_json
         FROM audit_events
        WHERE org_id = $1 AND action = 'oauth_connector.disconnect'`,
      [orgId],
    )
    expect(audits).toHaveLength(1)
    expect(audits[0]!.target_id).toBe(appId)
    expect(JSON.parse(audits[0]!.metadata_json)).toMatchObject({
      targetUserId: memberA.userId,
      disconnected: true,
    })
  })

  it('rate-limits POST /api/oauth-connectors/apps/:id/connect', async () => {
    const { appId } = await createTestOAuthApp()
    process.env[AUTH_RATE_LIMIT_MAX_ENV] = '3'
    resetRateLimits()

    for (let i = 0; i < 3; i++) {
      const ok = await injectJson(
        app,
        memberA,
        'POST',
        `/api/oauth-connectors/apps/${appId}/connect`,
        {},
      )
      expect(ok.statusCode).toBe(200)
    }

    const throttled = await injectJson(
      app,
      memberA,
      'POST',
      `/api/oauth-connectors/apps/${appId}/connect`,
      {},
    )
    expect(throttled.statusCode).toBe(429)
    expect(throttled.headers['retry-after']).toBeTruthy()
  })
})

describe('#117 shared memory prompt budget and DELETE /api/memories/summaries/:id', () => {
  let db: Db
  let app: FastifyInstance
  let orgId: string
  let owner: Awaited<ReturnType<typeof seedUser>>
  let memberA: Awaited<ReturnType<typeof seedUser>>
  let memberB: Awaited<ReturnType<typeof seedUser>>

  beforeEach(async () => {
    resetRateLimits()
    db = await createDb(':memory:')
    orgId = await seedOrg(db, 'Memory Org')
    owner = await seedUser(db, orgId, 'owner', 'owner')
    memberA = await seedUser(db, orgId, 'member', 'mema')
    memberB = await seedUser(db, orgId, 'member', 'memb')
    app = buildApp(db, { enforceLegalAcceptance: false })
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('shares ONE combined MAX_INJECTED_MEMORY_CHARS budget across rolling summary and user_memories', async () => {
    const now = nowIso()
    // Insert a large rolling summary (3,500 chars) + 15 explicit memories (300 chars each = 4,500 chars).
    await db.run(
      `INSERT INTO memory_summary_versions
         (id, org_id, user_id, version, content, source_from_message_id, source_to_message_id,
          frozen, edited_by_user, created_at)
       VALUES ($1, $2, $3, 1, $4, '', '', 0, 1, $5)`,
      [newId(), orgId, memberA.userId, 'S'.repeat(3_500), now],
    )
    for (let i = 0; i < 15; i++) {
      await db.run(
        `INSERT INTO user_memories
           (id, org_id, user_id, content, category, source, enabled, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'fact', 'user', 1, $5, $5)`,
        [newId(), orgId, memberA.userId, `mem-${i}-${'M'.repeat(290)}`, now],
      )
    }

    const block = await buildMemoryPromptBlock(db, orgId, memberA.userId)
    expect(block).toBeTruthy()
    // Both sections are included without starvation.
    expect(block).toContain('[Rolling memory summary (v1)')
    expect(block).toContain('[Remembered about this user across chats')

    // Extract the injected summary body and memory lines to confirm combined length <= MAX_INJECTED_MEMORY_CHARS.
    const summaryMatch = /\[Rolling memory summary \(v1\)[^\]]*\]\n([\s\S]*?)\n\[End of rolling memory summary\]/.exec(block!)
    const memoryMatch = /\[Remembered about this user across chats[^\]]*\]\n([\s\S]*?)\n\[End of remembered context\]/.exec(block!)
    expect(summaryMatch).toBeTruthy()
    expect(memoryMatch).toBeTruthy()
    const summaryLen = summaryMatch![1]!.length
    const memoryLen = memoryMatch![1]!.length
    expect(summaryLen).toBeLessThanOrEqual(Math.floor(MAX_INJECTED_MEMORY_CHARS / 2))
    expect(memoryLen).toBeGreaterThan(0)
    expect(summaryLen + memoryLen).toBeLessThanOrEqual(MAX_INJECTED_MEMORY_CHARS)

    // Summary-only user (no user_memories) caps cleanly at MAX_INJECTED_MEMORY_CHARS.
    await db.run(
      `INSERT INTO memory_summary_versions
         (id, org_id, user_id, version, content, source_from_message_id, source_to_message_id,
          frozen, edited_by_user, created_at)
       VALUES ($1, $2, $3, 1, $4, '', '', 0, 1, $5)`,
      [newId(), orgId, memberB.userId, 'B'.repeat(5_000), now],
    )
    const bBlock = await buildMemoryPromptBlock(db, orgId, memberB.userId)
    const bSummaryMatch = /\[Rolling memory summary \(v1\)[^\]]*\]\n([\s\S]*?)\n\[End of rolling memory summary\]/.exec(bBlock!)
    expect(bSummaryMatch![1]!.length).toBe(MAX_INJECTED_MEMORY_CHARS)
  })

  it('enforces owner-only DELETE /api/memories/summaries/:id and removes it from prompt injection', async () => {
    const createRes = await injectJson(app, memberA, 'POST', '/api/memories/summaries', {
      content: 'Smoke summary to delete',
    })
    expect(createRes.statusCode).toBe(201)
    const summaryId = createRes.json().summary.id as string

    expect(await buildMemoryPromptBlock(db, orgId, memberA.userId)).toContain(
      'Smoke summary to delete',
    )

    // Unauthenticated -> 401.
    const unauth = await app.inject({
      method: 'DELETE',
      url: `/api/memories/summaries/${summaryId}`,
    })
    expect(unauth.statusCode).toBe(401)

    // Same-org colleague and org owner cannot delete Member A's summary -> 404.
    const bobDel = await injectJson(app, memberB, 'DELETE', `/api/memories/summaries/${summaryId}`)
    expect(bobDel.statusCode).toBe(404)
    const ownerDel = await injectJson(app, owner, 'DELETE', `/api/memories/summaries/${summaryId}`)
    expect(ownerDel.statusCode).toBe(404)

    // Member A deletes their own summary -> 200.
    const selfDel = await injectJson(app, memberA, 'DELETE', `/api/memories/summaries/${summaryId}`)
    expect(selfDel.statusCode).toBe(200)
    expect(selfDel.json()).toEqual({ ok: true })

    // Second delete -> 404.
    const again = await injectJson(app, memberA, 'DELETE', `/api/memories/summaries/${summaryId}`)
    expect(again.statusCode).toBe(404)

    // No longer injected into prompts.
    expect(await buildMemoryPromptBlock(db, orgId, memberA.userId)).toBeNull()
  })
})

describe('#119 web-search org-wide daily quota, provider-error refund, and 7-day pruning', () => {
  const prevSecret = process.env.INSTANCE_SECRET_KEY
  const prevUserQuota = process.env[WEB_SEARCH_DAILY_QUOTA_ENV]
  const prevOrgQuota = process.env[WEB_SEARCH_ORG_DAILY_QUOTA_ENV]

  beforeEach(() => {
    process.env.INSTANCE_SECRET_KEY = TEST_SECRET_KEY
    resetRateLimits()
  })

  afterEach(() => {
    if (prevSecret === undefined) delete process.env.INSTANCE_SECRET_KEY
    else process.env.INSTANCE_SECRET_KEY = prevSecret
    if (prevUserQuota === undefined) delete process.env[WEB_SEARCH_DAILY_QUOTA_ENV]
    else process.env[WEB_SEARCH_DAILY_QUOTA_ENV] = prevUserQuota
    if (prevOrgQuota === undefined) delete process.env[WEB_SEARCH_ORG_DAILY_QUOTA_ENV]
    else process.env[WEB_SEARCH_ORG_DAILY_QUOTA_ENV] = prevOrgQuota
  })

  it('enforces org-wide daily quota ceiling across users while isolating separate orgs, and prunes rows older than 7 days', async () => {
    process.env[WEB_SEARCH_DAILY_QUOTA_ENV] = '10'
    process.env[WEB_SEARCH_ORG_DAILY_QUOTA_ENV] = '3'
    const db = await createDb(':memory:')
    const app = Fastify()
    await app.register(cookie)
    const okFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          results: [{ title: 'Hit', url: 'https://example.com', content: 'Snippet' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    registerWebSearchRoutes(app, db, { fetchFn: okFetch })
    await app.ready()

    try {
      const org1 = await seedOrg(db, 'Search Org 1')
      const org2 = await seedOrg(db, 'Search Org 2')
      const u1a = await seedUser(db, org1, 'owner', 'u1a')
      const u1b = await seedUser(db, org1, 'member', 'u1b')
      const u2a = await seedUser(db, org2, 'owner', 'u2a')

      for (const adminUser of [u1a, u2a]) {
        const cfg = await injectJson(app, adminUser, 'PUT', '/api/web-search/settings', {
          provider: 'searxng',
          baseUrl: 'http://127.0.0.1:8899',
        })
        expect(cfg.statusCode).toBe(200)
      }

      // Seed a stale row (>7 days old) and a recent row (2 days ago) for pruning verification.
      const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60_000).toISOString().slice(0, 10)
      await db.run(
        `INSERT INTO web_search_daily_quotas (org_id, user_id, day_key, count, updated_at)
         VALUES ($1, $2, '2020-01-01', 9, $3), ($1, $2, $4, 2, $3)`,
        [org1, u1a.userId, nowIso(), twoDaysAgo],
      )

      // Org 1 uses 2 slots via u1a and 1 slot via u1b -> reaches org ceiling of 3.
      expect((await injectJson(app, u1a, 'POST', '/api/web-search', { query: 'q1' })).statusCode).toBe(200)
      expect((await injectJson(app, u1a, 'POST', '/api/web-search', { query: 'q2' })).statusCode).toBe(200)
      expect((await injectJson(app, u1b, 'POST', '/api/web-search', { query: 'q3' })).statusCode).toBe(200)

      // 4th search in Org 1 (even by u1b who only used 1 of 10 user quota) hits org ceiling -> 429.
      const orgBlocked = await injectJson(app, u1b, 'POST', '/api/web-search', { query: 'q4' })
      expect(orgBlocked.statusCode).toBe(429)
      expect(orgBlocked.json().error).toMatch(/workspace daily web search quota/i)

      // Org 2 is unaffected by Org 1 hitting its ceiling.
      expect((await injectJson(app, u2a, 'POST', '/api/web-search', { query: 'q-org2' })).statusCode).toBe(200)

      // Stale >7 day row was pruned; 2-day-old row remains intact.
      const staleRow = await db.get(
        `SELECT day_key FROM web_search_daily_quotas WHERE day_key = '2020-01-01'`,
      )
      expect(staleRow).toBeUndefined()
      const recentRow = await db.get<{ count: number }>(
        `SELECT count FROM web_search_daily_quotas WHERE org_id = $1 AND user_id = $2 AND day_key = $3`,
        [org1, u1a.userId, twoDaysAgo],
      )
      expect(recentRow?.count).toBe(2)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('refunds quota when executeWebSearch fails on both REST and MCP paths, and clamps refunds at 0', async () => {
    process.env[WEB_SEARCH_DAILY_QUOTA_ENV] = '1'
    process.env[WEB_SEARCH_ORG_DAILY_QUOTA_ENV] = '5'
    const db = await createDb(':memory:')
    let shouldFail = true
    const flakyFetch: typeof fetch = async () => {
      if (shouldFail) {
        return new Response('upstream outage', { status: 503 })
      }
      return new Response(
        JSON.stringify({
          results: [{ title: 'Recovered', url: 'https://example.com/ok', content: 'ok' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const app = Fastify()
    await app.register(cookie)
    registerWebSearchRoutes(app, db, { fetchFn: flakyFetch })
    await app.ready()

    try {
      const orgId = await seedOrg(db, 'Refund Org')
      const userA = await seedUser(db, orgId, 'owner', 'refunda')
      const userB = await seedUser(db, orgId, 'member', 'refundb')

      const cfg = await injectJson(app, userA, 'PUT', '/api/web-search/settings', {
        provider: 'searxng',
        baseUrl: 'http://127.0.0.1:8899',
      })
      expect(cfg.statusCode).toBe(200)

      // REST path: failing provider call refunds quota so the next successful call succeeds under limit=1.
      shouldFail = true
      const failedRest = await injectJson(app, userA, 'POST', '/api/web-search', { query: 'outage' })
      expect(failedRest.statusCode).toBeGreaterThanOrEqual(500)

      shouldFail = false
      const recoveredRest = await injectJson(app, userA, 'POST', '/api/web-search', { query: 'retry' })
      expect(recoveredRest.statusCode).toBe(200)

      // Now userA has genuinely spent their 1/day quota -> next call is 429.
      const exhausted = await injectJson(app, userA, 'POST', '/api/web-search', { query: 'over' })
      expect(exhausted.statusCode).toBe(429)

      // MCP path: failing provider call refunds quota so retry succeeds under limit=1 for userB.
      const grant = issueWebSearchGrant({
        orgId,
        userId: userB.userId,
        conversationId: 'conv-r',
        runId: 'run-r',
      })
      shouldFail = true
      const failedMcp = await app.inject({
        method: 'POST',
        url: WEB_SEARCH_MCP_PATH,
        headers: { authorization: `Bearer ${grant.token}` },
        payload: {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'web_search', arguments: { query: 'mcp outage' } },
        },
      })
      expect(failedMcp.statusCode).toBe(200)
      expect(failedMcp.json().result.isError).toBe(true)

      shouldFail = false
      const recoveredMcp = await app.inject({
        method: 'POST',
        url: WEB_SEARCH_MCP_PATH,
        headers: { authorization: `Bearer ${grant.token}` },
        payload: {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'web_search', arguments: { query: 'mcp retry' } },
        },
      })
      expect(recoveredMcp.statusCode).toBe(200)
      expect(recoveredMcp.json().result.isError).toBeUndefined()

      // Direct refund helper clamps at 0 even if called multiple times.
      await refundWebSearchQuotaDb(db, orgId, userB.userId)
      await refundWebSearchQuotaDb(db, orgId, userB.userId)
      const q = await checkAndConsumeWebSearchQuotaDb(db, orgId, userB.userId)
      expect(q.allowed).toBe(true)
      expect(q.remaining).toBe(0)
    } finally {
      await app.close()
      await db.close()
    }
  })
})
