/**
 * Delegated device access grant lifecycle (schema v44).
 *
 * All grant-ending paths (owner revoke, expiry sweeper, downgrade, member
 * offboarding, device disconnect/delete) converge on {@link endDeviceGrant}
 * so database state, audit logging, run cancellation, ephemeral session
 * disposal, and browser-tab closure stay consistent.
 */
import type { FastifyRequest } from 'fastify'
import type { DeviceGrantEndReason, DeviceSharingDisclosure } from '@morehelm/shared'
import type { Db } from './db.js'
import { nowIso, withTransaction } from './db.js'
import { AUDIT_ACTIONS, clientIp, writeAuditOrThrow } from './audit.js'
import { createNotification } from './notifications.js'
import type { RunRegistry } from './runs.js'
import {
  closeOpenTerminalBrowserSession,
  parseOpenTerminalConfig,
  type OpenTerminalBrowserCloseOptions,
  type OpenTerminalConfig,
} from './device/open-terminal.js'

/** Optional live-work dependencies for post-commit grant teardown. */
export interface DeviceGrantDeps {
  runs?: RunRegistry
  disposeEphemeralForUserOnDevice?: (orgId: string, userId: string, deviceId: string) => Promise<number>
  disposeAcpForUserOnDevice?: (orgId: string, userId: string, deviceId: string) => Promise<number>
  disposeAcpForDevice?: (orgId: string, deviceId: string) => Promise<number>
  cancelGraceMs?: number
  closeBrowserTab?: BrowserTabCloseFn
}

/** Injectable tab-closer used by {@link retryPendingBrowserSessionCloses}. */
export type BrowserTabCloseFn = (
  config: OpenTerminalConfig,
  options: OpenTerminalBrowserCloseOptions,
) => Promise<boolean>

/** Arguments for {@link endDeviceGrant}. */
export interface EndDeviceGrantInput {
  grantId: string
  orgId: string
  reason: DeviceGrantEndReason
  endedByUserId?: string | null
  revokeAccessOnly?: boolean
  request?: FastifyRequest
  ip?: string | null
  metadata?: Record<string, unknown>
}

/** Summary returned by {@link endDeviceGrant} (null if missing or already ended). */
export interface EndDeviceGrantResult {
  grantId: string
  orgId: string
  deviceId: string
  granteeUserId: string
  reason: DeviceGrantEndReason
  scheduledTasksDisabled: number
  queuedPromptsFailed: number
  browserClosesQueued: number
  runsCancelled: number
  runStartsCancelled: number
  ephemeralSessionsDisposed: number
  browserClosesRetried: number
}

/** Default interval for {@link startDeviceGrantExpirySweeper} (1 minute). */
export const DEFAULT_DEVICE_GRANT_EXPIRY_INTERVAL_MS = 60_000
const DEFAULT_CANCEL_GRACE_MS = 5_000

/**
 * End an active device grant atomically with transactional audit logging, then
 * tear down in-process live work and retry browser tab closures post-commit.
 *
 * Returns `null` when the grant does not exist or has already ended.
 */
export async function endDeviceGrant(
  db: Db,
  deps: DeviceGrantDeps,
  input: EndDeviceGrantInput,
): Promise<EndDeviceGrantResult | null> {
  const now = nowIso()
  const ip = input.ip ?? (input.request ? clientIp(input.request) : null)

  const txResult = await withTransaction(db, async (tx) => {
    const grant = await tx.get<{
      id: string
      org_id: string
      device_id: string
      grantee_user_id: string
      level: string
      ended_at: string | null
    }>(
      `SELECT id, org_id, device_id, grantee_user_id, level, ended_at
         FROM device_grants
        WHERE id = $1 AND org_id = $2`,
      [input.grantId, input.orgId],
    )
    if (!grant || grant.ended_at !== null) return null

    const device = await tx.get<{ owner_user_id: string | null; name: string | null }>(
      `SELECT owner_user_id, name FROM devices WHERE id = $1 AND org_id = $2`,
      [grant.device_id, input.orgId],
    )

    const updated = await tx.run(
      `UPDATE device_grants
          SET ended_at = $1,
              updated_at = $1,
              end_reason = $2,
              ended_by_user_id = $3
        WHERE id = $4 AND org_id = $5 AND ended_at IS NULL`,
      [now, input.reason, input.endedByUserId ?? null, grant.id, input.orgId],
    )
    if (updated === 0) return null

    const scheduledTasksDisabled = await tx.run(
      `UPDATE scheduled_tasks
          SET enabled = 0, next_run_at = NULL, updated_at = $1
        WHERE org_id = $2 AND user_id = $3 AND device_id = $4 AND enabled = 1`,
      [now, input.orgId, grant.grantee_user_id, grant.device_id],
    )
    const queuedPromptsFailed = await tx.run(
      `UPDATE queued_prompts
          SET status = 'failed',
              error = $1,
              resolved_at = $2
        WHERE org_id = $3 AND user_id = $4 AND device_id = $5 AND status IN ('queued', 'paused')`,
      [
        `device access grant ended (${input.reason})`,
        now,
        input.orgId,
        grant.grantee_user_id,
        grant.device_id,
      ],
    )
    const browserClosesQueued = await tx.run(
      `UPDATE device_grant_browser_sessions
          SET close_requested_at = $1
        WHERE org_id = $2
          AND device_id = $3
          AND user_id = $4
          AND (grant_id = $5 OR grant_id IS NULL)
          AND closed_at IS NULL
          AND close_requested_at IS NULL`,
      [now, input.orgId, grant.device_id, grant.grantee_user_id, grant.id],
    )

    const action =
      input.reason === 'expired'
        ? AUDIT_ACTIONS.deviceGrantExpire
        : input.reason === 'downgraded'
          ? AUDIT_ACTIONS.deviceGrantUpdate
          : AUDIT_ACTIONS.deviceGrantRevoke

    await writeAuditOrThrow(tx, {
      orgId: input.orgId,
      actorUserId: input.endedByUserId ?? null,
      action,
      targetType: 'device',
      targetId: grant.device_id,
      ip,
      metadata: {
        deviceId: grant.device_id,
        ownerUserId: device?.owner_user_id ?? null,
        grantId: grant.id,
        granteeUserId: grant.grantee_user_id,
        level: grant.level,
        endReason: input.reason,
        revokeAccessOnly: Boolean(input.revokeAccessOnly),
        ...(scheduledTasksDisabled > 0 ? { scheduledTasksDisabled } : {}),
        ...(queuedPromptsFailed > 0 ? { queuedPromptsFailed } : {}),
        ...(browserClosesQueued > 0 ? { browserClosesQueued } : {}),
        ...(input.metadata ?? {}),
      },
    })

    return {
      grantId: grant.id,
      orgId: input.orgId,
      deviceId: grant.device_id,
      deviceName: device?.name ?? null,
      granteeUserId: grant.grantee_user_id,
      reason: input.reason,
      scheduledTasksDisabled,
      queuedPromptsFailed,
      browserClosesQueued,
    }
  })

  if (!txResult) return null

  const [runResult, ephemeralSessionsDisposed, _acpDisposed, browserRetry] = await Promise.all([
    deps.runs
      ? deps.runs.cancelForUserOnDevice(
          txResult.orgId,
          txResult.granteeUserId,
          txResult.deviceId,
          deps.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS,
          'offboarded',
        )
      : Promise.resolve({ cancelled: 0, settled: 0, startsCancelled: 0 }),
    deps.disposeEphemeralForUserOnDevice
      ? deps
          .disposeEphemeralForUserOnDevice(
            txResult.orgId,
            txResult.granteeUserId,
            txResult.deviceId,
          )
          .catch(() => 0)
      : Promise.resolve(0),
    deps.disposeAcpForUserOnDevice
      ? deps
          .disposeAcpForUserOnDevice(
            txResult.orgId,
            txResult.granteeUserId,
            txResult.deviceId,
          )
          .catch(() => 0)
      : Promise.resolve(0),
    retryPendingBrowserSessionCloses(db, txResult.deviceId, deps.closeBrowserTab).catch(() => ({
      attempted: 0,
      closed: 0,
      failed: 0,
    })),
    createNotification(db, {
      userId: txResult.granteeUserId,
      orgId: txResult.orgId,
      type: 'device_grant',
      title:
        txResult.reason === 'expired' ? 'Device access expired' : 'Device access revoked',
      body:
        txResult.reason === 'expired'
          ? `Your access grant for ${txResult.deviceName ?? 'a device'} has expired.`
          : `Your access grant for ${txResult.deviceName ?? 'a device'} was revoked.`,
      ...(txResult.deviceName ? { deviceName: txResult.deviceName } : {}),
    }).catch(() => {}),
  ])

  const { deviceName: _deviceName, ...publicResult } = txResult
  return {
    ...publicResult,
    runsCancelled: runResult.cancelled,
    runStartsCancelled: runResult.startsCancelled,
    ephemeralSessionsDisposed,
    browserClosesRetried: browserRetry.closed,
  }
}

/** Result counts from {@link retryPendingBrowserSessionCloses}. */
export interface BrowserSessionCloseRetryResult {
  attempted: number
  closed: number
  failed: number
}

/**
 * Best-effort retry closing open-terminal browser tabs whose grant ended.
 * Marks `closed_at` on success or 404/gone; records `last_error` otherwise.
 */
export async function retryPendingBrowserSessionCloses(
  db: Db,
  deviceId?: string,
  closeTabFn: BrowserTabCloseFn = closeOpenTerminalBrowserSession,
): Promise<BrowserSessionCloseRetryResult> {
  const rows = deviceId
    ? await db.all<{
        id: string
        device_id: string
        session_id: string
        session_key: string
        kind: string
        config_json: string | null
        disconnected_at: string | null
      }>(
        `SELECT s.id, s.device_id, s.session_id, s.session_key,
                d.kind, d.config_json, d.disconnected_at
           FROM device_grant_browser_sessions s
           JOIN devices d ON d.id = s.device_id AND d.org_id = s.org_id
          WHERE s.device_id = $1
            AND s.close_requested_at IS NOT NULL
            AND s.closed_at IS NULL`,
        [deviceId],
      )
    : await db.all<{
        id: string
        device_id: string
        session_id: string
        session_key: string
        kind: string
        config_json: string | null
        disconnected_at: string | null
      }>(
        `SELECT s.id, s.device_id, s.session_id, s.session_key,
                d.kind, d.config_json, d.disconnected_at
           FROM device_grant_browser_sessions s
           JOIN devices d ON d.id = s.device_id AND d.org_id = s.org_id
          WHERE s.close_requested_at IS NOT NULL
            AND s.closed_at IS NULL`,
      )

  let attempted = 0
  let closed = 0
  let failed = 0
  const now = nowIso()

  for (const row of rows) {
    if (row.kind !== 'open-terminal') {
      await db.run(
        `UPDATE device_grant_browser_sessions SET closed_at = $1, last_error = NULL WHERE id = $2`,
        [now, row.id],
      )
      closed += 1
      continue
    }
    const config = parseOpenTerminalConfig(row.config_json)
    if (!config) {
      await db.run(
        `UPDATE device_grant_browser_sessions SET last_error = $1 WHERE id = $2`,
        [
          row.disconnected_at ? 'device is disconnected' : 'device has no baseUrl configured',
          row.id,
        ],
      )
      failed += 1
      continue
    }
    attempted += 1
    try {
      // Returns true on close, false on 404 (already gone) — both are terminal.
      await closeTabFn(config, { sessionId: row.session_id, sessionKey: row.session_key })
      await db.run(
        `UPDATE device_grant_browser_sessions SET closed_at = $1, last_error = NULL WHERE id = $2`,
        [now, row.id],
      )
      closed += 1
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const prefix = row.disconnected_at ? 'device is disconnected; close failed: ' : ''
      await db.run(
        `UPDATE device_grant_browser_sessions SET last_error = $1 WHERE id = $2`,
        [`${prefix}${msg}`.slice(0, 500), row.id],
      )
      failed += 1
    }
  }

  return { attempted, closed, failed }
}

/**
 * Find all expired active grants and end them via {@link endDeviceGrant}.
 */
export async function sweepExpiredDeviceGrants(
  db: Db,
  deps: DeviceGrantDeps = {},
  now: string = nowIso(),
): Promise<number> {
  const expired = await db.all<{ id: string; org_id: string }>(
    `SELECT id, org_id
       FROM device_grants
      WHERE ended_at IS NULL AND expires_at <= $1`,
    [now],
  )
  let count = 0
  for (const row of expired) {
    try {
      const ended = await endDeviceGrant(db, deps, {
        grantId: row.id,
        orgId: row.org_id,
        reason: 'expired',
        endedByUserId: null,
      })
      if (ended) count += 1
    } catch (err) {
      console.error(`[device-grants] failed to expire grant ${row.id}:`, err)
    }
  }
  return count
}

/**
 * Start the periodic expiry sweeper (unref'd so it never keeps the process alive).
 */
export function startDeviceGrantExpirySweeper(
  db: Db,
  deps: DeviceGrantDeps = {},
  intervalMs: number = DEFAULT_DEVICE_GRANT_EXPIRY_INTERVAL_MS,
): { stop: () => void } {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    return { stop: () => undefined }
  }
  let running = false
  let stopped = false
  const timer = setInterval(() => {
    if (stopped || running) return
    running = true
    void (async () => {
      try {
        await sweepExpiredDeviceGrants(db, deps)
        await retryPendingBrowserSessionCloses(db, undefined, deps.closeBrowserTab).catch(() => {})
      } catch (err) {
        console.error('[device-grants] expiry sweep failed:', err)
      } finally {
        running = false
      }
    })()
  }, Math.floor(intervalMs))

  if (typeof (timer as unknown as { unref?: unknown }).unref === 'function') {
    ;(timer as unknown as { unref: () => void }).unref()
  }

  return {
    stop: () => {
      stopped = true
      clearInterval(timer)
    },
  }
}

/**
 * Return metadata-only names/counts of MCP servers, provider credentials, and
 * local providers delivered onto a device (never secrets, tokens, or hashes).
 */
export async function getDeviceSharingDisclosure(
  db: Db,
  orgId: string,
  deviceId: string,
): Promise<DeviceSharingDisclosure> {
  const [mcpRows, providerRows, localRows] = await Promise.all([
    db.all<{ name: string }>(
      `SELECT name
         FROM device_mcp_servers
        WHERE org_id = $1 AND device_id = $2
        ORDER BY name ASC`,
      [orgId, deviceId],
    ),
    db.all<{ provider: string }>(
      `SELECT provider
         FROM device_provider_credentials
        WHERE org_id = $1 AND device_id = $2
        ORDER BY provider ASC`,
      [orgId, deviceId],
    ),
    db.all<{ provider: string }>(
      `SELECT provider
         FROM device_local_providers
        WHERE org_id = $1 AND device_id = $2
        ORDER BY provider ASC`,
      [orgId, deviceId],
    ),
  ])
  const deliveredMcpServers = mcpRows.map((r) => r.name)
  const deliveredProviders = providerRows.map((r) => r.provider)
  const localProviders = localRows.map((r) => r.provider)
  return {
    deviceId,
    deliveredMcpServers,
    deliveredProviders,
    localProviders,
    counts: {
      mcpServers: deliveredMcpServers.length,
      providers: deliveredProviders.length,
      localProviders: localProviders.length,
    },
  }
}
