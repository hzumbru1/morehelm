/**
 * Per-org device-registration roles: which org roles may add devices.
 *
 * Per-user isolation policy: device creation is allowed for any org
 * member by default when devices are per-user property, while whether
 * members may register their own devices remains an org policy an admin
 * controls rather than a hub-wide constant.
 *
 * The setting lives on the org row (`orgs.device_registration_roles_json`,
 * schema v26): a JSON array of roles, or NULL when the org has never
 * saved one. NULL — and any unreadable value — means the default that
 * preserves the pre-setting behaviour: **all roles may register**.
 *
 * The `owner` role is always allowed. It is enforced twice: a save that
 * omits `owner` is rejected (validation), and a load force-includes it,
 * so no stored value can ever lock an org's owners out of adding
 * devices.
 *
 * The gate covers ONLY creating a device (`POST /api/devices`) and
 * minting a pairing code (`POST /api/devices/pairing-codes`). It does
 * not touch claiming a code (a code minted while its minter was allowed
 * stays claimable), the server-side provisioning path, or any use of an
 * already-registered device — those are governed by device ownership
 * (see src/device-access.ts), not by this policy.
 */
import type { Role } from '@overseeker/shared'
import type { Db } from './db.js'
import { nowIso } from './db.js'

/** Every org role, in canonical (privilege-descending) order. */
export const ALL_ROLES: readonly Role[] = ['owner', 'admin', 'member']

/** An org's device-registration policy as returned by the API. */
export interface DeviceRegistrationSettings {
  orgId: string
  /** Roles allowed to add devices (create + pairing-code mint). */
  roles: Role[]
  /** Last write time (ISO-8601), or null when the org never saved one. */
  updatedAt: string | null
}

interface OrgDeviceRegistrationRow {
  device_registration_roles_json: string | null
  device_registration_updated_at: string | null
}

/** Keep only valid roles, in canonical order, with `owner` always present. */
function normalizeRoles(values: unknown[]): Role[] {
  const seen = new Set<string>(values.filter((v): v is string => typeof v === 'string'))
  const roles = ALL_ROLES.filter((role) => seen.has(role))
  if (!roles.includes('owner')) roles.unshift('owner')
  return roles
}

/**
 * Load an org's device-registration policy. A missing org, a NULL
 * column, or an unparsable value all yield the default (all roles) —
 * the policy must never fail closed on a corrupt read, or every org
 * would silently lose device registration.
 */
export async function loadDeviceRegistrationSettings(
  db: Db,
  orgId: string,
): Promise<DeviceRegistrationSettings> {
  const row = await db.get<OrgDeviceRegistrationRow>(
    'SELECT device_registration_roles_json, device_registration_updated_at FROM orgs WHERE id = $1',
    [orgId],
  )
  if (!row || row.device_registration_roles_json === null) {
    return { orgId, roles: [...ALL_ROLES], updatedAt: null }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(row.device_registration_roles_json)
  } catch {
    return { orgId, roles: [...ALL_ROLES], updatedAt: row.device_registration_updated_at }
  }
  if (!Array.isArray(parsed)) {
    return { orgId, roles: [...ALL_ROLES], updatedAt: row.device_registration_updated_at }
  }
  return {
    orgId,
    roles: normalizeRoles(parsed),
    updatedAt: row.device_registration_updated_at,
  }
}

/**
 * Save an org's device-registration policy (full replacement). Throws a
 * plain Error with a user-facing message on an invalid role list; the
 * route renders it as a 400. A list without `owner` is rejected — the
 * owner role always remains allowed, so an org cannot lock everyone
 * (including its owners) out of adding devices.
 */
export async function saveDeviceRegistrationSettings(
  db: Db,
  orgId: string,
  roles: unknown,
): Promise<DeviceRegistrationSettings> {
  if (!Array.isArray(roles) || roles.length === 0) {
    throw new Error('roles must be a non-empty list of workspace roles')
  }
  for (const value of roles) {
    if (typeof value !== 'string' || !ALL_ROLES.includes(value as Role)) {
      throw new Error(`roles may only contain: ${ALL_ROLES.join(', ')}`)
    }
  }
  if (!roles.includes('owner')) {
    throw new Error('the owner role must always stay allowed — owners can never be locked out of adding devices')
  }
  const normalized = normalizeRoles(roles)
  const updatedAt = nowIso()
  await db.run(
    'UPDATE orgs SET device_registration_roles_json = $1, device_registration_updated_at = $2 WHERE id = $3',
    [JSON.stringify(normalized), updatedAt, orgId],
  )
  return { orgId, roles: normalized, updatedAt }
}

/** May a user with `role` in `orgId` add a device right now? */
export async function canRoleRegisterDevices(db: Db, orgId: string, role: Role): Promise<boolean> {
  const settings = await loadDeviceRegistrationSettings(db, orgId)
  return settings.roles.includes(role)
}
