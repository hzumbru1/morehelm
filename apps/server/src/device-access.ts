/**
 * Per-user device access (schema version 25).
 *
 * Devices are isolated per user by design. A device belongs to the user
 * who registered it (`devices.owner_user_id`); every device *use* surface
 * (panes, chat, health, delivery targets, scheduled work) loads the
 * device with an owner predicate on top of the org predicate, so a
 * non-owner in the same org gets the same 404 as a foreign org. Org
 * owners/admins keep exactly one power over another user's device:
 * disconnecting it (see routes/devices.ts) — never use, never edit.
 *
 * A disconnected device (`disconnected_at` set) refuses all traffic —
 * including its owner's — until the owner reconnects it.
 * {@link loadDeviceForUse} is the single gate that expresses both rules;
 * management paths in `routes/devices.ts` apply their own ownership/role
 * checks.
 *
 * The same gate carries the hub-host execution check (#49): a
 * `kind: 'local'` device is usable only when the operator opted in AND
 * the owner is an instance admin (see device/local-execution.ts), so a
 * pre-existing local row cannot reach the terminal, provider discovery,
 * conversation path stats, local-provider probes, checkpoint rewind,
 * ephemeral chats, MCP/skill sync, or any future device-use surface that
 * goes through here. Deliberate exceptions are the management paths that
 * never touch the host — list, rename, delete, disconnect, reconnect,
 * plus storing a scheduled task or workspace link that merely names the
 * device (the fire / the pane still pass this gate).
 */
import type { FastifyRequest } from 'fastify'
import type { Device, DeviceAccessLevel, DeviceKind, DeviceSandboxMode } from '@morehelm/shared'
import { OWNER_AGENTS, isOwnerAgent } from '@morehelm/shared'
import type { Db } from './db.js'
import { nowIso } from './db.js'
import { clientIp, writeAudit } from './audit.js'
import { ForbiddenError, HttpError, NotFoundError } from './tenancy.js'
import { LOCAL_EXECUTION_DISABLED, isLocalExecutionAllowed } from './device/local-execution.js'

export type { DeviceAccessLevel }

/** Active row from `device_grants` (schema v44). */
export interface DeviceGrantRow {
  id: string
  org_id: string
  device_id: string
  grantee_user_id: string
  granted_by_user_id: string
  level: DeviceAccessLevel
  reason: string
  expires_at: string
  created_at: string
  updated_at: string
  ended_at: string | null
  end_reason: string | null
  ended_by_user_id: string | null
}

/** Device row with the v25 ownership columns. */
export interface DeviceAccessRow {
  id: string
  org_id: string
  owner_user_id: string | null
  disconnected_at: string | null
  name: string
  kind: DeviceKind
  status: Device['status']
  capabilities_json: string
  config_json: string | null
  requestable?: number
  sandbox_mode?: DeviceSandboxMode | null
  sandbox_workspace_root?: string | null
  created_at: string
}

/** Column list matching {@link DeviceAccessRow}, in select order. */
export const DEVICE_ACCESS_SELECT = `id, org_id, owner_user_id, disconnected_at, name, kind, status, capabilities_json, config_json, requestable, sandbox_mode, sandbox_workspace_root, created_at`

/** The refusal every device-traffic path returns for a severed device. */
export function deviceDisconnectedError(): HttpError {
  return new HttpError(
    409,
    'device is disconnected; its owner must reconnect it before it can be used',
  )
}

/** Throws the disconnected refusal when the device is severed. */
export function assertDeviceConnected(row: Pick<DeviceAccessRow, 'disconnected_at'>): void {
  if (row.disconnected_at) throw deviceDisconnectedError()
}

/**
 * Owner-scoped device load: the row only when `userId` owns the device.
 * A device owned by someone else is indistinguishable from a missing one.
 */
export async function loadOwnedDeviceRow(
  db: Db,
  orgId: string,
  userId: string,
  deviceId: string,
): Promise<DeviceAccessRow> {
  const row = await db.get<DeviceAccessRow>(
    `SELECT ${DEVICE_ACCESS_SELECT} FROM devices WHERE id = $1 AND org_id = $2 AND owner_user_id = $3`,
    [deviceId, orgId, userId],
  )
  if (!row) throw new NotFoundError('device not found')
  return row
}

/**
 * Refuse a `kind: 'local'` device unless the full hub-host gate passes
 * for `userId` (#49). The instance-admin seat is read from the database
 * here rather than taken from a caller, so no surface can forget to pass
 * it or pass the wrong identity — background paths (scheduled fires,
 * checkpoint rewind) get the same answer as interactive ones. A
 * non-local device costs no query.
 */
export async function assertLocalDeviceAllowed(
  db: Db,
  row: { kind: string },
  userId: string,
): Promise<void> {
  if (row.kind !== 'local') return
  const admin = await db.get('SELECT 1 AS x FROM instance_admins WHERE user_id = $1', [userId])
  if (!isLocalExecutionAllowed({ instanceAdmin: Boolean(admin) })) {
    throw new ForbiddenError(LOCAL_EXECUTION_DISABLED)
  }
}

/**
 * Claude and Codex use the sign-in of whoever owns the computer, so only that
 * person may run them, and only on a paired computer. A grant does not cover it.
 */
export function assertAgentAllowed(
  device: Pick<DeviceAccessRow, 'kind' | 'owner_user_id'>,
  userId: string,
  harness: string,
): void {
  if (!isOwnerAgent(harness)) return
  const name = OWNER_AGENTS[harness].name
  if (device.kind !== 'open-terminal') {
    throw new HttpError(400, `${name} runs only on a paired computer`)
  }
  if (device.owner_user_id !== userId) {
    throw new ForbiddenError(`only the owner of this computer can use ${name} on it`)
  }
}

/**
 * Look up an active, unexpired device grant for a member in the org.
 * Joins `memberships` and requires `devices.owner_user_id IS NOT NULL`, so
 * foreign-org grants, non-members, and ownerless devices never match.
 */
export async function loadActiveDeviceGrant(
  db: Db,
  orgId: string,
  userId: string,
  deviceId: string,
  now: string = nowIso(),
): Promise<DeviceGrantRow | null> {
  const row = await db.get<DeviceGrantRow>(
    `SELECT g.id, g.org_id, g.device_id, g.grantee_user_id, g.granted_by_user_id,
            g.level, g.reason, g.expires_at, g.created_at, g.updated_at,
            g.ended_at, g.end_reason, g.ended_by_user_id
       FROM device_grants g
       JOIN devices d ON d.id = g.device_id AND d.org_id = g.org_id
       JOIN memberships m ON m.org_id = g.org_id AND m.user_id = g.grantee_user_id
      WHERE g.org_id = $1
        AND g.device_id = $2
        AND g.grantee_user_id = $3
        AND d.owner_user_id IS NOT NULL
        AND g.ended_at IS NULL
        AND g.expires_at > $4
      ORDER BY CASE g.level WHEN 'full' THEN 0 ELSE 1 END, g.expires_at DESC
      LIMIT 1`,
    [orgId, deviceId, userId, now],
  )
  return row ?? null
}

/**
 * The device-use gate: owner or active grant load + level check + connected
 * check + hub-host gate.
 *
 * Every proxy, chat and delivery path that would make a device do something
 * goes through here with an explicit `'read' | 'full'` access classification.
 */
export async function loadDeviceForUse(
  db: Db,
  orgId: string,
  userId: string,
  deviceId: string,
  access: DeviceAccessLevel,
): Promise<DeviceAccessRow> {
  const row = await db.get<DeviceAccessRow>(
    `SELECT ${DEVICE_ACCESS_SELECT} FROM devices WHERE id = $1 AND org_id = $2`,
    [deviceId, orgId],
  )
  if (!row) throw new NotFoundError('device not found')
  if (row.owner_user_id !== userId) {
    const grant = await loadActiveDeviceGrant(db, orgId, userId, deviceId)
    if (!grant) throw new NotFoundError('device not found')
    if (access === 'full' && grant.level !== 'full') {
      throw new ForbiddenError('full access grant required for this action')
    }
  }
  assertDeviceConnected(row)
  await assertLocalDeviceAllowed(db, row, userId)
  return row
}

/**
 * Audit one device-use event (terminal open, file list/read, browser
 * session start, desktop access). The metadata always carries the device
 * id and its owner's user id, so the org audit log can answer "who used
 * which machine, and whose machine was it". Best-effort, like every
 * writeAudit call.
 */
export async function writeDeviceUseAudit(
  db: Db,
  input: {
    orgId: string
    actorUserId: string
    action: string
    deviceId: string
    ownerUserId: string | null
    request?: FastifyRequest
    metadata?: Record<string, unknown>
  },
): Promise<boolean> {
  return writeAudit(db, {
    orgId: input.orgId,
    actorUserId: input.actorUserId,
    action: input.action,
    targetType: 'device',
    targetId: input.deviceId,
    metadata: {
      deviceId: input.deviceId,
      ownerUserId: input.ownerUserId,
      ...(input.metadata ?? {}),
    },
    ip: input.request ? clientIp(input.request) : null,
  })
}

/* ------------------------------------------------------------------------- */
/* Coalesced device-read auditing (#72)                                      */
/* ------------------------------------------------------------------------- */

/** How long an identical device read stays one audit row. */
export const DEVICE_READ_AUDIT_WINDOW_MS = 5 * 60_000
/** Cap on remembered reads; past it the oldest windows are forgotten. */
const DEVICE_READ_AUDIT_MAX_KEYS = 5_000

interface CoalescedRead {
  /** When the row that stands for this window was written. */
  writtenAt: number
  /** Reads since that row that it stands for. */
  suppressed: number
}

const coalescedReads = new Map<string, CoalescedRead>()

/** Forget every coalescing window (tests; a hub restart does the same). */
export function clearDeviceReadAuditCoalescing(): void {
  coalescedReads.clear()
}

/**
 * Audit one device *read* -- directory browse, git status or diff,
 * desktop status -- without letting a polling pane spam the log
 * (#72). The first read of a given thing by a given user writes its
 * row immediately, because "who read this machine's diffs, and
 * which ones" is exactly the question the log exists to answer and a
 * delayed flush could lose it to a restart. Identical reads inside
 * {@link DEVICE_READ_AUDIT_WINDOW_MS} fold into that row; the next
 * row after the window carries `coalescedReads`, the number of reads
 * the previous row stood for, so the volume isn't hidden either.
 *
 * Identity is the caller's `coalesceKey` (the path, plus the file and
 * staged/untracked flags for a diff) inside org, actor, device, and
 * action -- browsing fifty different directories is fifty rows,
 * because those are fifty different reads, while a status pane
 * refreshing the same repo every few seconds is one row per window.
 * File *content* reads and every mutation keep using
 * {@link writeDeviceUseAudit} directly: those aren't polls, and each
 * one deserves its own row.
 *
 * The windows live in memory on purpose. A restart forgets them, so
 * the first read after one writes a fresh row -- the failure mode is
 * an extra row, never a missing one.
 */
export async function writeCoalescedDeviceReadAudit(
  db: Db,
  input: {
    orgId: string
    actorUserId: string
    action: string
    deviceId: string
    ownerUserId: string | null
    request?: FastifyRequest
    metadata?: Record<string, unknown>
    /** What was read, in one string; identical keys coalesce. */
    coalesceKey: string
  },
  options: { now?: number; windowMs?: number } = {},
): Promise<boolean> {
  const now = options.now ?? Date.now()
  const windowMs = options.windowMs ?? DEVICE_READ_AUDIT_WINDOW_MS
  // Length-prefixed so a path can't forge its way into another
  // actor's or device's window by containing the separator.
  const parts = [input.orgId, input.actorUserId, input.deviceId, input.action, input.request ? (clientIp(input.request) ?? '') : '', input.coalesceKey] // IP in key: same user from new address is exactly what log should show
  const key = parts.map((part) => `${part.length}:${part}`).join('|')
  const existing = coalescedReads.get(key)
  if (existing && now - existing.writtenAt < windowMs) {
    existing.suppressed += 1
    return false
  }
  const coalesced = existing?.suppressed ?? 0
  // Claim the window before the awaited write, so a burst of
  // concurrent polls can't all see "no window yet" and each write.
  coalescedReads.delete(key)
  coalescedReads.set(key, { writtenAt: now, suppressed: 0 })
  if (coalescedReads.size > DEVICE_READ_AUDIT_MAX_KEYS) {
    for (const [oldKey, read] of coalescedReads) {
      if (coalescedReads.size <= DEVICE_READ_AUDIT_MAX_KEYS) break
      if (oldKey !== key && now - read.writtenAt >= windowMs) coalescedReads.delete(oldKey)
    }
    // Still over: everything remembered is fresh, so forget the
    // oldest windows outright. Their next read writes a new row.
    for (const oldKey of coalescedReads.keys()) {
      if (coalescedReads.size <= DEVICE_READ_AUDIT_MAX_KEYS) break
      if (oldKey !== key) coalescedReads.delete(oldKey)
    }
  }
  const { coalesceKey: _coalesceKey, ...audit } = input
  const wrote = await writeDeviceUseAudit(db, {
    ...audit,
    metadata: {
      ...(input.metadata ?? {}),
      ...(coalesced > 0 ? { coalescedReads: coalesced } : {}),
    },
  })
  if (!wrote) { coalescedReads.delete(key); return false }
  return true
}
