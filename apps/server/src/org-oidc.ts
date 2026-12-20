/**
 * Per-org OIDC/SSO defaults and group→role mapping (see docs/admin-settings.md).
 *
 * The deployment still has exactly one IdP configuration (the `OIDC_*` env /
 * Settings → Instance block in settings.ts — there is no multi-IdP support).
 * What an org can record, in `org_oidc_settings`, is how *its* members are
 * provisioned through that one IdP:
 *
 * - `issuer`: the org's preferred IdP issuer. This is a guard, not a second
 *   configuration: when an SSO login's verified issuer does not match the
 *   recorded issuer, the user is *not* joined to that org (they fall back to
 *   a personal org). It stops a login from a different IdP joining an org
 *   that only trusts its own.
 * - `defaultRole`: the role SSO-provisioned members get in this org when no
 *   group mapping matches (falls back to the deployment `OIDC_ROLE`).
 * - `groupRoleMapping`: `[{ group, role }]` pairs. The IdP's `groups` claim
 *   (an array of strings, or a space-separated string — see
 *   {@link groupsFromClaims}) is matched against it at provisioning time, and
 *   the highest-privilege matching role wins (owner > admin > member).
 *
 * The mapping applies **at provisioning only**: when a new SSO account joins
 * (or creates) an org. An existing member's role is never changed by a later
 * login — roles are managed in Settings → Members. Changing the mapping does
 * not retroactively re-role anyone, which keeps an IdP group change from
 * silently demoting an org owner on their next login.
 */
import type { Role } from '@overseeker/shared'
import type { Db } from './db.js'
import { nowIso } from './db.js'

/** Longest accepted IdP group name in a mapping entry. */
export const MAX_OIDC_GROUP_LENGTH = 256

/** Most mapping entries one org may store (a typo cannot bloat the row). */
export const MAX_GROUP_ROLE_MAPPINGS = 50

/** Longest accepted per-org issuer URL. */
export const MAX_ORG_OIDC_ISSUER_LENGTH = 512

/** One group→role mapping entry. */
export interface GroupRoleMapping {
  group: string
  role: Role
}

/** An org's OIDC defaults as stored and returned by the API. */
export interface OrgOidcSettings {
  orgId: string
  /** Preferred IdP issuer (null = any issuer the deployment trusts). */
  issuer: string | null
  /** Default role for SSO-provisioned members (null = deployment `OIDC_ROLE`). */
  defaultRole: Role | null
  /** Group→role pairs, in the order the admin saved them. */
  groupRoleMapping: GroupRoleMapping[]
  /** Last write time (ISO-8601), or null when nothing was ever saved. */
  updatedAt: string | null
}

/** Partial per-org OIDC update (`PUT /api/org/oidc`). */
export interface OrgOidcSettingsPatch {
  issuer?: string | null
  defaultRole?: Role | null
  groupRoleMapping?: GroupRoleMapping[] | null
}

/** Raw `org_oidc_settings` row. */
interface OrgOidcSettingsRow {
  org_id: string
  issuer: string | null
  default_role: string | null
  group_role_mapping_json: string | null
  updated_at: string
}

/** Role precedence for group mapping: the highest match wins. */
const ROLE_RANK: Record<Role, number> = { owner: 0, admin: 1, member: 2 }

/** True for a valid org role. */
export function isRole(value: unknown): value is Role {
  return value === 'owner' || value === 'admin' || value === 'member'
}

/**
 * Read an org's OIDC defaults. Absent rows read as "everything falls back to
 * the deployment settings", so an org that never saved anything behaves
 * exactly as before this slice.
 */
export async function loadOrgOidcSettings(db: Db, orgId: string): Promise<OrgOidcSettings> {
  const row = await db.get<OrgOidcSettingsRow>(
    `SELECT org_id, issuer, default_role, group_role_mapping_json, updated_at
       FROM org_oidc_settings
      WHERE org_id = $1`,
    [orgId],
  )
  if (!row) {
    return { orgId, issuer: null, defaultRole: null, groupRoleMapping: [], updatedAt: null }
  }
  return {
    orgId: row.org_id,
    issuer: typeof row.issuer === 'string' && row.issuer.length > 0 ? row.issuer : null,
    defaultRole: isRole(row.default_role) ? row.default_role : null,
    groupRoleMapping: parseGroupRoleMapping(row.group_role_mapping_json),
    updatedAt: row.updated_at,
  }
}

/**
 * Validate and save an org's OIDC defaults, returning the stored view.
 *
 * `null` clears a field (deployment fallback applies again); an omitted field
 * keeps its stored value. An empty mapping list clears the mapping. A mapping
 * with the same group twice keeps the first entry.
 */
export async function saveOrgOidcSettings(
  db: Db,
  orgId: string,
  patch: OrgOidcSettingsPatch,
): Promise<OrgOidcSettings> {
  const issuer = patch.issuer === undefined ? undefined : parseIssuer(patch.issuer)
  const defaultRole =
    patch.defaultRole === undefined ? undefined : parseDefaultRole(patch.defaultRole)
  const groupRoleMapping =
    patch.groupRoleMapping === undefined
      ? undefined
      : parseGroupRoleMappingInput(patch.groupRoleMapping)

  const current = await loadOrgOidcSettings(db, orgId)
  const next: OrgOidcSettings = {
    orgId,
    issuer: issuer === undefined ? current.issuer : issuer,
    defaultRole: defaultRole === undefined ? current.defaultRole : defaultRole,
    groupRoleMapping: groupRoleMapping === undefined ? current.groupRoleMapping : groupRoleMapping,
    updatedAt: nowIso(),
  }

  // An all-cleared row is deleted so the view falls back to the deployment
  // settings instead of keeping an empty row around.
  if (next.issuer === null && next.defaultRole === null && next.groupRoleMapping.length === 0) {
    await db.run('DELETE FROM org_oidc_settings WHERE org_id = $1', [orgId])
    return { ...next, updatedAt: null }
  }

  await db.run(
    `INSERT INTO org_oidc_settings (org_id, issuer, default_role, group_role_mapping_json, updated_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id) DO UPDATE SET
       issuer = EXCLUDED.issuer,
       default_role = EXCLUDED.default_role,
       group_role_mapping_json = EXCLUDED.group_role_mapping_json,
       updated_at = EXCLUDED.updated_at`,
    [
      orgId,
      next.issuer,
      next.defaultRole,
      next.groupRoleMapping.length > 0 ? JSON.stringify(next.groupRoleMapping) : null,
      next.updatedAt,
    ],
  )
  return next
}

/**
 * The role an SSO login's groups map to in this org, or null when no group
 * matches. The highest-privilege matching role wins.
 */
export function resolveGroupRole(
  settings: OrgOidcSettings,
  groups: readonly string[],
): Role | null {
  let best: Role | null = null
  for (const mapping of settings.groupRoleMapping) {
    if (!groups.includes(mapping.group)) continue
    if (best === null || ROLE_RANK[mapping.role] < ROLE_RANK[best]) best = mapping.role
  }
  return best
}

/**
 * The role to grant an SSO-provisioned member of this org: the group mapping
 * first, then the org default, then null (the caller falls back to the
 * deployment `OIDC_ROLE`).
 */
export function resolveSsoRoleForGroups(
  settings: OrgOidcSettings,
  groups: readonly string[],
): Role | null {
  return resolveGroupRole(settings, groups) ?? settings.defaultRole
}

/**
 * True when a login from `issuer` may join this org. An org with no recorded
 * issuer trusts any issuer the deployment trusts; otherwise the verified
 * issuer must match exactly.
 */
export function issuerMatchesOrg(settings: OrgOidcSettings, issuer: string): boolean {
  return settings.issuer === null || settings.issuer === issuer
}

/**
 * Group names out of ID token claims.
 *
 * Assumption (documented in docs/admin-settings.md): the IdP releases a
 * `groups` claim holding an array of group-name strings. A space-separated
 * string is also accepted, because some providers serialise it that way. Any
 * other shape (numbers, objects, a differently-named claim such as
 * `roles`/`memberOf`) yields no groups rather than a guess.
 */
export function groupsFromClaims(claims: Record<string, unknown>): string[] {
  const raw = claims.groups
  if (Array.isArray(raw)) {
    return raw.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
  }
  if (typeof raw === 'string') {
    return raw.split(/\s+/).filter((entry) => entry.length > 0)
  }
  return []
}

/** The field names a patch would change, for the `org.oidc_update` audit event. */
export function changedOrgOidcFields(patch: OrgOidcSettingsPatch): string[] {
  const changed: string[] = []
  if (patch.issuer !== undefined) changed.push('issuer')
  if (patch.defaultRole !== undefined) changed.push('defaultRole')
  if (patch.groupRoleMapping !== undefined) changed.push('groupRoleMapping')
  return changed
}

/* ------------------------------------------------------------------------- */
/* Validation                                                                */
/* ------------------------------------------------------------------------- */

function parseIssuer(value: string | null): string | null {
  if (value === null) return null
  if (typeof value !== 'string') throw new Error('issuer must be a string or null')
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (trimmed.length > MAX_ORG_OIDC_ISSUER_LENGTH) {
    throw new Error(`issuer must be ${MAX_ORG_OIDC_ISSUER_LENGTH} characters or fewer`)
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('issuer must be an absolute http(s) URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('issuer must be an absolute http(s) URL')
  }
  return trimmed
}

function parseDefaultRole(value: Role | null): Role | null {
  if (value === null) return null
  if (isRole(value)) return value
  throw new Error('defaultRole must be one of: owner, admin, member')
}

function parseGroupRoleMappingInput(value: GroupRoleMapping[] | null): GroupRoleMapping[] {
  if (value === null) return []
  if (!Array.isArray(value)) throw new Error('groupRoleMapping must be an array')
  if (value.length > MAX_GROUP_ROLE_MAPPINGS) {
    throw new Error(`groupRoleMapping must have at most ${MAX_GROUP_ROLE_MAPPINGS} entries`)
  }
  const seen = new Set<string>()
  const mapping: GroupRoleMapping[] = []
  for (const entry of value) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('groupRoleMapping entries must be { group, role } objects')
    }
    const group = typeof entry.group === 'string' ? entry.group.trim() : ''
    if (group.length === 0) throw new Error('groupRoleMapping entries need a non-empty group')
    if (group.length > MAX_OIDC_GROUP_LENGTH) {
      throw new Error(`group names must be ${MAX_OIDC_GROUP_LENGTH} characters or fewer`)
    }
    if (!isRole(entry.role)) {
      throw new Error('groupRoleMapping entries need a role of owner, admin or member')
    }
    // First entry wins for a repeated group; a duplicate is not an error.
    if (seen.has(group)) continue
    seen.add(group)
    mapping.push({ group, role: entry.role })
  }
  return mapping
}

/** Parse the stored mapping JSON defensively (hand-edited rows are ignored). */
function parseGroupRoleMapping(raw: string | null): GroupRoleMapping[] {
  if (typeof raw !== 'string' || raw.length === 0) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parseGroupRoleMappingInput(parsed as GroupRoleMapping[])
  } catch {
    return []
  }
}
