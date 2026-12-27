/**
 * Who may reach a project (docs/projects.md). Every route and background
 * path that takes a project id, or reads project data, decides through
 * this file.
 *
 * - `use`: see the project and chat with its instructions and files.
 * - `edit`: also change its name, instructions, files, prompts and knowledge.
 * - `manage`: also share and delete it. Only the owner; workspace owners and
 *   admins for a project that has no owner.
 *
 * Someone with no access gets the same 404 as for a project that does not
 * exist. Workspace admins get nothing extra for a project that has an owner.
 */
import type { ProjectAccess } from '@morehelm/shared'
import type { Db } from './db.js'
import { ForbiddenError, NotFoundError } from './tenancy.js'

const RANK: Record<ProjectAccess, number> = { use: 1, edit: 2, manage: 3 }

/**
 * Every project the person can reach, in every workspace they belong to,
 * with their level. Pass `projectId` to ask about one project.
 */
export async function loadProjectAccess(
  db: Db,
  userId: string,
  projectId: string | null = null,
): Promise<Map<string, ProjectAccess>> {
  const rows = await db.all<{
    id: string
    owner_user_id: string | null
    role: string
    level: 'use' | 'edit' | null
  }>(
    `SELECT p.id, p.owner_user_id, m.role, s.level
       FROM projects p
       JOIN memberships m ON m.org_id = p.org_id AND m.user_id = $1
       LEFT JOIN project_shares s
         ON s.project_id = p.id
        AND ((s.user_id IS NULL AND s.group_id IS NULL)
             OR s.user_id = $1
             OR s.group_id IN (SELECT gm.group_id FROM scim_group_members gm
                                WHERE gm.org_id = p.org_id AND gm.user_id = $1))
      WHERE $2::text IS NULL OR p.id = $2`,
    [userId, projectId],
  )
  const access = new Map<string, ProjectAccess>()
  for (const row of rows) {
    const manages =
      row.owner_user_id === null
        ? row.role === 'owner' || row.role === 'admin'
        : row.owner_user_id === userId
    const level = manages ? 'manage' : row.level
    const best = access.get(row.id)
    if (level && (!best || RANK[level] > RANK[best])) access.set(row.id, level)
  }
  return access
}

export async function findProjectAccess(
  db: Db,
  userId: string,
  projectId: string,
): Promise<ProjectAccess | null> {
  return (await loadProjectAccess(db, userId, projectId)).get(projectId) ?? null
}

export function assertProjectAccess(access: ProjectAccess | null, need: ProjectAccess): asserts access {
  if (!access) throw new NotFoundError('project not found')
  if (RANK[access] >= RANK[need]) return
  throw new ForbiddenError(
    need === 'manage'
      ? "only the project's owner can do this"
      : 'you can use this project, but you cannot change it',
  )
}
