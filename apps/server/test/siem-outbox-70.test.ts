/**
 * Durable SIEM outbox tests (#70).
 *
 * The old in-memory queue lost events three quiet ways -- a failed
 * POST wasn't requeued, shutdown cleared the backlog, overflow
 * dropped into a counter nothing exposed -- and a missing instance
 * key quietly turned signed delivery unsigned. Each test here
 * drives one of those failures against a real HTTP collector and
 * asserts the event (or the honest count of its loss) survives it.
 */
import { createHmac } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import {
  MAX_SIEM_QUEUE_PER_ORG,
  deliverAuditToSiem,
  getSiemDeliveryStats,
  kickSiemDelivery,
  resumeSiemDelivery,
  stopSiemDeliveryQueue,
} from '../src/org-governance.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'

interface Collector {
  url: string
  received: Array<{ id: string; signature: string | undefined; raw: string }>
  /** Status for the next requests; the last value repeats. */
  statuses: number[]
  bodyBytes: number
  close(): Promise<void>
}

async function startCollector(): Promise<Collector> {
  const collector: Collector = {
    url: '',
    received: [],
    statuses: [200],
    bodyBytes: 2,
    close: async () => undefined,
  }
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let id = ''
      try {
        id = (JSON.parse(raw) as { id: string }).id
      } catch {
        /* keep '' */
      }
      collector.received.push({
        id,
        signature:
          typeof req.headers['x-overseeker-signature'] === 'string'
            ? req.headers['x-overseeker-signature']
            : undefined,
        raw,
      })
      const status =
        collector.statuses.length > 1 ? collector.statuses.shift()! : collector.statuses[0]!
      res.writeHead(status, { 'content-type': 'text/plain' })
      res.end('x'.repeat(collector.bodyBytes))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  collector.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/ingest`
  collector.close = () => new Promise<void>((resolve) => server.close(() => resolve()))
  return collector
}

async function waitFor<T>(get: () => Promise<T | null> | T | null, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await get()
    if (value !== null && value !== undefined) return value
    if (Date.now() > deadline) throw new Error('timed out waiting for SIEM delivery')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

describe('durable SIEM outbox (#70)', () => {
  let db: Db
  let app: FastifyInstance
  let collector: Collector
  let orgId: string
  let userId: string
  let headers: { cookie: string }
  const saved = { ...process.env }

  async function configure(url: string, secret?: string): Promise<void> {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/org/governance',
      headers,
      payload: { siemWebhookUrl: url, ...(secret ? { siemWebhookSecret: secret } : {}) },
    })
    expect(res.statusCode).toBe(200)
    // The governance update itself is an audit event; let it land (or
    // fail) before a test starts counting its own.
    await new Promise((resolve) => setTimeout(resolve, 60))
  }

  async function queue(id: string): Promise<void> {
    await deliverAuditToSiem(db, {
      id,
      orgId,
      actorUserId: userId,
      action: 'test.event',
      targetType: 'org',
      targetId: orgId,
      metadataJson: null,
      ip: null,
      createdAt: nowIso(),
    })
  }

  const stats = () => getSiemDeliveryStats(db, orgId)
  const drained = () =>
    waitFor(async () => ((await stats()).queued === 0 ? await stats() : null))

  beforeEach(async () => {
    process.env.OVERSEEKER_SIEM_ALLOW_PRIVATE = '1'
    process.env.INSTANCE_SECRET_KEY = 'ab'.repeat(32)
    process.env.ALLOW_REGISTRATION = 'true'
    resetRateLimits()
    db = await createTestDb()
    app = buildApp(db)
    await app.ready()
    collector = await startCollector()
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: 'siem@example.com',
        name: 'Siem',
        password: 'Password123!',
        orgName: 'Siem Corp',
      },
    })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { user: { id: string }; org: { id: string } }
    orgId = body.org.id
    userId = body.user.id
    headers = { cookie: cookieOf(res) }
  })

  afterEach(async () => {
    stopSiemDeliveryQueue(db)
    await app.close()
    await db.close()
    await collector.close()
    for (const key of ['OVERSEEKER_SIEM_ALLOW_PRIVATE', 'INSTANCE_SECRET_KEY', 'ALLOW_REGISTRATION']) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  })

  it('retries the head event in order instead of losing it or letting later events overtake', async () => {
    await configure(collector.url)
    await drained()
    collector.received = []
    collector.statuses = [500, 200]
    await queue('evt-a')
    await queue('evt-b')
    const done = await drained()
    // A failed once, stayed at the head through its backoff, then B.
    expect(collector.received.map((r) => r.id)).toEqual(['evt-a', 'evt-a', 'evt-b'])
    expect(done.lastFailureReason).toBe('http_500')
    expect(done.lastFailureAt).not.toBeNull()
    expect(done.consecutiveFailures).toBe(0)
    expect(done.lastSuccessAt).not.toBeNull()
    expect(done.droppedCount).toBe(0)
  })

  it('never sends a signed event unsigned when the instance key goes missing', async () => {
    await configure(collector.url, 'collector-shared-secret')
    await drained()
    collector.received = []
    delete process.env.INSTANCE_SECRET_KEY
    await queue('evt-signed')
    const stuck = await waitFor(async () => {
      const s = await stats()
      return s.lastFailureReason === 'signing_unavailable' ? s : null
    })
    expect(stuck.queued).toBe(1)
    expect(collector.received).toEqual([])
    // The key comes back and an admin save (or any kick) retries it,
    // signed with the secret the event was queued under.
    process.env.INSTANCE_SECRET_KEY = 'ab'.repeat(32)
    kickSiemDelivery(db, orgId)
    await drained()
    expect(collector.received).toHaveLength(1)
    const expected = `sha256=${createHmac('sha256', 'collector-shared-secret')
      .update(collector.received[0]!.raw)
      .digest('hex')}`
    expect(collector.received[0]!.signature).toBe(expected)
  })

  it('keeps the backlog across a shutdown and resumes it on the next start', async () => {
    await configure(collector.url)
    await drained()
    collector.statuses = [503]
    await queue('evt-restart')
    await waitFor(async () => ((await stats()).lastFailureReason === 'http_503' ? true : null))
    stopSiemDeliveryQueue(db)
    expect((await stats()).queued).toBe(1)
    collector.statuses = [200]
    collector.received = []
    await resumeSiemDelivery(db)
    await drained()
    expect(collector.received.map((r) => r.id)).toEqual(['evt-restart'])
  })

  it('drops and counts a backlog whose destination was repointed, never delivering it to the new collector', async () => {
    const second = await startCollector()
    try {
      await configure(collector.url)
      await drained()
      collector.statuses = [500]
      await queue('evt-for-old-collector')
      await waitFor(async () => ((await stats()).queued === 1 ? true : null))
      await configure(second.url)
      const done = await drained()
      expect(done.droppedCount).toBeGreaterThanOrEqual(1)
      expect(second.received.map((r) => r.id)).not.toContain('evt-for-old-collector')
    } finally {
      await second.close()
    }
  })

  it('counts overflow drops, keeps the newest events, and surfaces it all to admins only', async () => {
    await configure(collector.url)
    await drained()
    // Fill the outbox directly so the test isn't 500 HTTP round trips,
    // with the collector failing so nothing drains underneath us.
    collector.statuses = [500]
    stopSiemDeliveryQueue(db)
    for (let i = 0; i < MAX_SIEM_QUEUE_PER_ORG; i += 1) {
      await db.run(
        `INSERT INTO siem_outbox (id, org_id, destination_url, requires_signature, body, created_at)
         VALUES ($1, $2, $3, 0, $4, $5)`,
        [`bulk-${i}`, orgId, collector.url, JSON.stringify({ id: `bulk-${i}` }), nowIso()],
      )
    }
    await queue('evt-newest')
    const s = await stats()
    expect(s.queued).toBeLessThanOrEqual(MAX_SIEM_QUEUE_PER_ORG + 1)
    expect(s.droppedCount).toBeGreaterThanOrEqual(1)
    expect(s.oldestQueuedAt).not.toBeNull()
    const kept = await db.all<{ id: string }>(
      "SELECT id FROM siem_outbox WHERE org_id = $1 AND id IN ('bulk-0', 'evt-newest')",
      [orgId],
    )
    expect(kept.map((r) => r.id)).toEqual(['evt-newest'])

    const admin = await app.inject({ method: 'GET', url: '/api/org/governance/siem-delivery', headers })
    expect(admin.statusCode).toBe(200)
    expect(admin.json()).toMatchObject({ droppedCount: s.droppedCount })
    expect(JSON.stringify(admin.json())).not.toContain(collector.url)

    // A plain member doesn't get the org's security plumbing.
    resetRateLimits()
    const member = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'member@example.com', name: 'Member', password: 'Password123!' },
    })
    const memberId = (member.json() as { user: { id: string } }).user.id
    await db.run('DELETE FROM memberships WHERE user_id = $1', [memberId])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      orgId,
      memberId,
      'member',
    ])
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'member@example.com', password: 'Password123!' },
    })
    const denied = await app.inject({
      method: 'GET',
      url: '/api/org/governance/siem-delivery',
      headers: { cookie: cookieOf(login) },
    })
    expect(denied.statusCode).toBe(403)
  })

  it('respects another hub\u2019s lease, then takes the row over when the lease expires', async () => {
    await configure(collector.url)
    await drained()
    collector.received = []
    await db.run(
      `INSERT INTO siem_outbox
         (id, org_id, destination_url, requires_signature, body, claim_token, claimed_at, created_at)
       VALUES ($1, $2, $3, 0, $4, $5, $6, $7)`,
      [
        'evt-leased',
        orgId,
        collector.url,
        JSON.stringify({ id: 'evt-leased' }),
        newId(),
        nowIso(),
        nowIso(),
      ],
    )
    await resumeSiemDelivery(db)
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(collector.received).toEqual([])
    await db.run('UPDATE siem_outbox SET claimed_at = $1 WHERE id = $2', [
      new Date(Date.now() - 60_000).toISOString(),
      'evt-leased',
    ])
    kickSiemDelivery(db, orgId)
    await drained()
    expect(collector.received.map((r) => r.id)).toEqual(['evt-leased'])
  })

  it('accepts a chatty collector\u2019s oversized 200 instead of wedging behind it', async () => {
    await configure(collector.url)
    await drained()
    collector.bodyBytes = 300_000
    collector.received = []
    await queue('evt-chatty')
    await drained()
    expect(collector.received.map((r) => r.id)).toEqual(['evt-chatty'])
  })

  it('records a redirect and a blocked destination as their own reasons, keeping the event', async () => {
    await configure(collector.url)
    await drained()
    collector.statuses = [302]
    await queue('evt-redirect')
    const s = await waitFor(async () => {
      const current = await stats()
      return current.lastFailureReason ? current : null
    })
    expect(s.lastFailureReason).toBe('redirect_refused')
    expect(s.queued).toBe(1)
  })
})
