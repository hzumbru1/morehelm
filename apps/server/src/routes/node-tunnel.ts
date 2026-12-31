/**
 * Outbound reverse-tunnel WebSocket endpoint (`GET /api/nodes/tunnel`).
 *
 * Authenticates paired workstation nodes strictly via headers
 * (`X-MoreHelm-Device-Id` + `Authorization: Bearer <tunnelToken>`), never via
 * query strings. Unauthenticated/invalid requests are rejected with HTTP 401
 * before WebSocket upgrade. Once the cryptographic token matches, reversible
 * blocks (disconnected device or unaccepted legal terms) close with 4004 so
 * the client backs off slowly and recovers remotely on UI Reconnect, while
 * permanent revocations (offboarded owner) close with 4003 so the client exits.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type {} from '@fastify/websocket'
import type { Db } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { hasAcceptedCurrentTerms } from './legal.js'
import { enforceRateLimit } from '../rate-limit.js'
import type { NodeTunnelManager } from '../device/node-tunnel-manager.js'
import {
  NODE_TUNNEL_CLOSE_PAUSED,
  NODE_TUNNEL_CLOSE_REVOKED,
  verifyTunnelSecret,
} from '../device/node-tunnel-protocol.js'

export const NODE_TUNNEL_PATH = '/api/nodes/tunnel'

export interface NodeTunnelRouteDeps {
  nodeTunnels: NodeTunnelManager
  enforceLegalAcceptance: boolean
  isRestoring: () => boolean
  disposeAcpForDevice?: (orgId: string, deviceId: string) => Promise<number>
}

interface TunnelDeviceAuthRow {
  id: string
  org_id: string
  owner_user_id: string | null
  disconnected_at: string | null
  kind: string
  config_json: string | null
}

interface TunnelUpgradeContext {
  deviceId: string
  orgId: string
  ownerUserId: string
  closeImmediately?: { code: number; reason: string }
}

const upgradeContext = new WeakMap<FastifyRequest, TunnelUpgradeContext>()

function readHeaderString(request: FastifyRequest, name: string): string {
  const raw = request.headers[name]
  if (typeof raw === 'string') return raw.trim()
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0].trim()
  return ''
}

function readBearerToken(request: FastifyRequest): string {
  const auth = readHeaderString(request, 'authorization')
  if (!auth.toLowerCase().startsWith('bearer ')) return ''
  return auth.slice(7).trim()
}

function readStoredTunnelConfig(raw: string | null): { transport: string; hash: string } | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    if (rec.transport !== 'tunnel') return null
    if (typeof rec.tunnelSecretHash !== 'string' || rec.tunnelSecretHash.length !== 64) return null
    return { transport: 'tunnel', hash: rec.tunnelSecretHash }
  } catch {
    return null
  }
}

export function registerNodeTunnelRoutes(
  app: FastifyInstance,
  db: Db,
  deps: NodeTunnelRouteDeps,
): void {
  app.get(
    NODE_TUNNEL_PATH,
    {
      websocket: true,
      preValidation: async (request: FastifyRequest, reply: FastifyReply) => {
        if (enforceRateLimit(request, reply, 'node.tunnel')) return reply
        if (deps.isRestoring()) {
          return reply.code(503).send({ error: 'hub backup restore in progress; retry shortly' })
        }
        const deviceId = readHeaderString(request, 'x-morehelm-device-id')
        const token = readBearerToken(request)
        if (!deviceId || !token) {
          return reply.code(401).send({ error: 'missing device tunnel credentials' })
        }

        const row = await db.get<TunnelDeviceAuthRow>(
          `SELECT id, org_id, owner_user_id, disconnected_at, kind, config_json
             FROM devices
            WHERE id = $1`,
          [deviceId],
        )
        const stored = row && row.kind === 'open-terminal' ? readStoredTunnelConfig(row.config_json) : null
        if (!row || !row.owner_user_id || !stored || !verifyTunnelSecret(token, stored.hash)) {
          return reply.code(401).send({ error: 'invalid device tunnel credentials' })
        }

        // Token verified: distinguish permanent revocation (4003) vs temporary pause (4004).
        const member = await db.get<{ role: string }>(
          'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
          [row.org_id, row.owner_user_id],
        )
        if (!member) {
          upgradeContext.set(request, {
            deviceId: row.id,
            orgId: row.org_id,
            ownerUserId: row.owner_user_id,
            closeImmediately: { code: NODE_TUNNEL_CLOSE_REVOKED, reason: 'owner offboarded' },
          })
          return
        }

        if (row.disconnected_at) {
          upgradeContext.set(request, {
            deviceId: row.id,
            orgId: row.org_id,
            ownerUserId: row.owner_user_id,
            closeImmediately: { code: NODE_TUNNEL_CLOSE_PAUSED, reason: 'device disconnected' },
          })
          return
        }

        if (deps.enforceLegalAcceptance && !(await hasAcceptedCurrentTerms(db, row.owner_user_id))) {
          upgradeContext.set(request, {
            deviceId: row.id,
            orgId: row.org_id,
            ownerUserId: row.owner_user_id,
            closeImmediately: { code: NODE_TUNNEL_CLOSE_PAUSED, reason: 'terms acceptance required' },
          })
          return
        }

        upgradeContext.set(request, {
          deviceId: row.id,
          orgId: row.org_id,
          ownerUserId: row.owner_user_id,
        })
      },
    },
    (socket, request) => {
      const ctx = upgradeContext.get(request)
      upgradeContext.delete(request)
      if (!ctx) {
        socket.close(NODE_TUNNEL_CLOSE_REVOKED, 'unauthorized')
        return
      }
      if (ctx.closeImmediately) {
        socket.close(ctx.closeImmediately.code, ctx.closeImmediately.reason)
        return
      }
      deps.nodeTunnels.registerConnection(ctx.deviceId, ctx.orgId, ctx.ownerUserId, socket)
      void writeAudit(db, {
        orgId: ctx.orgId,
        actorUserId: ctx.ownerUserId,
        action: AUDIT_ACTIONS.deviceTunnelConnect,
        targetType: 'device',
        targetId: ctx.deviceId,
        ip: clientIp(request),
      }).catch(() => undefined)
    },
  )
}
