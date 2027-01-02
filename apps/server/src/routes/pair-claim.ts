/**
 * `POST /api/pair/claim`: a new computer presents a single-use pairing code or
 * a reusable enrollment key and becomes one of the creator's devices.
 */
import { createHash } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Device, Role } from '@morehelm/shared'
import type { Db } from '../db.js'
import { newId, nowIso, withTransaction } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { serializeOpenTerminalConfig } from '../device/open-terminal.js'
import type { NodeTunnelManager } from '../device/node-tunnel-manager.js'
import {
  NODE_TUNNEL_CLOSE_REVOKED,
  formatTunnelBaseUrl,
  generateTunnelSecret,
} from '../device/node-tunnel-protocol.js'
import { hasAcceptedCurrentTerms } from '../legal-acceptance.js'
import { createNotification } from '../notifications.js'
import { enforceRateLimit } from '../rate-limit.js'
import { DEFAULT_DEVICE_SANDBOX_POLICY, parseDeviceSandboxPolicy } from '../sandbox-policy.js'
import { ForbiddenError, HttpError, sendError } from '../tenancy.js'
import {
  MAX_DEVICE_NAME_LENGTH,
  OPEN_TERMINAL_DEVICE_CAPABILITIES,
  PAIRING_CLAIM_PATH,
  asRecord,
  assertDeviceBaseUrlSaveable,
  hashPairingCode,
  insertDeviceRow,
  parseCreateConfig,
} from './devices.js'
import { findEnrollmentGrant, type ClaimGrant } from './enrollment-keys.js'

interface PairingGrantRow {
  id: string
  org_id: string
  created_by: string
  expires_at: string
  claimed_at: string | null
}

// A random secret the installer keeps. Whoever presents it may replace that
// device, so it has to be long and unguessable, never a hardware id.
const MACHINE_ID_RE = /^[A-Za-z0-9._:-]{32,128}$/

const hashMachineId = (id: string): string => createHash('sha256').update(id).digest('hex')

export function parseMachineId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return MACHINE_ID_RE.test(trimmed) ? trimmed : null
}

export function extractMachineId(configJson: string | null | undefined): string | null {
  if (!configJson) return null
  try {
    const parsed = JSON.parse(configJson) as Record<string, unknown>
    return typeof parsed?.machineIdHash === 'string' ? parsed.machineIdHash : null
  } catch {
    return null
  }
}

export function attachMachineId(configJson: string, machineId: string | null): string {
  if (!machineId) return configJson
  try {
    const parsed = JSON.parse(configJson) as Record<string, unknown>
    return JSON.stringify({ ...parsed, machineIdHash: hashMachineId(machineId) })
  } catch {
    return configJson
  }
}

async function findPairingGrant(db: Db, code: string): Promise<ClaimGrant> {
  const row = await db.get<PairingGrantRow>(
    'SELECT id, org_id, created_by, expires_at, claimed_at FROM pairing_codes WHERE code_hash = $1',
    [hashPairingCode(code)],
  )
  // One generic answer for unknown and expired codes (no oracle).
  if (!row || Date.parse(row.expires_at) <= Date.now()) {
    throw new HttpError(400, 'invalid or expired pairing code')
  }
  if (row.claimed_at) throw new HttpError(409, 'pairing code already used')
  return {
    orgId: row.org_id,
    userId: row.created_by,
    async consume(tx, _role, claimedAt, deviceId) {
      const claimed = await tx.run(
        'UPDATE pairing_codes SET claimed_at = $1, device_id = $2 WHERE id = $3 AND claimed_at IS NULL',
        [claimedAt, deviceId, row.id],
      )
      if (claimed === 0) throw new HttpError(409, 'pairing code already used')
    },
  }
}

export function registerPairClaimRoute(
  app: FastifyInstance,
  db: Db,
  {
    enforceLegalAcceptance,
    nodeTunnels,
  }: { enforceLegalAcceptance: boolean; nodeTunnels?: NodeTunnelManager },
): void {
  // Claim: public (the node has no hub account) but rate-limited per IP and
  // gated by the single-use code itself. The installer's curl has no browser
  // provenance, so the CSRF double-submit does not apply (see security.ts).
  app.post(PAIRING_CLAIM_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      if (enforceRateLimit(request, reply, 'pair.claim')) return reply
      const body = asRecord(request.body)
      const code = typeof body.code === 'string' ? body.code : ''
      const key = typeof body.enrollmentKey === 'string' ? body.enrollmentKey.trim() : ''
      if (!code.trim() && !key) throw new HttpError(400, 'code is required')
      const name =
        typeof body.name === 'string' && body.name.trim()
          ? body.name.trim().slice(0, MAX_DEVICE_NAME_LENGTH)
          : 'New node'
      const machineId = parseMachineId(body.machineId)
      const wantsTunnel = body.transport === 'tunnel'
      const config = wantsTunnel ? null : parseCreateConfig(body)
      if (!wantsTunnel) {
        if (!config) throw new HttpError(400, 'baseUrl must be an http(s) URL')
        if (!config.token) throw new HttpError(400, 'token is required')
      }
      const sandbox =
        body.sandbox !== undefined
          ? parseDeviceSandboxPolicy(body.sandbox)
          : { ...DEFAULT_DEVICE_SANDBOX_POLICY }

      // Either credential resolves to a grant: who the device will belong to,
      // and how to spend one use of it inside the claim transaction.
      const grant = key ? await findEnrollmentGrant(db, key) : await findPairingGrant(db, code)

      // Only now, with a live code in hand: checking the address before
      // the code would let anyone who asked learn how the hub resolves a
      // name, and checking it inside the transaction would burn the code
      // on a refused URL. Here a blocked address leaves the code
      // claimable once the installer has a real one. That ordering keeps
      // the endpoint from being a public DNS oracle, which isn't the
      // same as telling a code holder nothing -- they still get an
      // answer per attempt until the code is claimed or expires, and a
      // name with no usable address says so. The claim rate limit and
      // the code's ten minutes are what bound that, and the person
      // holding the code is the one the minter handed it to.
      if (!wantsTunnel && config) await assertDeviceBaseUrlSaveable(config.baseUrl)
      let effectiveDeviceId = newId()
      let deduplicated = false
      const tunnelSecret = wantsTunnel ? generateTunnelSecret() : null
      const claimedAt = nowIso()
      // Claim, device insert/update and audit commit or roll back together. The
      // atomic UPDATE ... WHERE claimed_at IS NULL still decides the race
      // (only the first caller flips the row), but if the write then fails,
      // the flip rolls back with it — the code stays unclaimed and the
      // installer can retry instead of finding the code permanently burned.
      await withTransaction(db, async (tx) => {
        // Re-verify at claim time that the minter is still a member of the org
        // (an ex-member must not register a node after removal). Role-policy
        // narrowing after mint intentionally keeps an in-flight code claimable
        // while the user remains a member (see test/device-registration.test.ts).
        const minter = await tx.get<{ role: Role }>(
          'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
          [grant.orgId, grant.userId],
        )
        if (!minter) {
          throw new ForbiddenError(
            `the user who created this ${grant.keyId ? 'enrollment key' : 'pairing code'} is no longer a member of this workspace`,
          )
        }
        // A pairing code is a capability the minter handed to a machine,
        // and this claim carries no session for the HTTP legal gate to
        // check (#66). The code isn't consumed by the refusal — the
        // throw rolls the transaction back before the flip — so the
        // installer can retry the same code once its owner has accepted,
        // as long as it hasn't expired in the meantime.
        if (
          enforceLegalAcceptance &&
          !(await hasAcceptedCurrentTerms(tx, grant.userId))
        ) {
          throw new ForbiddenError(
            `the user who created this ${grant.keyId ? 'enrollment key' : 'pairing code'} has not accepted the current terms; they need to sign in and accept them, then run the installer again`,
          )
        }

        // If the installer sent a stable machineId and this owner already has
        // an open-terminal device with that machineId in this org, update that
        // row in place instead of creating a duplicate device entry.
        if (machineId) {
          const existingRows = await tx.all<{ id: string; config_json: string | null }>(
            `SELECT id, config_json FROM devices
             WHERE org_id = $1 AND owner_user_id = $2 AND kind = 'open-terminal'
             ORDER BY created_at DESC`,
            [grant.orgId, grant.userId],
          )
          const match = existingRows.find((r) => extractMachineId(r.config_json) === hashMachineId(machineId))
          if (match) {
            effectiveDeviceId = match.id
            deduplicated = true
          }
        }

        const storedConfigJson = attachMachineId(
          wantsTunnel
            ? JSON.stringify({
                transport: 'tunnel',
                baseUrl: formatTunnelBaseUrl(effectiveDeviceId),
                tunnelSecretHash: tunnelSecret!.hash,
              })
            : serializeOpenTerminalConfig(config!),
          machineId,
        )

        await grant.consume(tx, minter.role, claimedAt, effectiveDeviceId)
        if (deduplicated) {
          await tx.run(
            `UPDATE devices
             SET name = $1,
                 status = 'unknown',
                 config_json = $2,
                 disconnected_at = NULL,
                 sandbox_mode = $3,
                 sandbox_backend = $4,
                 sandbox_network = $5,
                 sandbox_workspace_root = $6,
                 enrollment_key_id = COALESCE($7, enrollment_key_id)
             WHERE id = $8 AND org_id = $9 AND owner_user_id = $10`,
            [
              name,
              storedConfigJson,
              sandbox.mode,
              sandbox.backend,
              sandbox.network,
              sandbox.mode !== 'none' ? (sandbox.workspaceRoot ?? null) : null,
              grant.keyId ?? null,
              effectiveDeviceId,
              grant.orgId,
              grant.userId,
            ],
          )
        } else {
          const device: Device & { isHubLocal: boolean } = {
            id: effectiveDeviceId,
            orgId: grant.orgId,
            ownerUserId: grant.userId,
            name,
            kind: 'open-terminal',
            isHubLocal: false,
            status: 'unknown',
            capabilities: OPEN_TERMINAL_DEVICE_CAPABILITIES,
            sandbox,
            createdAt: claimedAt,
            ...(grant.keyId ? { enrollmentKeyId: grant.keyId } : {}),
            config: { baseUrl: wantsTunnel ? formatTunnelBaseUrl(effectiveDeviceId) : config!.baseUrl },
            hasToken: true,
            transport: wantsTunnel ? 'tunnel' : 'direct',
          }
          await insertDeviceRow(tx, device, storedConfigJson)
        }
        await writeAudit(tx, {
          orgId: grant.orgId,
          actorUserId: grant.userId,
          action: AUDIT_ACTIONS.devicePairingClaim,
          targetType: 'device',
          targetId: effectiveDeviceId,
          metadata: {
            name,
            via: grant.keyId ? 'enrollment_key' : 'pairing',
            ...(grant.keyId ? { enrollmentKeyId: grant.keyId } : {}),
            transport: wantsTunnel ? 'tunnel' : 'direct',
            ...(deduplicated ? { deduplicated: true } : {}),
          },
          ip: clientIp(request),
        })
      })
      // The old key no longer works; don't leave its connection open.
      if (deduplicated) nodeTunnels?.disconnectDevice(effectiveDeviceId, NODE_TUNNEL_CLOSE_REVOKED, 'device paired again')
      if (grant.keyId) {
        // The device is already joined; a failed notice must not turn that into an error.
        await createNotification(db, {
          userId: grant.userId,
          orgId: grant.orgId,
          type: 'device_joined',
          title: 'A computer joined with an enrollment key',
          body: `"${name}" joined using the key "${grant.keyName}". If you don't recognise it, remove it and revoke the key.`,
          deviceName: name,
        }).catch((err: unknown) => request.log.warn({ err }, 'enrollment notification failed'))
      }
      return reply.send(
        tunnelSecret
          ? { ok: true, deviceId: effectiveDeviceId, tunnelToken: tunnelSecret.token, ...(deduplicated ? { deduplicated: true } : {}) }
          : { ok: true, deviceId: effectiveDeviceId, ...(deduplicated ? { deduplicated: true } : {}) },
      )
    } catch (err) {
      return sendError(reply, err)
    }
  })
}
