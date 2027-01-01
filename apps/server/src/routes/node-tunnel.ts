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
import WebSocket, { type RawData } from 'ws'
import type { Db } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { hasAcceptedCurrentTerms } from './legal.js'
import { enforceRateLimit, enforceUserRateLimit } from '../rate-limit.js'
import { HttpError, NotFoundError, requireSession, sendError } from '../tenancy.js'
import type { NodeTunnelManager } from '../device/node-tunnel-manager.js'
import {
  NODE_TUNNEL_CLOSE_PAUSED,
  NODE_TUNNEL_CLOSE_REVOKED,
  formatTunnelBaseUrl,
  generateTunnelSecret,
  verifyTunnelSecret,
} from '../device/node-tunnel-protocol.js'
import { drainThenDisconnect } from '../device/tunnel-drain.js'
import { OPEN_TERMINAL_DEVICE_CAPABILITIES } from './devices.js'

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
  token: string
  orgId: string
  ownerUserId: string
  closeImmediately?: { code: number; reason: string }
}

type TunnelAuthOutcome =
  | { kind: 'unauthorized' }
  | { kind: 'close'; code: number; reason: string; deviceId: string; orgId: string; ownerUserId: string }
  | { kind: 'ok'; deviceId: string; orgId: string; ownerUserId: string }

const upgradeContext = new WeakMap<FastifyRequest, TunnelUpgradeContext>()

async function verifyTunnelDeviceAccess(
  db: Db,
  deviceId: string,
  token: string,
  enforceLegalAcceptance: boolean,
): Promise<TunnelAuthOutcome> {
  const row = await db.get<TunnelDeviceAuthRow>(
    `SELECT id, org_id, owner_user_id, disconnected_at, kind, config_json
       FROM devices
      WHERE id = $1`,
    [deviceId],
  )
  const stored = row && row.kind === 'open-terminal' ? readStoredTunnelConfig(row.config_json) : null
  if (!row || !row.owner_user_id || !stored || !verifyTunnelSecret(token, stored.hash)) {
    return { kind: 'unauthorized' }
  }
  const member = await db.get<{ role: string }>(
    'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
    [row.org_id, row.owner_user_id],
  )
  if (!member) {
    return {
      kind: 'close',
      code: NODE_TUNNEL_CLOSE_REVOKED,
      reason: 'owner offboarded',
      deviceId: row.id,
      orgId: row.org_id,
      ownerUserId: row.owner_user_id,
    }
  }
  if (row.disconnected_at) {
    return {
      kind: 'close',
      code: NODE_TUNNEL_CLOSE_PAUSED,
      reason: 'device disconnected',
      deviceId: row.id,
      orgId: row.org_id,
      ownerUserId: row.owner_user_id,
    }
  }
  if (enforceLegalAcceptance && !(await hasAcceptedCurrentTerms(db, row.owner_user_id))) {
    return {
      kind: 'close',
      code: NODE_TUNNEL_CLOSE_PAUSED,
      reason: 'terms acceptance required',
      deviceId: row.id,
      orgId: row.org_id,
      ownerUserId: row.owner_user_id,
    }
  }
  return { kind: 'ok', deviceId: row.id, orgId: row.org_id, ownerUserId: row.owner_user_id }
}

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

function closeTunnelAfterAgents(
  deps: NodeTunnelRouteDeps,
  orgId: string,
  deviceId: string,
  reason: string,
): Promise<void> {
  return drainThenDisconnect({
    baseUrl: formatTunnelBaseUrl(deviceId),
    work: async () => deps.disposeAcpForDevice?.(orgId, deviceId),
    disconnect: () => deps.nodeTunnels.disconnectDevice(deviceId, NODE_TUNNEL_CLOSE_REVOKED, reason),
  })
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

        const auth = await verifyTunnelDeviceAccess(db, deviceId, token, deps.enforceLegalAcceptance)
        if (auth.kind === 'unauthorized') {
          return reply.code(401).send({ error: 'invalid device tunnel credentials' })
        }
        if (auth.kind === 'close') {
          upgradeContext.set(request, {
            deviceId: auth.deviceId,
            token,
            orgId: auth.orgId,
            ownerUserId: auth.ownerUserId,
            closeImmediately: { code: auth.code, reason: auth.reason },
          })
          return
        }
        upgradeContext.set(request, {
          deviceId: auth.deviceId,
          token,
          orgId: auth.orgId,
          ownerUserId: auth.ownerUserId,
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
      // Buffer any immediate frames (e.g. `hello`) while re-verifying DB state post-upgrade
      // so concurrent disconnect/delete/rotation/offboarding cannot race past preValidation.
      const buffered: Array<[RawData, boolean]> = []
      const onEarlyMessage = (raw: RawData, isBinary: boolean) => {
        if (buffered.length < 16) buffered.push([raw, isBinary])
      }
      socket.on('message', onEarlyMessage)
      void (async () => {
        try {
          if (deps.isRestoring()) {
            socket.off('message', onEarlyMessage)
            socket.close(1001, 'backup restore')
            return
          }
          const admissionEpoch = deps.nodeTunnels.admissionEpoch()
          const verified = await verifyTunnelDeviceAccess(
            db,
            ctx.deviceId,
            ctx.token,
            deps.enforceLegalAcceptance,
          )
          socket.off('message', onEarlyMessage)
          if (socket.readyState !== WebSocket.OPEN) return
          if (verified.kind === 'unauthorized') {
            socket.close(NODE_TUNNEL_CLOSE_REVOKED, 'revoked')
            return
          }
          if (verified.kind === 'close') {
            socket.close(verified.code, verified.reason)
            return
          }
          if (deps.nodeTunnels.admissionEpoch() !== admissionEpoch) {
            // Something was revoked or drained while the check ran. 1001 makes the node
            // reconnect, and the fresh attempt is judged against the current state.
            socket.close(1001, 'authorization changed; reconnect')
            return
          }
          deps.nodeTunnels.registerConnection(
            verified.deviceId,
            verified.orgId,
            verified.ownerUserId,
            socket,
          )
          for (const [raw, isBinary] of buffered) {
            socket.emit('message', raw, isBinary)
          }
          buffered.length = 0
          void writeAudit(db, {
            orgId: verified.orgId,
            actorUserId: verified.ownerUserId,
            action: AUDIT_ACTIONS.deviceTunnelConnect,
            targetType: 'device',
            targetId: verified.deviceId,
            ip: clientIp(request),
          }).catch(() => undefined)
        } catch {
          socket.off('message', onEarlyMessage)
          try {
            socket.close(1011, 'tunnel verification error')
          } catch {
            // Already closed.
          }
        }
      })()
    },
  )

  // In-place migration: switch an existing Direct open-terminal device to Tunnel
  // preserving deviceId, conversations, projects, scheduled tasks, and grants.
  app.post<{ Params: { id: string } }>(
    '/api/devices/:id/enable-tunnel',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        if (enforceUserRateLimit(request, reply, 'device.tunnel.migrate', session.user.id)) return reply
        const deviceId = request.params.id?.trim() ?? ''
        const row = await db.get<TunnelDeviceAuthRow>(
          `SELECT id, org_id, owner_user_id, disconnected_at, kind, config_json
             FROM devices
            WHERE id = $1 AND org_id = $2 AND owner_user_id = $3`,
          [deviceId, session.org.id, session.user.id],
        )
        if (!row) {
          throw new NotFoundError('device not found')
        }
        if (row.kind !== 'open-terminal') {
          throw new HttpError(400, 'only open-terminal devices can switch to outbound tunnel mode')
        }
        const { token, hash } = generateTunnelSecret()
        const configJson = JSON.stringify({
          transport: 'tunnel',
          baseUrl: formatTunnelBaseUrl(row.id),
          tunnelSecretHash: hash,
        })
        await db.run(
          `UPDATE devices
              SET config_json = $1,
                  capabilities_json = $2
            WHERE id = $3 AND org_id = $4 AND owner_user_id = $5`,
          [
            configJson,
            JSON.stringify(OPEN_TERMINAL_DEVICE_CAPABILITIES),
            row.id,
            session.org.id,
            session.user.id,
          ],
        )
        await closeTunnelAfterAgents(deps, session.org.id, row.id, 'tunnel reconfigured')
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.deviceTunnelEnable,
          targetType: 'device',
          targetId: row.id,
          ip: clientIp(request),
        })
        return reply.send({ ok: true, deviceId: row.id, tunnelToken: token })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  // Rotate tunnel token for an existing tunneled device; disconnects active socket with 4003.
  app.post<{ Params: { id: string } }>(
    '/api/devices/:id/rotate-tunnel-token',
    async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        if (enforceUserRateLimit(request, reply, 'device.tunnel.rotate', session.user.id)) return reply
        const deviceId = request.params.id?.trim() ?? ''
        const row = await db.get<TunnelDeviceAuthRow>(
          `SELECT id, org_id, owner_user_id, disconnected_at, kind, config_json
             FROM devices
            WHERE id = $1 AND org_id = $2 AND owner_user_id = $3`,
          [deviceId, session.org.id, session.user.id],
        )
        if (!row) {
          throw new NotFoundError('device not found')
        }
        if (row.kind !== 'open-terminal' || !readStoredTunnelConfig(row.config_json)) {
          throw new HttpError(400, 'device is not configured for outbound tunnel transport')
        }
        const { token, hash } = generateTunnelSecret()
        const configJson = JSON.stringify({
          transport: 'tunnel',
          baseUrl: formatTunnelBaseUrl(row.id),
          tunnelSecretHash: hash,
        })
        await db.run(
          `UPDATE devices SET config_json = $1 WHERE id = $2 AND org_id = $3 AND owner_user_id = $4`,
          [configJson, row.id, session.org.id, session.user.id],
        )
        await closeTunnelAfterAgents(deps, session.org.id, row.id, 'token rotated')
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.deviceTunnelRotate,
          targetType: 'device',
          targetId: row.id,
          ip: clientIp(request),
        })
        return reply.send({ ok: true, tunnelToken: token })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )
}
