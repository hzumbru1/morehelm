/**
 * Operational readiness probe and metrics endpoints:
 *
 *   GET /api/ready   — public, rate-limited readiness probe running a bounded
 *                      `SELECT 1` DB check (`200` on success, `503` on failure;
 *                      never leaks DB error messages or hostnames).
 *   GET /api/metrics — rate-limited operational metrics gated by either a
 *                      constant-time `MOREHELM_METRICS_TOKEN` Bearer header or
 *                      an authenticated owner/admin session (`401` anonymous,
 *                      `403` plain member). Never returns secrets, emails,
 *                      device IDs, or tenant PII.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Role } from '@morehelm/shared'
import type { Db } from '../db.js'
import type { NodeTunnelManager } from '../device/node-tunnel-manager.js'
import { enforceRateLimit } from '../rate-limit.js'
import type { RunRegistry } from '../runs.js'
import { ForbiddenError, UnauthorizedError, requireSession, sendError } from '../tenancy.js'

export const METRICS_TOKEN_ENV = 'MOREHELM_METRICS_TOKEN'
export const DEFAULT_DB_PROBE_TIMEOUT_MS = 1_500

export interface OpsHealthRouteDeps {
  runs: RunRegistry
  nodeTunnels: NodeTunnelManager
  /** Override the bounded `SELECT 1` timeout (ms). Defaults to 1500 ms. */
  dbProbeTimeoutMs?: number
  /** Override `process.env.MOREHELM_METRICS_TOKEN` (for deterministic tests). */
  metricsToken?: string
}

export interface OpsMetricsResponse {
  ok: boolean
  timestamp: string
  uptimeSeconds: number
  db: {
    status: 'ok' | 'unavailable'
    latencyMs: number | null
  }
  runs: {
    active: number
  }
  nodeTunnels: {
    connected: number
    connectCount: number
    reconnectCount: number
    disconnectCount: number
  }
  memory: {
    rssBytes: number
    heapUsedBytes: number
    heapTotalBytes: number
  }
}

interface DbProbeResult {
  ok: boolean
  latencyMs: number | null
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

function constantTimeTokenEqual(presented: string, expected: string): boolean {
  if (expected.length === 0 || presented.length === 0) return false
  return timingSafeEqual(sha256Digest(presented), sha256Digest(expected))
}

function readBearerHeader(request: FastifyRequest): { present: boolean; token: string | null } {
  const raw = request.headers.authorization
  if (typeof raw !== 'string') return { present: false, token: null }
  const trimmed = raw.trim()
  if (!/^Bearer(?:\s|$)/i.test(trimmed)) return { present: false, token: null }
  const match = /^Bearer\s+(\S+)$/i.exec(trimmed)
  return { present: true, token: match ? match[1]! : null }
}

function requireRole(role: Role, allowed: readonly Role[]): void {
  if (!allowed.includes(role)) {
    throw new ForbiddenError('only workspace owners and admins can access operational metrics')
  }
}

async function requireMetricsAuth(
  db: Db,
  request: FastifyRequest,
  configuredTokenOverride?: string,
): Promise<{ kind: 'token' } | { kind: 'session' }> {
  const configuredToken = (configuredTokenOverride ?? process.env[METRICS_TOKEN_ENV] ?? '').trim()
  const bearer = readBearerHeader(request)
  if (bearer.present) {
    if (
      configuredToken.length > 0 &&
      bearer.token !== null &&
      constantTimeTokenEqual(bearer.token, configuredToken)
    ) {
      return { kind: 'token' }
    }
    throw new UnauthorizedError()
  }

  const session = await requireSession(db, request)
  if (session.role !== 'owner' && session.role !== 'admin') {
    throw new ForbiddenError('only workspace owners and admins can access operational metrics')
  }
  requireRole(session.role, ['owner', 'admin'])
  return { kind: 'session' }
}

async function probeDatabase(db: Db, timeoutMs: number): Promise<DbProbeResult> {
  const boundedMs = Math.max(1, Math.floor(timeoutMs))
  const started = performance.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const queryPromise = db.get<{ ok: number }>('SELECT 1 AS ok')
    // Prevent unhandled rejection if the query settles after the timeout wins the race.
    void queryPromise.catch(() => undefined)
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('db probe timed out')), boundedMs)
      timer.unref?.()
    })
    await Promise.race([queryPromise, timeoutPromise])
    const latencyMs = Math.max(0, Math.round(performance.now() - started))
    return { ok: true, latencyMs }
  } catch {
    return { ok: false, latencyMs: null }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export function registerOpsHealthRoutes(
  app: FastifyInstance,
  db: Db,
  deps: OpsHealthRouteDeps,
): void {
  const dbProbeTimeoutMs = deps.dbProbeTimeoutMs ?? DEFAULT_DB_PROBE_TIMEOUT_MS

  app.get('/api/ready', async (request: FastifyRequest, reply: FastifyReply) => {
    if (enforceRateLimit(request, reply, 'ops.ready')) return reply
    const probe = await probeDatabase(db, dbProbeTimeoutMs)
    reply.header('cache-control', 'no-store')
    if (!probe.ok) {
      return reply.code(503).send({ ok: false, db: 'unavailable' })
    }
    return reply.code(200).send({ ok: true, db: 'ok', latencyMs: probe.latencyMs })
  })

  app.get('/api/metrics', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      if (enforceRateLimit(request, reply, 'ops.metrics')) return reply
      await requireMetricsAuth(db, request, deps.metricsToken)

      const probe = await probeDatabase(db, dbProbeTimeoutMs)
      const tunnels = deps.nodeTunnels.getMetrics()
      const mem = process.memoryUsage()

      const body: OpsMetricsResponse = {
        ok: probe.ok,
        timestamp: new Date().toISOString(),
        uptimeSeconds: Math.round(process.uptime()),
        db: {
          status: probe.ok ? 'ok' : 'unavailable',
          latencyMs: probe.latencyMs,
        },
        runs: {
          active: deps.runs.listActive().length,
        },
        nodeTunnels: {
          connected: tunnels.connected,
          connectCount: tunnels.connectCount,
          reconnectCount: tunnels.reconnectCount,
          disconnectCount: tunnels.disconnectCount,
        },
        memory: {
          rssBytes: mem.rss,
          heapUsedBytes: mem.heapUsed,
          heapTotalBytes: mem.heapTotal,
        },
      }
      return reply.header('cache-control', 'no-store').code(200).send(body)
    } catch (err) {
      return sendError(reply, err)
    }
  })
}
