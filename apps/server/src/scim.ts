/**
 * SCIM 2.0 domain helpers (RFC 7643 / RFC 7644, schema v37).
 *
 * - Per-org SHA-256 hashed bearer tokens (`scim_tokens`)
 * - RFC 7643 User & Group serializers
 * - Okta & Microsoft Entra ID compatible filter and boolean parsers
 * - Last-owner protection & group-to-role reconciliation
 */
import { createHash, randomBytes } from 'node:crypto'
import type { Role, ScimGroupSummary, ScimTokenSummary } from '@overseeker/shared'
import type { Db } from './db.js'
import { newId, nowIso } from './db.js'

export const SCIM_CONTENT_TYPE = 'application/scim+json; charset=utf-8'
export const SCIM_USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User'
export const SCIM_GROUP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Group'
export const SCIM_LIST_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:ListResponse'
export const SCIM_PATCH_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:PatchOp'
export const SCIM_ERROR_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:Error'
export const SCIM_SPC_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'
export const SCIM_RESOURCE_TYPE_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:ResourceType'

export interface ScimTokenRow {
  id: string
  org_id: string
  name: string
  token_prefix: string
  token_hash: string
  created_by: string
  created_at: string
  last_used_at: string | null
  revoked_at: string | null
}

export interface ScimUserRow {
  user_id: string
  email: string
  name: string
  role: Role
  created_at: string
  external_id: string | null
  active: number | null
  link_updated_at: string | null
}

export interface ScimGroupRow {
  id: string
  org_id: string
  display_name: string
  external_id: string | null
  mapped_role: string | null
  created_at: string
  updated_at: string
}

export interface ScimGroupMemberRow {
  user_id: string
  email: string
  name: string
}

export function hashScimToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex')
}

export function rowToScimTokenSummary(row: ScimTokenRow): ScimTokenSummary {
  return {
    id: row.id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
  }
}

export async function createScimToken(
  db: Db,
  input: { orgId: string; name: string; createdBy: string },
): Promise<{ token: ScimTokenSummary; bearerToken: string }> {
  const rawToken = `ovk_scim_${randomBytes(32).toString('base64url')}`
  const tokenHash = hashScimToken(rawToken)
  const tokenPrefix = rawToken.slice(0, 16)
  const id = newId()
  const now = nowIso()

  await db.run(
    `INSERT INTO scim_tokens (id, org_id, name, token_prefix, token_hash, created_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [id, input.orgId, input.name, tokenPrefix, tokenHash, input.createdBy, now],
  )

  return {
    token: {
      id,
      name: input.name,
      tokenPrefix,
      createdAt: now,
      lastUsedAt: null,
      revokedAt: null,
    },
    bearerToken: rawToken,
  }
}

export async function authenticateScimBearer(
  db: Db,
  authHeader: string | undefined,
): Promise<{ orgId: string; tokenId: string } | null> {
  if (!authHeader) return null
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim())
  if (!match) return null
  const rawToken = match[1]
  if (!rawToken || rawToken.length < 16) return null
  const hash = hashScimToken(rawToken)
  // The creator must still be a manager of the org (#55). Removal revokes
  // the tokens it can see; this join also refuses a token minted
  // concurrently with the removal and one whose creator departed before
  // revocation on removal existed. Demotion stops the token too, the same
  // rule invites follow: a token is delegated manager authority whose
  // plaintext its creator saw once, so a demoted admin who kept a copy
  // could otherwise deprovision people, rewrite SCIM-managed emails, and
  // re-add themselves to an admin-mapped group to undo the demotion. The
  // cost is explicit and worth it — demoting the admin who set up the IdP
  // pauses provisioning until a remaining owner or admin mints a
  // replacement token and updates the IdP. There is deliberately no
  // "integration credential" escape hatch: a token nobody current stands
  // behind is exactly the thing this refuses.
  const row = await db.get<Pick<ScimTokenRow, 'id' | 'org_id'>>(
    `SELECT t.id, t.org_id
       FROM scim_tokens t
       JOIN memberships m ON m.org_id = t.org_id AND m.user_id = t.created_by
      WHERE t.token_hash = $1 AND t.revoked_at IS NULL
        AND m.role IN ('owner', 'admin')`,
    [hash],
  )
  if (!row) return null
  // Best-effort last_used_at stamp
  void db
    .run('UPDATE scim_tokens SET last_used_at = $1 WHERE id = $2', [nowIso(), row.id])
    .catch(() => {})
  return { orgId: row.org_id, tokenId: row.id }
}

export function parseScimBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase()
    if (lower === 'true') return true
    if (lower === 'false') return false
  }
  return undefined
}

export function parseScimEqFilter(rawFilter: string | undefined): {
  attribute: string
  value: string
} | null {
  if (!rawFilter || !rawFilter.trim()) return null
  const trimmed = rawFilter.trim()
  // Support `attr eq "value"` or `emails[type eq "work"].value eq "value"`
  const match =
    /^([A-Za-z][A-Za-z0-9]*(?:\[[^\]]*\])?(?:\.[A-Za-z][A-Za-z0-9]*)?)\s+eq\s+"([^"]*)"$/i.exec(
      trimmed,
    )
  if (!match) return null
  return {
    attribute: match[1].trim().toLowerCase(),
    value: match[2],
  }
}

export function splitDisplayName(displayName: string): { givenName: string; familyName: string } {
  const parts = displayName.trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return { givenName: '', familyName: '' }
  if (parts.length === 1) return { givenName: parts[0], familyName: '' }
  return { givenName: parts[0], familyName: parts.slice(1).join(' ') }
}

export function formatScimUser(row: ScimUserRow, baseUrl: string): Record<string, unknown> {
  const { givenName, familyName } = splitDisplayName(row.name)
  const active = row.active === null ? true : row.active !== 0
  return {
    schemas: [SCIM_USER_SCHEMA],
    id: row.user_id,
    ...(row.external_id ? { externalId: row.external_id } : {}),
    userName: row.email,
    displayName: row.name,
    name: {
      formatted: row.name,
      givenName,
      familyName,
    },
    emails: [
      {
        value: row.email,
        type: 'work',
        primary: true,
      },
    ],
    roles: [
      {
        value: row.role,
        display: row.role,
        primary: true,
      },
    ],
    active,
    meta: {
      resourceType: 'User',
      created: row.created_at,
      lastModified: row.link_updated_at ?? row.created_at,
      location: `${baseUrl}/Users/${encodeURIComponent(row.user_id)}`,
    },
  }
}

export function formatScimGroup(
  row: ScimGroupRow,
  members: ScimGroupMemberRow[],
  baseUrl: string,
): Record<string, unknown> {
  return {
    schemas: [SCIM_GROUP_SCHEMA],
    id: row.id,
    ...(row.external_id ? { externalId: row.external_id } : {}),
    displayName: row.display_name,
    members: members.map((m) => ({
      value: m.user_id,
      display: m.name || m.email,
      $ref: `${baseUrl}/Users/${encodeURIComponent(m.user_id)}`,
    })),
    meta: {
      resourceType: 'Group',
      created: row.created_at,
      lastModified: row.updated_at,
      location: `${baseUrl}/Groups/${encodeURIComponent(row.id)}`,
    },
  }
}

export async function isSoleOrgOwner(db: Db, orgId: string, userId: string): Promise<boolean> {
  const membership = await db.get<{ role: Role }>(
    'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
    [orgId, userId],
  )
  if (!membership || membership.role !== 'owner') return false
  const countRow = await db.get<{ count: number | string }>(
    `SELECT COUNT(*) AS count FROM memberships WHERE org_id = $1 AND role = 'owner'`,
    [orgId],
  )
  return Number(countRow?.count ?? 0) <= 1
}

/**
 * Reconcile org roles (`admin` vs `member`) for users affected by SCIM
 * group membership or role-mapping changes, honouring only
 * session-admin-configured `scim_groups.mapped_role` (#3, never OIDC
 * group display-name collisions).
 *
 * Provenance decides what reconciliation may take away (#38). An
 * admin-mapped group grants a seat marked `role_source = 'scim'`, and
 * only a seat marked that way is demoted when the group membership
 * goes. A manually appointed admin therefore survives every group
 * touch — being added to an unmapped "All Staff" group, being removed
 * from the admin-mapped group somebody also put them in, the last
 * admin group being unmapped or deleted. Before this, one mapped
 * group anywhere in the org made mapped membership the whole truth
 * about everybody, so the IdP touching an unmapped group silently
 * demoted people an owner had appointed by hand.
 *
 * Owners and instance admins stay out of reach in both directions. A
 * group sync must not quietly demote an instance admin because the
 * IdP dropped them from a group, and it doesn't get to promote one
 * either; only an instance admin changes that seat, which is the line
 * the member routes already hold.
 *
 * Two set-based statements rather than a loop of per-user reads. The
 * routes cap how many users one request may affect (#67), but the
 * reconciliation itself shouldn't be the reason a large group is
 * slow, and a single statement per direction also can't leave half a
 * group reconciled when something fails midway.
 */
export async function reconcileScimRolesForUsers(
  db: Db,
  orgId: string,
  userIds: readonly string[],
): Promise<void> {
  const uniqueIds = Array.from(new Set(userIds.filter(Boolean)))
  if (uniqueIds.length === 0) return

  // Grant: a plain member in an admin-mapped group becomes an admin,
  // and the seat remembers who granted it. An existing admin isn't
  // touched at all, which is what keeps a manual appointment manual
  // when its holder also lands in the mapped group.
  await db.run(
    `UPDATE memberships m
        SET role = 'admin', role_source = 'scim'
      WHERE m.org_id = $1
        AND m.user_id = ANY($2)
        AND m.role = 'member'
        AND NOT EXISTS (SELECT 1 FROM instance_admins ia WHERE ia.user_id = m.user_id)
        AND EXISTS (
              SELECT 1 FROM scim_group_members gm
              JOIN scim_groups g ON g.id = gm.group_id
               WHERE gm.org_id = m.org_id AND gm.user_id = m.user_id
                 AND g.mapped_role = 'admin'
            )`,
    [orgId, uniqueIds],
  )
  // Take back only what a group granted. No "does this org use group
  // mapping?" gate and no force flag for unmapping the last admin
  // group: a SCIM-granted seat with no admin-mapped membership left is
  // simply over, however it got that way.
  await db.run(
    `UPDATE memberships m
        SET role = 'member', role_source = 'manual'
      WHERE m.org_id = $1
        AND m.user_id = ANY($2)
        AND m.role = 'admin'
        AND m.role_source = 'scim'
        AND NOT EXISTS (SELECT 1 FROM instance_admins ia WHERE ia.user_id = m.user_id)
        AND NOT EXISTS (
              SELECT 1 FROM scim_group_members gm
              JOIN scim_groups g ON g.id = gm.group_id
               WHERE gm.org_id = m.org_id AND gm.user_id = m.user_id
                 AND g.mapped_role = 'admin'
            )`,
    [orgId, uniqueIds],
  )
}

/**
 * Drop a user's admin-mapped group memberships, returning how many
 * went. An explicit demotion calls this — SCIM `User.roles` saying
 * `member`, or an admin demoting somebody in Settings — because a
 * demotion that leaves the mapped membership in place isn't a
 * demotion at all: the next group touch, however unrelated, promotes
 * them straight back (#38).
 *
 * This edits the hub's copy of the group, and the IdP still believes
 * they're in it. That's deliberate and it's the coherent side to err
 * on. If the IdP syncs the group again it re-adds them and the seat
 * returns, which is the IdP's own latest word on the subject; what
 * can't happen any more is a promotion nobody asked for, triggered by
 * a touch on some other group entirely.
 */
export async function clearAdminMappedGroupMemberships(
  db: Db,
  orgId: string,
  userId: string,
): Promise<number> {
  return db.run(
    `DELETE FROM scim_group_members gm
      USING scim_groups g
      WHERE g.id = gm.group_id
        AND gm.org_id = $1 AND gm.user_id = $2 AND g.mapped_role = 'admin'`,
    [orgId, userId],
  )
}

export async function listOrgScimGroups(db: Db, orgId: string): Promise<ScimGroupSummary[]> {
  const rows = await db.all<
    ScimGroupRow & { member_count: number | string }
  >(
    `SELECT g.id, g.org_id, g.display_name, g.external_id, g.mapped_role, g.created_at, g.updated_at,
            COUNT(gm.user_id) AS member_count
       FROM scim_groups g
       LEFT JOIN scim_group_members gm ON gm.group_id = g.id
      WHERE g.org_id = $1
      GROUP BY g.id
      ORDER BY LOWER(g.display_name) ASC`,
    [orgId],
  )
  return rows.map((row) => ({
    id: row.id,
    displayName: row.display_name,
    externalId: row.external_id,
    mappedRole: row.mapped_role === 'admin' || row.mapped_role === 'member' ? row.mapped_role : null,
    memberCount: Number(row.member_count ?? 0),
    updatedAt: row.updated_at,
  }))
}
