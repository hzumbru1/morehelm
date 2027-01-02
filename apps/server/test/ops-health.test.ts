import { EventEmitter } from 'node:events'
import Fastify from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import { createNodeTunnelManager } from '../src/device/node-tunnel-manager.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { METRICS_TOKEN_ENV, registerOpsHealthRoutes, type OpsMetricsResponse } from '../src/routes/ops-health.js'
import { createRunRegistry, type ActiveRun } from '../src/runs.js'
import { createTestDb } from './helpers/db.js'

class FakeTunnelSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN
  send(_data: string, cb?: () => void): void {
    cb?.()
  }
  ping(): void {}
  close(code = 1000, reason = ''): void {
    if (this.readyState === WebSocket.CLOSED) return
    this.readyState = WebSocket.CLOSED
    this.emit('close', code, Buffer.from(reason, 'utf8'))
  }
  terminate(): void {
    this.close(1006, 'terminated')
  }
}

function makeFakeActiveRun(conversationId: string): ActiveRun {
  let finished = false
  return {
    runId: `run-${conversationId}`,
    conversationId,
    orgId: 'org-secret-id-123',
    userId: 'user-secret-id-456',
    userName: 'Alice Secret',
    deviceId: 'device-secret-id-789',
    deviceName: 'Alice MacBook',
    conversationTitle: 'Private conversation title',
    model: 'test-model',
    harness: 'opencode',
    scheduledTaskName: null,
    startedAt: new Date().toISOString(),
    pendingApprovals: () => [],
    isFinished: () => finished,
    outcome: () => (finished ? 'cancelled' : null),
    answerPermission: () => false,
    cancel: () => {
      finished = true
    },
    hasSettled: () => true,
    hasRecorded: () => true,
  }
}

afterEach(() => {
  resetRateLimits()
})

describe('operational readiness and metrics endpoints (/api/ready, /api/metrics)', () => {
  it('returns 200 on GET /api/ready when DB is healthy and 503 without leaking DB details on failure or timeout', async () => {
    const db = await createTestDb()
    const app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
    await app.ready()

    try {
      const okRes = await app.inject({ method: 'GET', url: '/api/ready' })
      expect(okRes.statusCode).toBe(200)
      expect(okRes.headers['cache-control']).toBe('no-store')
      const okBody = okRes.json() as { ok: boolean; db: string; latencyMs: number }
      expect(okBody.ok).toBe(true)
      expect(okBody.db).toBe('ok')
      expect(typeof okBody.latencyMs).toBe('number')
      expect(okBody.latencyMs).toBeGreaterThanOrEqual(0)
    } finally {
      await app.close()
      await db.close()
    }

    // DB failure: must return 503 and never leak error messages, hostnames, or DSNs
    const sensitiveError = 'ECONNREFUSED postgres://admin:supersecret@db-primary.example.test:5432/morehelm'
    const failingDb = {
      get: async () => {
        throw new Error(sensitiveError)
      },
    } as unknown as Db
    const failApp = Fastify()
    const failTunnels = createNodeTunnelManager()
    registerOpsHealthRoutes(failApp, failingDb, {
      runs: createRunRegistry(),
      nodeTunnels: failTunnels,
      dbProbeTimeoutMs: 100,
    })
    await failApp.ready()

    try {
      const failRes = await failApp.inject({ method: 'GET', url: '/api/ready' })
      expect(failRes.statusCode).toBe(503)
      expect(failRes.headers['cache-control']).toBe('no-store')
      expect(failRes.json()).toEqual({ ok: false, db: 'unavailable' })
      expect(failRes.body).not.toContain('ECONNREFUSED')
      expect(failRes.body).not.toContain('db-primary.example.test')
      expect(failRes.body).not.toContain('supersecret')
    } finally {
      failTunnels.disposeAll()
      await failApp.close()
    }

    // Bounded timeout: hung DB query returns 503 promptly without leaking timers
    let releaseHungQuery: (() => void) | undefined
    const hungDb = {
      get: () =>
        new Promise((resolve) => {
          releaseHungQuery = () => resolve({ ok: 1 })
        }),
    } as unknown as Db
    const slowApp = Fastify()
    const slowTunnels = createNodeTunnelManager()
    registerOpsHealthRoutes(slowApp, hungDb, {
      runs: createRunRegistry(),
      nodeTunnels: slowTunnels,
      dbProbeTimeoutMs: 40,
    })
    await slowApp.ready()

    try {
      const started = Date.now()
      const timeoutRes = await slowApp.inject({ method: 'GET', url: '/api/ready' })
      const elapsed = Date.now() - started
      expect(timeoutRes.statusCode).toBe(503)
      expect(timeoutRes.json()).toEqual({ ok: false, db: 'unavailable' })
      expect(elapsed).toBeLessThan(1_000)
    } finally {
      releaseHungQuery?.()
      slowTunnels.disposeAll()
      await slowApp.close()
    }
  })

  it('enforces auth and RBAC on GET /api/metrics (401 anonymous, 403 member, 200 server admin, 403 workspace admin, 200 valid Bearer token)', async () => {
    const prevToken = process.env[METRICS_TOKEN_ENV]
    const metricsToken = 'mh_metrics_test_token_9f8e7d6c5b4a3210'
    process.env[METRICS_TOKEN_ENV] = metricsToken

    const db = await createTestDb()
    const runs = createRunRegistry()
    const nodeTunnels = createNodeTunnelManager()
    const app = buildApp(db, {
      runs,
      nodeTunnels,
      scheduledTasksScheduler: false,
      offlineQueueScheduler: false,
    })
    await app.ready()

    try {
      // 1. Unauthenticated -> 401
      const anonRes = await app.inject({ method: 'GET', url: '/api/metrics' })
      expect(anonRes.statusCode).toBe(401)

      // 2. Register owner, admin, and plain member
      const regOwner = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'owner@metrics.test', password: 'password123456', name: 'Owner User' },
      })
      expect(regOwner.statusCode).toBe(200)
      const ownerCookie = regOwner.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie: ownerCookie },
        payload: {
          email: 'admin@metrics.test',
          name: 'Admin User',
          password: 'password123456',
          role: 'admin',
        },
      })
      const adminLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'admin@metrics.test', password: 'password123456' },
      })
      const adminCookie = adminLogin.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie: ownerCookie },
        payload: {
          email: 'member@metrics.test',
          name: 'Member User',
          password: 'password123456',
          role: 'member',
        },
      })
      const memberLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'member@metrics.test', password: 'password123456' },
      })
      const memberCookie = memberLogin.cookies.map((c) => `${c.name}=${c.value}`).join('; ')

      // Populate live run and tunnel connect / disconnect / reconnect counters
      runs.register(makeFakeActiveRun('conv-metrics-1'))
      const sock1 = new FakeTunnelSocket()
      nodeTunnels.registerConnection('dev-secret-999', 'org-secret-id-123', 'user-secret-id-456', sock1 as unknown as WebSocket)
      sock1.close(1001, 'network drop')
      const sock2 = new FakeTunnelSocket()
      nodeTunnels.registerConnection('dev-secret-999', 'org-secret-id-123', 'user-secret-id-456', sock2 as unknown as WebSocket)

      // 3. Plain member -> 403
      const memberRes = await app.inject({
        method: 'GET',
        url: '/api/metrics',
        headers: { cookie: memberCookie },
      })
      expect(memberRes.statusCode).toBe(403)

      // 4. Owner -> 200 with accurate operational metrics and zero PII/secrets
      const ownerRes = await app.inject({
        method: 'GET',
        url: '/api/metrics',
        headers: { cookie: ownerCookie },
      })
      expect(ownerRes.statusCode).toBe(200)
      expect(ownerRes.headers['cache-control']).toBe('no-store')
      const ownerBody = ownerRes.json() as OpsMetricsResponse
      expect(ownerBody.ok).toBe(true)
      expect(typeof ownerBody.timestamp).toBe('string')
      expect(ownerBody.uptimeSeconds).toBeGreaterThanOrEqual(0)
      expect(ownerBody.db.status).toBe('ok')
      expect(typeof ownerBody.db.latencyMs).toBe('number')
      expect(ownerBody.runs.active).toBe(1)
      expect(ownerBody.nodeTunnels).toEqual({
        connected: 1,
        connectCount: 2,
        reconnectCount: 1,
        disconnectCount: 1,
      })
      expect(ownerBody.memory.rssBytes).toBeGreaterThan(0)
      expect(ownerBody.memory.heapUsedBytes).toBeGreaterThan(0)
      expect(ownerBody.memory.heapTotalBytes).toBeGreaterThan(0)

      // Never leaks secrets, emails, device IDs, or tenant IDs
      expect(ownerRes.body).not.toContain(metricsToken)
      expect(ownerRes.body).not.toContain('owner@metrics.test')
      expect(ownerRes.body).not.toContain('dev-secret-999')
      expect(ownerRes.body).not.toContain('org-secret-id-123')
      expect(ownerRes.body).not.toContain('user-secret-id-456')
      expect(ownerRes.body).not.toContain('Alice')

      // 5. A workspace admin who does not run the server -> 403: these numbers cover every workspace.
      const adminRes = await app.inject({
        method: 'GET',
        url: '/api/metrics',
        headers: { cookie: adminCookie },
      })
      expect(adminRes.statusCode).toBe(403)

      // 6. Valid MOREHELM_METRICS_TOKEN Bearer header (no session cookie) -> 200
      const tokenRes = await app.inject({
        method: 'GET',
        url: '/api/metrics',
        headers: { authorization: `Bearer ${metricsToken}` },
      })
      expect(tokenRes.statusCode).toBe(200)
      expect(tokenRes.body).not.toContain(metricsToken)
      const tokenBody = tokenRes.json() as OpsMetricsResponse
      expect(tokenBody.runs.active).toBe(1)
      expect(tokenBody.nodeTunnels.connected).toBe(1)

      // 7. Invalid Bearer token -> 401 (even if a valid owner cookie is also present)
      const badTokenRes = await app.inject({
        method: 'GET',
        url: '/api/metrics',
        headers: {
          authorization: 'Bearer wrong-token-value',
          cookie: ownerCookie,
        },
      })
      expect(badTokenRes.statusCode).toBe(401)

      // 8. Bearer token rejected when MOREHELM_METRICS_TOKEN is unset
      delete process.env[METRICS_TOKEN_ENV]
      const unsetTokenRes = await app.inject({
        method: 'GET',
        url: '/api/metrics',
        headers: { authorization: `Bearer ${metricsToken}` },
      })
      expect(unsetTokenRes.statusCode).toBe(401)
    } finally {
      if (prevToken === undefined) delete process.env[METRICS_TOKEN_ENV]
      else process.env[METRICS_TOKEN_ENV] = prevToken
      await app.close()
      await db.close()
    }
  })

  it('rate-limits both /api/ready and /api/metrics', async () => {
    const db = await createTestDb()
    const app = buildApp(db, { scheduledTasksScheduler: false, offlineQueueScheduler: false })
    await app.ready()

    try {
      // /api/ready allows 120 requests/min per IP, 121st gets 429
      for (let i = 0; i < 120; i += 1) {
        const res = await app.inject({ method: 'GET', url: '/api/ready' })
        expect(res.statusCode).toBe(200)
      }
      const readyLimited = await app.inject({ method: 'GET', url: '/api/ready' })
      expect(readyLimited.statusCode).toBe(429)
      expect(readyLimited.headers['retry-after']).toBeDefined()

      // /api/metrics allows 60 requests/min per IP, 61st gets 429 (even for unauthenticated probes)
      for (let i = 0; i < 60; i += 1) {
        const res = await app.inject({ method: 'GET', url: '/api/metrics' })
        expect(res.statusCode).toBe(401)
      }
      const metricsLimited = await app.inject({ method: 'GET', url: '/api/metrics' })
      expect(metricsLimited.statusCode).toBe(429)
      expect(metricsLimited.headers['retry-after']).toBeDefined()
    } finally {
      await app.close()
      await db.close()
    }
  })
})
