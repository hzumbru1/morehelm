/**
 * Org Skills (`SKILL.md`) & Plugin Bundles routes (schema v34):
 *
 *   GET    /api/org/skills
 *   PUT    /api/org/skills/:slug            (owner/admin)
 *   DELETE /api/org/skills/:slug            (owner/admin)
 *   POST   /api/org/skills/import-bundle    (owner/admin, bulk/Git CI import)
 *   POST   /api/devices/:deviceId/skills/sync  (any member for their own device)
 *   GET    /api/org/plugins
 *   PUT    /api/org/plugins/:slug           (owner/admin)
 *   DELETE /api/org/plugins/:slug           (owner/admin)
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Role, SkillSyncResult } from '@overseeker/shared'
import type { Db } from '../db.js'
import { nowIso, withTransaction } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import {
  BadRequestError,
  ForbiddenError,
  HttpError,
  NotFoundError,
  requireSession,
  sendError,
} from '../tenancy.js'
import {
  assertDeviceConnected,
  assertLocalDeviceAllowed,
  loadOwnedDeviceRow,
} from '../device-access.js'
import {
  OpenTerminalRequestError,
  deleteOpenTerminalFile,
  parseOpenTerminalConfig,
  readOpenTerminalFile,
  writeOpenTerminalFile,
} from '../device/open-terminal.js'
import { resolveOpencodeConfigPath } from '../device/credentials.js'
import { withDeviceConfigLock } from '../device/delivery-lock.js'
import {
  MAX_PLUGIN_RULES_LENGTH,
  MAX_SKILL_CONTENT_LENGTH,
  MAX_SKILL_DESCRIPTION_LENGTH,
  MAX_SKILL_NAME_LENGTH,
  getUserOrgSkillSettings,
  orgSkillsForDeviceSync,
  isValidSlug,
  parseNameList,
  parsePluginMcpList,
  rowToOrgPlugin,
  rowToOrgSkill,
  saveUserOrgSkillSettings,
  sha256Text,
  type DeviceOrgSkillRow,
  type OrgPluginRow,
  type OrgSkillRow,
} from '../org-skills.js'
import { LOCAL_DEVICE_SYNC_REFUSED } from './mcp.js'

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function requireAdminRole(role: Role): void {
  if (role !== 'owner' && role !== 'admin') {
    throw new ForbiddenError('only workspace owners and admins can manage org skills and plugins')
  }
}

function slugParam(request: FastifyRequest): string {
  const raw = asRecord(request.params).slug
  const slug = typeof raw === 'string' ? raw.trim() : ''
  if (!isValidSlug(slug)) {
    throw new BadRequestError('slug must be lowercase letters, digits, and dashes')
  }
  return slug
}

function deviceIdParam(request: FastifyRequest): string {
  const raw = asRecord(request.params).deviceId
  if (typeof raw !== 'string' || !raw.trim()) throw new BadRequestError('deviceId is required')
  return raw.trim()
}

function forceRequested(request: FastifyRequest): boolean {
  const q = asRecord(request.query)
  const b = asRecord(request.body)
  return q.force === 'true' || q.force === '1' || b.force === true
}

function skillPathFromConfigPath(configPath: string, slug: string): string {
  // configPath is e.g. `/home/dev/.config/opencode/opencode.json`
  const idx = configPath.lastIndexOf('/')
  const dir = idx >= 0 ? configPath.slice(0, idx) : '.config/opencode'
  return `${dir}/skills/${slug}/SKILL.md`
}

export function registerOrgSkillRoutes(app: FastifyInstance, db: Db): void {
  /* --------------------------------------- member opt-out settings (#11) -- */

  app.get(
    '/api/account/org-skills-settings',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const settings = await getUserOrgSkillSettings(db, session.org.id, session.user.id)
        return reply.send(settings)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.put(
    '/api/account/org-skills-settings',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const body = asRecord(request.body)
        if (body.enabled !== undefined && typeof body.enabled !== 'boolean') {
          throw new BadRequestError('enabled must be a boolean')
        }
        let disabledSlugs: string[] | undefined
        if (body.disabledSlugs !== undefined) {
          try {
            disabledSlugs = parseNameList(body.disabledSlugs, 'disabledSlugs')
          } catch (err) {
            throw new BadRequestError(
              err instanceof Error ? err.message : 'disabledSlugs must be an array of valid slugs',
            )
          }
        }
        const saved = await saveUserOrgSkillSettings(db, session.org.id, session.user.id, {
          ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
          ...(disabledSlugs !== undefined ? { disabledSlugs } : {}),
        })
        return reply.send(saved)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /* --------------------------------------------------------------- skills -- */

  app.get('/api/org/skills', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const rows = await db.all<OrgSkillRow>(
        `SELECT org_id, slug, name, description, content, content_sha256, source_repo, enabled, version, created_by, created_at, updated_at
           FROM org_skills
          WHERE org_id = $1
          ORDER BY slug ASC`,
        [session.org.id],
      )
      return reply.send(rows.map(rowToOrgSkill))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put('/api/org/skills/:slug', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireAdminRole(session.role)
      const slug = slugParam(request)
      const body = asRecord(request.body)

      const existing = await db.get<OrgSkillRow>(
        `SELECT org_id, slug, name, description, content, content_sha256, source_repo, enabled, version, created_by, created_at, updated_at
           FROM org_skills
          WHERE org_id = $1 AND slug = $2`,
        [session.org.id, slug],
      )

      const name =
        typeof body.name === 'string' && body.name.trim()
          ? body.name.trim()
          : (existing?.name ?? '')
      if (!name || name.length > MAX_SKILL_NAME_LENGTH) {
        throw new BadRequestError(`name is required (1..${MAX_SKILL_NAME_LENGTH} chars)`)
      }

      const description =
        typeof body.description === 'string'
          ? body.description.trim()
          : (existing?.description ?? '')
      if (description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
        throw new BadRequestError(
          `description must be ${MAX_SKILL_DESCRIPTION_LENGTH} chars or fewer`,
        )
      }

      const content =
        typeof body.content === 'string' ? body.content : (existing?.content ?? '')
      if (!content.trim() || content.length > MAX_SKILL_CONTENT_LENGTH) {
        throw new BadRequestError(`content is required (1..${MAX_SKILL_CONTENT_LENGTH} chars)`)
      }

      const enabled =
        typeof body.enabled === 'boolean'
          ? body.enabled
          : existing
            ? existing.enabled === 1
            : true
      const sourceRepo =
        typeof body.sourceRepo === 'string'
          ? body.sourceRepo.trim().slice(0, 500) || null
          : body.sourceRepo === null
            ? null
            : (existing?.source_repo ?? null)

      const hash = sha256Text(content)
      const version = existing ? existing.version + 1 : 1
      const now = nowIso()

      await db.run(
        `INSERT INTO org_skills
           (org_id, slug, name, description, content, content_sha256, source_repo, enabled, version, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (org_id, slug) DO UPDATE
           SET name = EXCLUDED.name,
               description = EXCLUDED.description,
               content = EXCLUDED.content,
               content_sha256 = EXCLUDED.content_sha256,
               source_repo = EXCLUDED.source_repo,
               enabled = EXCLUDED.enabled,
               version = EXCLUDED.version,
               updated_at = EXCLUDED.updated_at`,
        [
          session.org.id,
          slug,
          name,
          description,
          content,
          hash,
          sourceRepo,
          enabled ? 1 : 0,
          version,
          existing?.created_by ?? session.user.id,
          existing?.created_at ?? now,
          now,
        ],
      )

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.orgSkillSet,
        targetType: 'org_skill',
        targetId: slug,
        metadata: { slug, version, enabled },
        ip: clientIp(request),
      })

      const saved = await db.get<OrgSkillRow>(
        `SELECT org_id, slug, name, description, content, content_sha256, source_repo, enabled, version, created_by, created_at, updated_at
           FROM org_skills
          WHERE org_id = $1 AND slug = $2`,
        [session.org.id, slug],
      )
      return reply.send(rowToOrgSkill(saved!))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete('/api/org/skills/:slug', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireAdminRole(session.role)
      const slug = slugParam(request)
      const deleted = await db.run(
        'DELETE FROM org_skills WHERE org_id = $1 AND slug = $2',
        [session.org.id, slug],
      )
      if (deleted === 0) throw new NotFoundError('org skill not found')
      // Clean up local device tracking rows immediately; open-terminal device
      // rows stay until the next sync so the hub still knows the delivered
      // SHA-256 to safely prune the on-device SKILL.md file (NEW-27).
      await db.run(
        `DELETE FROM device_org_skills
          WHERE org_id = $1 AND slug = $2
            AND device_id NOT IN (
              SELECT id FROM devices WHERE org_id = $1 AND kind = 'open-terminal'
            )`,
        [session.org.id, slug],
      )
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.orgSkillDelete,
        targetType: 'org_skill',
        targetId: slug,
        metadata: { slug },
        ip: clientIp(request),
      })
      return reply.send({ ok: true, slug })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/org/skills/import-bundle', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireAdminRole(session.role)
      const body = asRecord(request.body)
      const rawSkills = body.skills
      if (!Array.isArray(rawSkills) || rawSkills.length === 0 || rawSkills.length > 100) {
        throw new BadRequestError('skills must be a non-empty array of up to 100 skills')
      }
      const sourceRepo =
        typeof body.sourceRepo === 'string' && body.sourceRepo.trim()
          ? body.sourceRepo.trim().slice(0, 500)
          : null

      // Pre-validate every bundle item before touching the database so a bad
      // entry never produces a partial import (NEW-27).
      const validated: Array<{
        slug: string
        name: string
        description: string
        content: string
        hash: string
      }> = []
      for (const item of rawSkills) {
        const rec = asRecord(item)
        const slug = typeof rec.slug === 'string' ? rec.slug.trim() : ''
        const name = typeof rec.name === 'string' ? rec.name.trim() : ''
        const description = typeof rec.description === 'string' ? rec.description.trim() : ''
        const content = typeof rec.content === 'string' ? rec.content : ''
        if (!isValidSlug(slug)) throw new BadRequestError(`invalid skill slug: ${slug}`)
        if (!name || name.length > MAX_SKILL_NAME_LENGTH) {
          throw new BadRequestError(`invalid skill name for ${slug}`)
        }
        if (description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
          throw new BadRequestError(`description too long for ${slug}`)
        }
        if (!content.trim() || content.length > MAX_SKILL_CONTENT_LENGTH) {
          throw new BadRequestError(`invalid content for ${slug}`)
        }
        validated.push({ slug, name, description, content, hash: sha256Text(content) })
      }

      const imported: string[] = []
      const now = nowIso()

      await withTransaction(db, async (tx) => {
        for (const item of validated) {
          const existing = await tx.get<{
            version: number
            created_by: string | null
            created_at: string
          }>(
            'SELECT version, created_by, created_at FROM org_skills WHERE org_id = $1 AND slug = $2',
            [session.org.id, item.slug],
          )
          const version = existing ? existing.version + 1 : 1
          await tx.run(
            `INSERT INTO org_skills
               (org_id, slug, name, description, content, content_sha256, source_repo, enabled, version, created_by, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, $9, $10, $11)
             ON CONFLICT (org_id, slug) DO UPDATE
               SET name = EXCLUDED.name,
                   description = EXCLUDED.description,
                   content = EXCLUDED.content,
                   content_sha256 = EXCLUDED.content_sha256,
                   source_repo = EXCLUDED.source_repo,
                   version = EXCLUDED.version,
                   updated_at = EXCLUDED.updated_at`,
            [
              session.org.id,
              item.slug,
              item.name,
              item.description,
              item.content,
              item.hash,
              sourceRepo,
              version,
              existing?.created_by ?? session.user.id,
              existing?.created_at ?? now,
              now,
            ],
          )
          imported.push(item.slug)
        }
      })

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.orgSkillImport,
        targetType: 'org',
        targetId: session.org.id,
        metadata: { count: imported.length, ...(sourceRepo ? { sourceRepo } : {}) },
        ip: clientIp(request),
      })

      return reply.send({ imported, count: imported.length })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  /* --------------------------------------------------- device skill sync -- */

  app.post(
    '/api/devices/:deviceId/skills/sync',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const deviceId = deviceIdParam(request)
        const device = await loadOwnedDeviceRow(db, session.org.id, session.user.id, deviceId)
        assertDeviceConnected(device)
        await assertLocalDeviceAllowed(db, device, session.user.id)
        if (device.kind !== 'open-terminal') {
          // #46: this used to record delivery rows and report the skills
          // as synced without writing a file anywhere.
          throw new BadRequestError(LOCAL_DEVICE_SYNC_REFUSED)
        }
        const force = forceRequested(request)

        const [enabledSkills, deliveries, skillSettings] = await Promise.all([
          db.all<OrgSkillRow>(
            `SELECT org_id, slug, name, description, content, content_sha256, source_repo, enabled, version, created_by, created_at, updated_at
               FROM org_skills
              WHERE org_id = $1 AND enabled = 1
              ORDER BY slug ASC`,
            [session.org.id],
          ),
          db.all<DeviceOrgSkillRow>(
            `SELECT org_id, device_id, slug, content_sha256, delivered_path, delivered_at
               FROM device_org_skills
              WHERE org_id = $1 AND device_id = $2`,
            [session.org.id, device.id],
          ),
          getUserOrgSkillSettings(db, session.org.id, session.user.id),
        ])
        // The owner's opt-out reaches the device (#47). Skills they
        // disabled — or all of them, when they've opted out wholesale —
        // aren't in this list, so the prune pass below takes any
        // delivered copies out of OpenCode's discovery directory
        // instead of the sync quietly undoing the opt-out.
        const skills = orgSkillsForDeviceSync(enabledSkills, skillSettings)
        const deliveryBySlug = new Map(deliveries.map((d) => [d.slug, d]))
        const synced: string[] = []
        const skipped: Array<{ slug: string; reason: string }> = []
        const failed: Array<{ slug: string; error: string }> = []

        const otConfig = parseOpenTerminalConfig(device.config_json)
        if (!otConfig) {
          throw new HttpError(400, 'device has no baseUrl configured')
        }

        const now = nowIso()
        const configPath = await resolveOpencodeConfigPath(otConfig)

        for (const skill of skills) {
          const targetPath = skillPathFromConfigPath(configPath, skill.slug)
          const prev = deliveryBySlug.get(skill.slug)

          if (otConfig) {
            try {
              const outcome = await withDeviceConfigLock(otConfig, async () => {
                let existingContent: string | null = null
                try {
                  const file = await readOpenTerminalFile(otConfig, targetPath)
                  existingContent = file.content
                } catch (err) {
                  if (!(err instanceof OpenTerminalRequestError && err.kind === 'not_found')) {
                    throw err
                  }
                }
                if (existingContent !== null && !force) {
                  const currentHash = sha256Text(existingContent)
                  if (prev?.content_sha256 !== currentHash && currentHash !== skill.content_sha256) {
                    return 'drifted' as const
                  }
                }
                await writeOpenTerminalFile(otConfig, targetPath, skill.content)
                return 'written' as const
              })
              if (outcome === 'drifted') {
                skipped.push({
                  slug: skill.slug,
                  reason: 'on-device SKILL.md was modified locally (pass ?force=true to overwrite)',
                })
                continue
              }
            } catch (err) {
              failed.push({
                slug: skill.slug,
                error: err instanceof Error ? err.message : 'skill delivery failed',
              })
              continue
            }
          }

          await db.run(
            `INSERT INTO device_org_skills (org_id, device_id, slug, content_sha256, delivered_path, delivered_at)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (org_id, device_id, slug) DO UPDATE
               SET content_sha256 = EXCLUDED.content_sha256,
                   delivered_path = EXCLUDED.delivered_path,
                   delivered_at = EXCLUDED.delivered_at`,
            [session.org.id, device.id, skill.slug, skill.content_sha256, targetPath, now],
          )
          synced.push(skill.slug)
        }

        // Prune previously delivered org skills that have since been disabled,
        // deleted from the org catalog (NEW-27), or opted out of by this
        // member (#47), preserving locally modified files unless
        // `?force=true`.
        const enabledSlugs = new Set(skills.map((s) => s.slug))
        const removed: string[] = []
        for (const prev of deliveries) {
          if (enabledSlugs.has(prev.slug)) continue
          if (otConfig) {
            try {
              const pruneOutcome = await withDeviceConfigLock(otConfig, async () => {
                let existingContent: string | null = null
                try {
                  const file = await readOpenTerminalFile(otConfig, prev.delivered_path)
                  existingContent = file.content
                } catch (err) {
                  if (!(err instanceof OpenTerminalRequestError && err.kind === 'not_found')) {
                    throw err
                  }
                }
                if (existingContent !== null && !force) {
                  const currentHash = sha256Text(existingContent)
                  if (currentHash !== prev.content_sha256) {
                    return 'drifted' as const
                  }
                }
                if (existingContent !== null) {
                  await deleteOpenTerminalFile(otConfig, prev.delivered_path)
                }
                return 'removed' as const
              })
              if (pruneOutcome === 'drifted') {
                skipped.push({
                  slug: prev.slug,
                  reason: 'removed/disabled skill was modified locally (pass ?force=true to remove)',
                })
                continue
              }
            } catch (err) {
              failed.push({
                slug: prev.slug,
                error: err instanceof Error ? err.message : 'skill removal failed',
              })
              continue
            }
          }
          await db.run(
            'DELETE FROM device_org_skills WHERE org_id = $1 AND device_id = $2 AND slug = $3',
            [session.org.id, device.id, prev.slug],
          )
          removed.push(prev.slug)
        }

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.orgSkillDeviceSync,
          targetType: 'device',
          targetId: device.id,
          metadata: {
            deviceId: device.id,
            syncedCount: synced.length,
            removedCount: removed.length,
            skippedCount: skipped.length,
            failedCount: failed.length,
          },
          ip: clientIp(request),
        })

        const result: SkillSyncResult = {
          deviceId: device.id,
          synced,
          skipped,
          failed,
          removed,
        }
        return reply.send(result)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /* ------------------------------------------------------- plugin bundles -- */

  app.get('/api/org/plugins', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const rows = await db.all<OrgPluginRow>(
        `SELECT org_id, slug, name, description, version, mcp_servers_json, skill_slugs_json, rules_markdown, enabled, created_by, created_at, updated_at
           FROM org_plugins
          WHERE org_id = $1
          ORDER BY slug ASC`,
        [session.org.id],
      )
      return reply.send(rows.map(rowToOrgPlugin))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.put('/api/org/plugins/:slug', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireAdminRole(session.role)
      const slug = slugParam(request)
      const body = asRecord(request.body)

      const existing = await db.get<OrgPluginRow>(
        `SELECT org_id, slug, name, description, version, mcp_servers_json, skill_slugs_json, rules_markdown, enabled, created_by, created_at, updated_at
           FROM org_plugins
          WHERE org_id = $1 AND slug = $2`,
        [session.org.id, slug],
      )

      const name =
        typeof body.name === 'string' && body.name.trim()
          ? body.name.trim()
          : (existing?.name ?? '')
      if (!name || name.length > MAX_SKILL_NAME_LENGTH) {
        throw new BadRequestError(`name is required (1..${MAX_SKILL_NAME_LENGTH} chars)`)
      }

      const description =
        typeof body.description === 'string'
          ? body.description.trim()
          : (existing?.description ?? '')
      if (description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
        throw new BadRequestError(
          `description must be ${MAX_SKILL_DESCRIPTION_LENGTH} chars or fewer`,
        )
      }

      const version =
        typeof body.version === 'string' && body.version.trim()
          ? body.version.trim().slice(0, 40)
          : (existing?.version ?? '1.0.0')

      let mcpServers: string[]
      let skillSlugs: string[]
      try {
        mcpServers =
          body.mcpServers !== undefined
            ? parsePluginMcpList(body.mcpServers)
            : existing
              ? rowToOrgPlugin(existing).mcpServers
              : []
        skillSlugs =
          body.skillSlugs !== undefined
            ? parseNameList(body.skillSlugs, 'skillSlugs')
            : existing
              ? rowToOrgPlugin(existing).skillSlugs
              : []
      } catch (err) {
        throw new BadRequestError(err instanceof Error ? err.message : 'invalid plugin list')
      }

      const rulesMarkdown =
        typeof body.rulesMarkdown === 'string'
          ? body.rulesMarkdown
          : (existing?.rules_markdown ?? '')
      if (rulesMarkdown.length > MAX_PLUGIN_RULES_LENGTH) {
        throw new BadRequestError(`rulesMarkdown must be ${MAX_PLUGIN_RULES_LENGTH} chars or fewer`)
      }

      const enabled =
        typeof body.enabled === 'boolean'
          ? body.enabled
          : existing
            ? existing.enabled === 1
            : true

      const now = nowIso()
      await db.run(
        `INSERT INTO org_plugins
           (org_id, slug, name, description, version, mcp_servers_json, skill_slugs_json, rules_markdown, enabled, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (org_id, slug) DO UPDATE
           SET name = EXCLUDED.name,
               description = EXCLUDED.description,
               version = EXCLUDED.version,
               mcp_servers_json = EXCLUDED.mcp_servers_json,
               skill_slugs_json = EXCLUDED.skill_slugs_json,
               rules_markdown = EXCLUDED.rules_markdown,
               enabled = EXCLUDED.enabled,
               updated_at = EXCLUDED.updated_at`,
        [
          session.org.id,
          slug,
          name,
          description,
          version,
          JSON.stringify(mcpServers),
          JSON.stringify(skillSlugs),
          rulesMarkdown,
          enabled ? 1 : 0,
          existing?.created_by ?? session.user.id,
          existing?.created_at ?? now,
          now,
        ],
      )

      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.orgPluginSet,
        targetType: 'org_plugin',
        targetId: slug,
        metadata: { slug, version, enabled, mcpCount: mcpServers.length, skillCount: skillSlugs.length },
        ip: clientIp(request),
      })

      const saved = await db.get<OrgPluginRow>(
        `SELECT org_id, slug, name, description, version, mcp_servers_json, skill_slugs_json, rules_markdown, enabled, created_by, created_at, updated_at
           FROM org_plugins
          WHERE org_id = $1 AND slug = $2`,
        [session.org.id, slug],
      )
      return reply.send(rowToOrgPlugin(saved!))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete('/api/org/plugins/:slug', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      requireAdminRole(session.role)
      const slug = slugParam(request)
      const deleted = await db.run(
        'DELETE FROM org_plugins WHERE org_id = $1 AND slug = $2',
        [session.org.id, slug],
      )
      if (deleted === 0) throw new NotFoundError('org plugin not found')
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.orgPluginDelete,
        targetType: 'org_plugin',
        targetId: slug,
        metadata: { slug },
        ip: clientIp(request),
      })
      return reply.send({ ok: true, slug })
    } catch (err) {
      return sendError(reply, err)
    }
  })
}
