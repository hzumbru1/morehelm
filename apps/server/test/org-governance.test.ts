/**
 * Org Governance Pack tests (schema v35).
 *
 * Covers:
 *   - Role gating (owners/admins update; members read safe view)
 *   - Mandatory org instructions prompt block (null when empty)
 *   - Feature policy enforcement: allowComputerUse, allowEphemeralChats,
 *     allowOrgArtifactLinks, allowedModels
 *   - Per-user monthly token quota enforcement (429)
 *   - Require SSO login enforcement blocking password login (403)
 *   - Conversation retention cold archival (`POST /api/org/governance/archive-retention`)
 *   - Real-time HMAC-signed SIEM audit webhook delivery
 */
import { createHmac } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import {
  MAX_SIEM_QUEUE_PER_ORG,
  buildMandatoryOrgInstructionsBlock,
  deliverAuditToSiem,
  getSiemDeliveryStats,
  invalidateSiemConfigCache,
  archiveAllOrgsInactiveConversations,
  archiveInactiveConversations,
  reserveUserQuotaRun,
  startConversationRetentionScheduler,
  stopSiemDeliveryQueue,
} from '../src/org-governance.js'
import { createRunRegistry } from '../src/runs.js'
import { createComputerUseRegistry } from '../src/computer-use.js'

interface FakeSiemServer {
  url: string
  received: Array<{ signature: string | undefined; rawBody: string; body: Record<string, unknown> }>
  close(): Promise<void>
}

async function startFakeSiem(): Promise<FakeSiemServer> {
  const received: FakeSiemServer['received'] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      let body: Record<string, unknown> = {}
      try {
        body = JSON.parse(rawBody) as Record<string, unknown>
      } catch {
        /* ignore */
      }
      received.push({
        signature: typeof req.headers['x-overseeker-signature'] === 'string'
          ? req.headers['x-overseeker-signature']
          : undefined,
        rawBody,
        body,
      })
      res.writeHead(200)
      res.end('ok')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return {
    url: `http://127.0.0.1:${port}/siem`,
    received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function signup(app: FastifyInstance, email: string, name: string, orgName: string) {
  resetRateLimits()
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, name, password: 'Password123!', orgName },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { user: body.user, org: body.org, headers: { cookie: sessionCookie(res) } }
}

async function addMember(app: FastifyInstance, db: Db, orgId: string, email: string, name: string) {
  resetRateLimits()
  const prev = process.env[ALLOW_REGISTRATION_ENV]
  process.env[ALLOW_REGISTRATION_ENV] = '1'
  try {
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, name, password: 'Password123!' },
    })
    expect(reg.statusCode).toBe(200)
    const body = reg.json() as { user: { id: string } }
    await db.run('DELETE FROM memberships WHERE user_id = $1', [body.user.id])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      orgId,
      body.user.id,
      'member',
    ])
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: 'Password123!' },
    })
    expect(login.statusCode).toBe(200)
    return { user: body.user, headers: { cookie: sessionCookie(login) } }
  } finally {
    if (prev === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = prev
  }
}

describe('org governance pack (#16)', () => {
  let siem: FakeSiemServer
  const prevSecret = process.env.INSTANCE_SECRET_KEY
  const prevAllowPrivate = process.env.OVERSEEKER_SIEM_ALLOW_PRIVATE
  const prevOidcIssuer = process.env.OIDC_ISSUER
  const prevOidcClientId = process.env.OIDC_CLIENT_ID

  beforeAll(async () => {
    process.env.INSTANCE_SECRET_KEY = 'c'.repeat(64)
    process.env.OVERSEEKER_SIEM_ALLOW_PRIVATE = '1'
    siem = await startFakeSiem()
  })

  afterAll(async () => {
    await siem.close()
    if (prevSecret === undefined) delete process.env.INSTANCE_SECRET_KEY
    else process.env.INSTANCE_SECRET_KEY = prevSecret
    if (prevAllowPrivate === undefined) delete process.env.OVERSEEKER_SIEM_ALLOW_PRIVATE
    else process.env.OVERSEEKER_SIEM_ALLOW_PRIVATE = prevAllowPrivate
    if (prevOidcIssuer === undefined) delete process.env.OIDC_ISSUER
    else process.env.OIDC_ISSUER = prevOidcIssuer
    if (prevOidcClientId === undefined) delete process.env.OIDC_CLIENT_ID
    else process.env.OIDC_CLIENT_ID = prevOidcClientId
  })

  it('enforces org feature toggles, allowed models, mandatory instructions, per-user quotas, SSO-only login, retention cold archival, and SIEM webhooks', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const alice = await signup(app, 'gov-alice@example.com', 'Alice', 'Gov Corp')
      const bob = await addMember(app, db, alice.org.id, 'gov-bob@example.com', 'Bob')

      // Default org has no mandatory instructions
      expect(await buildMandatoryOrgInstructionsBlock(db, alice.org.id)).toBeNull()

      // Member cannot update governance -> 403
      const bobPut = await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers: bob.headers,
        payload: { allowEphemeralChats: false },
      })
      expect(bobPut.statusCode).toBe(403)

      // Owner configures governance policies + signed SIEM webhook
      const webhookSecret = 'siem-hmac-secret-xyz'
      const govPut = await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers: alice.headers,
        payload: {
          mandatoryInstructions: 'Never include PII or customer SSNs in outputs.',
          allowComputerUse: false,
          allowEphemeralChats: false,
          allowOrgArtifactLinks: false,
          allowedModels: ['openai/gpt-4.1-mini'],
          perUserMonthlyTokenLimit: 1000,
          conversationRetentionDays: 30,
          siemWebhookUrl: siem.url,
          siemWebhookSecret: webhookSecret,
        },
      })
      expect(govPut.statusCode).toBe(200)
      expect(govPut.body).not.toContain(webhookSecret)
      expect(govPut.json()).toMatchObject({
        allowComputerUse: false,
        allowEphemeralChats: false,
        allowOrgArtifactLinks: false,
        allowedModels: ['openai/gpt-4.1-mini'],
        perUserMonthlyTokenLimit: 1000,
        conversationRetentionDays: 30,
        siemWebhookUrl: siem.url,
        hasSiemWebhookSecret: true,
      })

      // Mandatory org instructions block is active
      const block = await buildMandatoryOrgInstructionsBlock(db, alice.org.id)
      expect(block).toContain('Never include PII or customer SSNs')

      // Register devices for Alice
      const localDev = (
        await app.inject({
          method: 'POST',
          url: '/api/devices',
          headers: alice.headers,
          payload: { name: 'Local', kind: 'local' },
        })
      ).json() as { id: string }

      const otDev = (
        await app.inject({
          method: 'POST',
          url: '/api/devices',
          headers: alice.headers,
          payload: {
            name: 'Remote',
            kind: 'open-terminal',
            baseUrl: 'http://127.0.0.1:19999',
            token: 't',
          },
        })
      ).json() as { id: string }

      // 1. Computer use blocked -> 403
      const blockedCu = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: alice.headers,
        payload: { deviceId: otDev.id, harness: 'mock', computerUse: true },
      })
      expect(blockedCu.statusCode).toBe(403)

      // 2. Disallowed model blocked -> 403; allowed model -> 200
      const blockedModel = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: alice.headers,
        payload: { deviceId: localDev.id, harness: 'mock', model: 'anthropic/claude-opus-4' },
      })
      expect(blockedModel.statusCode).toBe(403)

      const allowedConvRes = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: alice.headers,
        payload: { deviceId: localDev.id, harness: 'mock', model: 'openai/gpt-4.1-mini' },
      })
      expect(allowedConvRes.statusCode).toBe(200)
      const conv = allowedConvRes.json() as { id: string }

      // 3. Ephemeral chat blocked -> 403
      const blockedEph = await app.inject({
        method: 'POST',
        url: '/api/ephemeral/conversations',
        headers: alice.headers,
        payload: { deviceId: localDev.id, harness: 'mock' },
      })
      expect(blockedEph.statusCode).toBe(403)

      // 4. Org artifact publish blocked -> 403
      const art = (
        await app.inject({
          method: 'POST',
          url: '/api/artifacts',
          headers: alice.headers,
          payload: { kind: 'document', title: 'Doc', content: '# Hi' },
        })
      ).json() as { id: string }
      const blockedPub = await app.inject({
        method: 'POST',
        url: `/api/artifacts/${art.id}/publish`,
        headers: alice.headers,
      })
      expect(blockedPub.statusCode).toBe(403)

      // 5. Per-user monthly token quota enforcement (429 when Alice already used >= 1000 tokens this month)
      await db.run(
        `INSERT INTO usage_events (id, org_id, conversation_id, user_id, device_id, model, input_tokens, output_tokens, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 600, 500, $7)`,
        [newId(), alice.org.id, conv.id, alice.user.id, localDev.id, 'openai/gpt-4.1-mini', nowIso()],
      )
      const overQuota = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conv.id}/prompt`,
        headers: alice.headers,
        payload: { text: 'Hello' },
      })
      expect(overQuota.statusCode).toBe(429)

      // 6. Retention cold-archives conversations inactive for more than 30
      //    days and leaves recent ones hot. The old chat is still there —
      //    retention never deletes (#74).
      const oldIso = new Date(Date.now() - 45 * 24 * 60 * 60_000).toISOString()
      const oldConvId = newId()
      await db.run(
        `INSERT INTO conversations (id, org_id, user_id, device_id, harness, plan_mode, title, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'mock', 0, 'Old Chat', $5, $5)`,
        [oldConvId, alice.org.id, alice.user.id, localDev.id, oldIso],
      )
      const archiveRes = await app.inject({
        method: 'POST',
        url: '/api/org/governance/archive-retention',
        headers: alice.headers,
      })
      expect(archiveRes.statusCode).toBe(200)
      expect(archiveRes.json().archivedConversations).toBe(1)
      const oldRow = await db.get<{ cold_archived_at: string | null }>(
        'SELECT cold_archived_at FROM conversations WHERE id = $1',
        [oldConvId],
      )
      expect(oldRow?.cold_archived_at).toBeTruthy()
      expect(
        await db.get('SELECT conversation_id FROM conversation_cold_archives WHERE conversation_id = $1', [
          oldConvId,
        ]),
      ).toBeDefined()
      const recentRow = await db.get<{ cold_archived_at: string | null }>(
        'SELECT cold_archived_at FROM conversations WHERE id = $1',
        [conv.id],
      )
      expect(recentRow?.cold_archived_at).toBeNull()

      // 7. Require SSO login: refused when OIDC is not configured (NEW-15),
      //    then succeeds once OIDC is configured and blocks password login with 403.
      delete process.env.OIDC_ISSUER
      delete process.env.OIDC_CLIENT_ID
      const noOidcSso = await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers: alice.headers,
        payload: { requireSsoLogin: true },
      })
      expect(noOidcSso.statusCode).toBe(400)

      process.env.OIDC_ISSUER = 'https://idp.example.com'
      process.env.OIDC_CLIENT_ID = 'overseeker-test-client'
      // Configuring OIDC isn't enough any more (#36): Alice and Bob both
      // hold password accounts with no identity, so the save that would
      // brick them is refused and names them.
      const unlinkedSso = await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers: alice.headers,
        payload: { requireSsoLogin: true },
      })
      expect(unlinkedSso.statusCode).toBe(409)
      expect(unlinkedSso.json().code).toBe('sso_unlinked_members')
      expect(
        (unlinkedSso.json().blockedMembers as Array<{ email: string }>).map((m) => m.email),
      ).toEqual(['gov-alice@example.com', 'gov-bob@example.com'])

      // Both link their provider accounts, and Alice signs in through
      // the provider, so her session survives the policy she is about
      // to save. Bob's password session doesn't.
      for (const [userId, subject] of [
        [alice.user.id, 'alice-sub'],
        [bob.user.id, 'bob-sub'],
      ]) {
        await db.run(
          'INSERT INTO oidc_identities (issuer, subject, user_id, created_at) VALUES ($1, $2, $3, $4)',
          ['https://idp.example.com', subject, userId, nowIso()],
        )
      }
      await db.run("UPDATE sessions SET auth_method = 'oidc' WHERE user_id = $1", [alice.user.id])
      const withOidcSso = await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers: alice.headers,
        payload: { requireSsoLogin: true },
      })
      expect(withOidcSso.statusCode).toBe(200)
      expect(withOidcSso.json().ssoSessionsRevoked).toBeGreaterThan(0)
      expect(withOidcSso.json().currentSessionRevoked).toBe(false)
      // Bob's password cookie died with the save, not 30 days later.
      const bobMe = await app.inject({ method: 'GET', url: '/api/auth/me', headers: bob.headers })
      expect(bobMe.statusCode).toBe(401)

      // Unrelated governance updates remain allowed even if OIDC is later temporarily disabled
      delete process.env.OIDC_ISSUER
      delete process.env.OIDC_CLIENT_ID
      const unrelatedUpdate = await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers: alice.headers,
        payload: { allowOrgArtifactLinks: false },
      })
      expect(unrelatedUpdate.statusCode).toBe(200)
      expect(unrelatedUpdate.json().requireSsoLogin).toBe(true)

      resetRateLimits()
      const blockedLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'gov-bob@example.com', password: 'Password123!' },
      })
      expect(blockedLogin.statusCode).toBe(403)

      // 8. SIEM webhook received HMAC-SHA256 signed audit events
      for (let i = 0; i < 20 && siem.received.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 25))
      }
      expect(siem.received.length).toBeGreaterThan(0)
      const last = siem.received[siem.received.length - 1]!
      const expectedSig = `sha256=${createHmac('sha256', webhookSecret).update(last.rawBody).digest('hex')}`
      expect(last.signature).toBe(expectedSig)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('enforces SIEM SSRF validation unconditionally (no NODE_ENV gate) at both set time and delivery time (#4) and revokes computer-use grants when disabled (NEW-6)', async () => {
    const db = await createTestDb()
    const computerUse = createComputerUseRegistry()
    const app = buildApp(db, { computerUse })
    await app.ready()
    const savedAllow = process.env.OVERSEEKER_SIEM_ALLOW_PRIVATE
    try {
      const alice = await signup(app, 'ssrf-alice@example.com', 'Alice', 'SSRF Org')

      // Fail closed even when NODE_ENV is not 'production'
      delete process.env.OVERSEEKER_SIEM_ALLOW_PRIVATE
      for (const badUrl of [
        'http://siem.example.com/ingest',
        'https://127.0.0.2/siem',
        'https://0.0.0.0/siem',
        'https://[::]/siem',
        'https://[::ffff:127.0.0.1]/siem',
        'https://[::ffff:169.254.169.254]/siem',
        'https://[fe90::1]/siem',
        'https://metadata.google.internal./siem',
      ]) {
        const res = await app.inject({
          method: 'PUT',
          url: '/api/org/governance',
          headers: alice.headers,
          payload: { siemWebhookUrl: badUrl },
        })
        expect(res.statusCode, `expected 400 for ${badUrl}`).toBe(400)
      }

      // Legitimate fc.* domain is NOT falsely blocked
      const fcRes = await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers: alice.headers,
        payload: { siemWebhookUrl: 'https://fc.example.com/siem' },
      })
      expect(fcRes.statusCode).toBe(200)

      // Delivery-time revalidation blocks pre-stored private/loopback URL when private opt-in is off
      await db.run(
        `UPDATE org_governance_policies SET siem_webhook_url = $1 WHERE org_id = $2`,
        [siem.url, alice.org.id],
      )
      const countBefore = siem.received.length
      await deliverAuditToSiem(db, {
        id: newId(),
        orgId: alice.org.id,
        actorUserId: alice.user.id,
        action: 'test.ssrf_delivery_check',
        targetType: 'org',
        targetId: alice.org.id,
        metadataJson: null,
        ip: null,
        createdAt: nowIso(),
      })
      expect(siem.received.length).toBe(countBefore)

      // Disabling allowComputerUse revokes active org computer-use grants immediately (NEW-6)
      const grant = computerUse.issueGrant({
        runId: 'run-test',
        orgId: alice.org.id,
        userId: alice.user.id,
        deviceId: 'dev-1',
        conversationId: 'conv-1',
        planMode: false,
      })
      expect(computerUse.resolveGrant(grant.token)).not.toBeNull()
      const disableCu = await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers: alice.headers,
        payload: { allowComputerUse: false },
      })
      expect(disableCu.statusCode).toBe(200)
      expect(computerUse.resolveGrant(grant.token)).toBeNull()
    } finally {
      if (savedAllow === undefined) delete process.env.OVERSEEKER_SIEM_ALLOW_PRIVATE
      else process.env.OVERSEEKER_SIEM_ALLOW_PRIVATE = savedAllow
      await app.close()
      await db.close()
    }
  })

  it('enforces per-user concurrency (#20), bounded SIEM queue (#27), scheduled retention (#32), and cold archival leaving artifacts and active runs alone (#74, #53)', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    const savedAllow = process.env.OVERSEEKER_SIEM_ALLOW_PRIVATE
    process.env.OVERSEEKER_SIEM_ALLOW_PRIVATE = '1'
    try {
      const alice = await signup(app, 'gov2-alice@example.com', 'Alice', 'Gov2 Corp')
      const localDev = (
        await app.inject({
          method: 'POST',
          url: '/api/devices',
          headers: alice.headers,
          payload: { name: 'Local', kind: 'local' },
        })
      ).json() as { id: string }

      // Configure per-user limit & retention days
      const putGov = await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers: alice.headers,
        payload: {
          perUserMonthlyTokenLimit: 5000,
          conversationRetentionDays: 14,
        },
      })
      expect(putGov.statusCode).toBe(200)

      // #20: reserveUserQuotaRun blocks concurrent runs for same user with 409,
      // and releases cleanly afterwards.
      const activeUserRuns = new Map<string, number>()
      const release = await reserveUserQuotaRun(db, alice.org.id, alice.user.id, activeUserRuns)
      await expect(
        reserveUserQuotaRun(db, alice.org.id, alice.user.id, activeUserRuns),
      ).rejects.toMatchObject({ statusCode: 409 })
      release()
      const release2 = await reserveUserQuotaRun(db, alice.org.id, alice.user.id, activeUserRuns)
      release2()

      // #74 (superseding #33/#29's deletion semantics): retention moves
      // the payload into a compressed archive and touches nothing else.
      // The scheduled task and its history keep their links, the
      // artifact keeps its conversation and its org share token, and a
      // conversation with a reserved run stays hot.
      const oldIso = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString()
      const expiredConvId = newId()
      const activeOldConvId = newId()
      for (const cid of [expiredConvId, activeOldConvId]) {
        await db.run(
          `INSERT INTO conversations (id, org_id, user_id, device_id, harness, plan_mode, title, created_at, updated_at)
           VALUES ($1, $2, $3, $4, 'mock', 0, 'Old Thread', $5, $5)`,
          [cid, alice.org.id, alice.user.id, localDev.id, oldIso],
        )
      }
      const researchId = newId()
      await db.run(
        `INSERT INTO research_runs (id, org_id, user_id, device_id, conversation_id, topic, depth, status, created_at)
         VALUES ($1, $2, $3, $4, $5, 'Old research', 'quick', 'completed', $6)`,
        [researchId, alice.org.id, alice.user.id, localDev.id, expiredConvId, oldIso],
      )
      const taskId = newId()
      await db.run(
        `INSERT INTO scheduled_tasks (id, org_id, user_id, name, prompt, harness, device_id, cron, timezone, enabled, conversation_id, created_at, updated_at)
         VALUES ($1, $2, $3, 'Nightly', 'hi', 'mock', $4, '0 0 * * *', 'UTC', 1, $5, $6, $6)`,
        [taskId, alice.org.id, alice.user.id, localDev.id, expiredConvId, oldIso],
      )
      const taskRunId = newId()
      await db.run(
        `INSERT INTO scheduled_task_runs (id, task_id, org_id, fired_at, kind, status, conversation_id)
         VALUES ($1, $2, $3, $4, 'scheduled', 'completed', $5)`,
        [taskRunId, taskId, alice.org.id, oldIso, expiredConvId],
      )
      const artifactId = newId()
      await db.run(
        `INSERT INTO rich_artifacts (id, org_id, kind, title, origin, created_by, conversation_id, org_share_token, org_shared_at, org_share_expires_at, created_at, updated_at)
         VALUES ($1, $2, 'document', 'Shared Doc', 'run', $3, $4, 'tok-secret-123', $5, $5, $5, $5)`,
        [artifactId, alice.org.id, alice.user.id, expiredConvId, oldIso],
      )

      // Reserve activeOldConvId in RunRegistry -> must be skipped!
      const runs = createRunRegistry()
      runs.reserveStart(activeOldConvId)

      const archived = await archiveInactiveConversations(db, alice.org.id, { runs })
      expect(archived).toBe(1)
      const expiredRow = await db.get<{ cold_archived_at: string | null; title: string }>(
        'SELECT cold_archived_at, title FROM conversations WHERE id = $1',
        [expiredConvId],
      )
      expect(expiredRow?.cold_archived_at).toBeTruthy()
      expect(expiredRow?.title).toBe('Old Thread')
      const activeRow = await db.get<{ cold_archived_at: string | null }>(
        'SELECT cold_archived_at FROM conversations WHERE id = $1',
        [activeOldConvId],
      )
      expect(activeRow?.cold_archived_at).toBeNull()
      // The research row stays hot. It's small history metadata that
      // other machinery discovers by scanning the hot table, so
      // compressing it would make the run vanish from every list
      // until somebody happened to open the chat.
      expect(
        await db.get('SELECT id, status FROM research_runs WHERE id = $1', [researchId]),
      ).toEqual({ id: researchId, status: 'completed' })
      const taskRunRow = await db.get<{ conversation_id: string | null }>(
        'SELECT conversation_id FROM scheduled_task_runs WHERE id = $1',
        [taskRunId],
      )
      expect(taskRunRow?.conversation_id).toBe(expiredConvId)
      const taskRow = await db.get<{ enabled: number; conversation_id: string | null }>(
        'SELECT enabled, conversation_id FROM scheduled_tasks WHERE id = $1',
        [taskId],
      )
      expect(taskRow).toEqual({ enabled: 1, conversation_id: expiredConvId })
      const artRow = await db.get<{
        conversation_id: string | null
        org_share_token: string | null
        org_shared_at: string | null
        org_share_expires_at: string | null
      }>(
        'SELECT conversation_id, org_share_token, org_shared_at, org_share_expires_at FROM rich_artifacts WHERE id = $1',
        [artifactId],
      )
      expect(artRow?.conversation_id).toBe(expiredConvId)
      expect(artRow?.org_share_token).toBeTruthy()
      expect(artRow?.org_shared_at).toBe(oldIso)
      expect(artRow?.org_share_expires_at).toBe(oldIso)

      // #32: release the reservation; the all-orgs pass archives it and audits scheduled: true
      runs.releaseStart(activeOldConvId)
      const summary = await archiveAllOrgsInactiveConversations(db, { runs })
      expect(summary.orgsChecked).toBeGreaterThanOrEqual(1)
      expect(summary.archivedConversations).toBe(1)
      const schedAudits = await db.all<{ metadata_json: string | null; actor_user_id: string | null }>(
        `SELECT metadata_json, actor_user_id FROM audit_events WHERE org_id = $1 AND action = 'org.retention.archive'`,
        [alice.org.id],
      )
      expect(
        schedAudits.some(
          (a) => a.actor_user_id === null && a.metadata_json?.includes('"scheduled":true'),
        ),
      ).toBe(true)

      // Scheduler starts, invokes boot pass, and stops cleanly
      let schedulerCalls = 0
      const stopScheduler = startConversationRetentionScheduler(db, {
        runs,
        intervalMs: 60_000,
        onArchive: () => {
          schedulerCalls += 1
        },
      })
      for (let i = 0; i < 40 && schedulerCalls === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 20))
      }
      stopScheduler()
      expect(schedulerCalls).toBeGreaterThanOrEqual(1)

      // #27/#70: the durable outbox bounds itself at MAX_SIEM_QUEUE_PER_ORG (500) and counts what overflow drops
      await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers: alice.headers,
        payload: { siemWebhookUrl: 'http://127.0.0.1:1/unreachable-siem' },
      })
      invalidateSiemConfigCache(alice.org.id)
      const floodTotal = MAX_SIEM_QUEUE_PER_ORG + 40
      for (let i = 0; i < floodTotal; i += 1) {
        await deliverAuditToSiem(db, {
          id: `evt-${i}`,
          orgId: alice.org.id,
          actorUserId: alice.user.id,
          action: 'test.flood',
          targetType: 'org',
          targetId: alice.org.id,
          metadataJson: null,
          ip: null,
          createdAt: nowIso(),
        })
      }
      const stats = await getSiemDeliveryStats(db, alice.org.id)
      // The leased head row is never dropped mid-POST, so the cap can
      // sit one row over for the seconds a delivery is in flight.
      expect(stats.queued).toBeLessThanOrEqual(MAX_SIEM_QUEUE_PER_ORG + 1)
      expect(stats.droppedCount).toBeGreaterThan(0)
      // #70: shutdown stops the timers, not the backlog. The outbox is
      // durable, so the next hub start still owes the collector these.
      stopSiemDeliveryQueue(db)
      expect((await getSiemDeliveryStats(db, alice.org.id)).queued).toBe(stats.queued)
    } finally {
      if (savedAllow === undefined) delete process.env.OVERSEEKER_SIEM_ALLOW_PRIVATE
      else process.env.OVERSEEKER_SIEM_ALLOW_PRIVATE = savedAllow
      await app.close()
      await db.close()
    }
  })
})
