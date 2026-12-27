/**
 * Add skills and plugins from a GitHub link, or a skill written in a chat:
 *
 *   POST /api/org/import/preview  (owner/admin) read and compare; saves nothing
 *   POST /api/org/import          (owner/admin) save what the preview showed
 *
 * MCP servers a plugin wants are only listed here. The web app adds them
 * through `PUT /api/mcp/servers/:name`, switched off, like any other server.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  parseSkillMarkdown,
  type OrgImportContentPreview,
  type OrgImportPreview,
  type OrgImportResult,
  type OrgImportState,
} from '@morehelm/shared'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import type { Db } from '../db.js'
import { nowIso, withTransaction } from '../db.js'
import { readGithubLink, type GithubContent } from '../github-import.js'
import { MAX_SKILL_CONTENT_LENGTH, sha256Text, upsertOrgSkill } from '../org-skills.js'
import { BadRequestError, ConflictError, requireSession, sendError } from '../tenancy.js'
import { requireAdminRole } from './org-skills.js'

type ImportContent = Omit<GithubContent, 'source' | 'skills'> & {
  source: GithubContent['source'] | null
  skills: Array<Omit<GithubContent['skills'][number], 'sourceLink'> & { sourceLink: string | null }>
}

/** Zero-width, text-direction and tag characters: invisible to a reviewer, read by an agent. */
const HIDDEN_TEXT_RE = /[\u00AD\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069]|(?!^)\uFEFF|[\u{E0000}-\u{E007F}]/u

function readBody(request: FastifyRequest): Record<string, unknown> {
  const body = request.body
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestError('request body must be a JSON object')
  }
  return body as Record<string, unknown>
}

/** A skill pasted or taken from a chat reply. */
function readSkillText(skill: string): ImportContent {
  if (!skill.trim() || skill.length > MAX_SKILL_CONTENT_LENGTH || skill.includes('\0')) {
    throw new BadRequestError(`A skill needs text, up to ${MAX_SKILL_CONTENT_LENGTH} characters.`)
  }
  return {
    source: null,
    skills: [{ ...parseSkillMarkdown('SKILL.md', skill), sourceLink: null }],
    plugin: null,
    mcpServers: [],
    notTaken: [],
  }
}

/** Compare what was read with what the workspace has. */
async function compare(db: Db, orgId: string, content: ImportContent): Promise<OrgImportContentPreview> {
  const skillHashes = new Map(
    (
      await db.all<{ slug: string; content_sha256: string }>(
        'SELECT slug, content_sha256 FROM org_skills WHERE org_id = $1',
        [orgId],
      )
    ).map((row) => [row.slug, row.content_sha256]),
  )
  const serverNames = new Set(
    (
      await db.all<{ name: string }>('SELECT name FROM mcp_servers WHERE org_id = $1', [orgId])
    ).map((row) => row.name),
  )
  const skills = content.skills.map(({ sourceLink: _link, ...skill }) => {
    const hash = skillHashes.get(skill.slug)
    const state: OrgImportState =
      hash === undefined ? 'new' : hash === sha256Text(skill.content) ? 'same' : 'changed'
    return { ...skill, state, hiddenText: HIDDEN_TEXT_RE.test(skill.content) }
  })
  const mcpServers = content.mcpServers.map((server) => ({
    ...server,
    exists: serverNames.has(server.slug),
  }))

  let plugin: OrgImportContentPreview['plugin'] = null
  if (content.plugin) {
    const row = await db.get<{
      name: string
      description: string
      version: string
      mcp_servers_json: string
      skill_slugs_json: string
    }>(
      `SELECT name, description, version, mcp_servers_json, skill_slugs_json
         FROM org_plugins WHERE org_id = $1 AND slug = $2`,
      [orgId, content.plugin.slug],
    )
    const same =
      row?.name === content.plugin.name &&
      row.description === content.plugin.description &&
      row.version === content.plugin.version &&
      row.mcp_servers_json === JSON.stringify(mcpServers.map((server) => server.slug)) &&
      row.skill_slugs_json === JSON.stringify(skills.map((skill) => skill.slug))
    plugin = { ...content.plugin, state: !row ? 'new' : same ? 'same' : 'changed' }
  }

  return {
    kind: 'content',
    source: content.source,
    skills,
    plugin,
    mcpServers,
    notTaken: content.notTaken,
    replaces: [
      ...skills.filter((skill) => skill.state === 'changed').map((skill) => `skill:${skill.slug}`),
      ...(plugin?.state === 'changed' ? [`plugin:${plugin.slug}`] : []),
    ],
    upToDate:
      skills.length + mcpServers.length > 0 &&
      skills.every((skill) => skill.state === 'same') &&
      (plugin?.state ?? 'same') === 'same' &&
      mcpServers.every((server) => server.exists),
  }
}

export function registerOrgImportRoutes(
  app: FastifyInstance,
  db: Db,
  deps: { fetchFn?: typeof fetch } = {},
): void {
  app.post('/api/org/import/preview', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireAdminRole(session.role)
      const body = readBody(request)
      let content: ImportContent
      if (typeof body.skill === 'string') {
        content = readSkillText(body.skill)
      } else if (typeof body.url === 'string') {
        const read = await readGithubLink(body.url, { fetchFn: deps.fetchFn })
        if (read.kind !== 'content') return reply.send(read satisfies OrgImportPreview)
        content = read
      } else {
        throw new BadRequestError('url or skill is required')
      }
      return reply.send(await compare(db, session.org.id, content))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/org/import', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireAdminRole(session.role)
      const body = readBody(request)
      const confirmed = new Set(Array.isArray(body.replace) ? body.replace : [])
      let content: ImportContent
      if (typeof body.skill === 'string') {
        content = readSkillText(body.skill)
      } else if (typeof body.url === 'string') {
        const read = await readGithubLink(body.url, { atPinnedCommit: true, fetchFn: deps.fetchFn })
        if (read.kind !== 'content') throw new BadRequestError('Choose one plugin first.')
        content = read
      } else {
        throw new BadRequestError('url or skill is required')
      }
      if (content.skills.length + content.mcpServers.length === 0) {
        throw new BadRequestError('There is nothing here that can be added.')
      }

      const orgId = session.org.id
      const now = nowIso()
      const { plugin } = content
      await withTransaction(db, async (tx) => {
        // Two admins adding the same name at once: the second one sees the first.
        await tx.get('SELECT id FROM orgs WHERE id = $1 FOR UPDATE', [orgId])
        const current = await compare(tx, orgId, content)
        const unconfirmed = current.replaces.filter((name) => !confirmed.has(name))
        if (unconfirmed.length > 0) {
          throw new ConflictError(
            `This workspace already has ${unconfirmed.map((name) => name.replace(':', ' ')).join(', ')}. Check again to see what would be replaced.`,
          )
        }
        for (const [i, skill] of content.skills.entries()) {
          const item = { ...skill, sourceRepo: skill.sourceLink }
          if (current.skills[i]!.state !== 'same') {
            await upsertOrgSkill(tx, orgId, session.user.id, item, now)
          } else if (skill.sourceLink) {
            await tx.run('UPDATE org_skills SET source_repo = $3 WHERE org_id = $1 AND slug = $2', [
              orgId,
              skill.slug,
              skill.sourceLink,
            ])
          }
        }
        if (plugin && current.plugin?.state !== 'same') {
          await tx.run(
            `INSERT INTO org_plugins
               (org_id, slug, name, description, version, mcp_servers_json, skill_slugs_json, rules_markdown, enabled, created_by, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, '', 1, $8, $9, $9)
             ON CONFLICT (org_id, slug) DO UPDATE
               SET name = EXCLUDED.name,
                   description = EXCLUDED.description,
                   version = EXCLUDED.version,
                   mcp_servers_json = EXCLUDED.mcp_servers_json,
                   skill_slugs_json = EXCLUDED.skill_slugs_json,
                   updated_at = EXCLUDED.updated_at`,
            [
              orgId,
              plugin.slug,
              plugin.name,
              plugin.description,
              plugin.version,
              JSON.stringify(content.mcpServers.map((server) => server.slug)),
              JSON.stringify(content.skills.map((skill) => skill.slug)),
              session.user.id,
              now,
            ],
          )
        }
      })

      const from = content.source ? { sourceRepo: content.source.link } : {}
      await writeAudit(db, {
        orgId,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.orgSkillImport,
        targetType: 'org',
        targetId: orgId,
        metadata: { count: content.skills.length, ...from },
        ip: clientIp(request),
      })
      if (plugin) {
        await writeAudit(db, {
          orgId,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.orgPluginSet,
          targetType: 'org_plugin',
          targetId: plugin.slug,
          metadata: {
            slug: plugin.slug,
            version: plugin.version,
            mcpCount: content.mcpServers.length,
            skillCount: content.skills.length,
            ...from,
          },
          ip: clientIp(request),
        })
      }
      const result: OrgImportResult = {
        skills: content.skills.map((skill) => skill.slug),
        plugin: plugin?.slug ?? null,
      }
      return reply.send(result)
    } catch (err) {
      return sendError(reply, err)
    }
  })
}
