/**
 * Org-managed Skills (`SKILL.md`) and Plugin Bundles (schema v34).
 *
 * - Skills are versioned Markdown instruction packs authored by org owners/admins
 *   (or bulk-imported from an org Git repository) and synced to members' devices
 *   under `~/.config/opencode/skills/<slug>/SKILL.md` with SHA-256 drift detection.
 * - Plugin bundles group MCP server names, skill slugs, and org rules markdown
 *   into one versioned, toggleable org unit.
 * - Active org skills and plugin rules are injected into new runs via a bounded
 *   preamble (`buildOrgSkillsAndPluginsPromptBlock`), returning `null` when none
 *   are enabled so default prompts stay byte-for-byte unchanged.
 */
import { createHash } from 'node:crypto'
import type { OrgPlugin, OrgSkill } from '@morehelm/shared'
import type { Db } from './db.js'
import { nowIso } from './db.js'
import { isMcpServerName } from './mcp.js'

export const MAX_SKILL_SLUG_LENGTH = 64
export const MAX_SKILL_NAME_LENGTH = 120
export const MAX_SKILL_DESCRIPTION_LENGTH = 500
export const MAX_SKILL_CONTENT_LENGTH = 65_536
export const MAX_PLUGIN_RULES_LENGTH = 16_384
export const MAX_SKILLS_PROMPT_CHARS = 12_000

const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/

export interface OrgSkillRow {
  org_id: string
  slug: string
  name: string
  description: string
  content: string
  content_sha256: string
  source_repo: string | null
  enabled: number
  version: number
  created_by: string | null
  created_at: string
  updated_at: string
}

export interface DeviceOrgSkillRow {
  org_id: string
  device_id: string
  slug: string
  content_sha256: string
  delivered_path: string
  delivered_at: string
}

export interface OrgPluginRow {
  org_id: string
  slug: string
  name: string
  description: string
  version: string
  mcp_servers_json: string
  skill_slugs_json: string
  rules_markdown: string
  enabled: number
  created_by: string | null
  created_at: string
  updated_at: string
}

export function isValidSlug(value: string): boolean {
  return value.length > 0 && value.length <= MAX_SKILL_SLUG_LENGTH && SLUG_RE.test(value)
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export function rowToOrgSkill(row: OrgSkillRow): OrgSkill {
  const skill: OrgSkill = {
    slug: row.slug,
    name: row.name,
    description: row.description,
    content: row.content,
    contentSha256: row.content_sha256,
    enabled: row.enabled === 1,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
  if (row.source_repo) skill.sourceRepo = row.source_repo
  if (row.created_by) skill.createdBy = row.created_by
  return skill
}

/** Save one skill from an import. An existing one keeps its on/off switch and gets the next version. */
export async function upsertOrgSkill(
  tx: Db,
  orgId: string,
  userId: string,
  item: { slug: string; name: string; description: string; content: string; sourceRepo: string | null },
  now: string,
): Promise<void> {
  const existing = await tx.get<{ version: number; created_by: string | null; created_at: string }>(
    'SELECT version, created_by, created_at FROM org_skills WHERE org_id = $1 AND slug = $2',
    [orgId, item.slug],
  )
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
      orgId,
      item.slug,
      item.name,
      item.description,
      item.content,
      sha256Text(item.content),
      item.sourceRepo,
      existing ? existing.version + 1 : 1,
      existing?.created_by ?? userId,
      existing?.created_at ?? now,
      now,
    ],
  )
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

export function rowToOrgPlugin(row: OrgPluginRow): OrgPlugin {
  const plugin: OrgPlugin = {
    slug: row.slug,
    name: row.name,
    description: row.description,
    version: row.version,
    mcpServers: parseJsonStringArray(row.mcp_servers_json),
    skillSlugs: parseJsonStringArray(row.skill_slugs_json),
    rulesMarkdown: row.rules_markdown,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
  if (row.created_by) plugin.createdBy = row.created_by
  return plugin
}

export function parseNameList(
  value: unknown,
  field: string,
  validator: (s: string) => boolean = isValidSlug,
): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > 64) {
    throw new Error(`${field} must be an array of up to 64 identifiers`)
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !validator(item.trim())) {
      throw new Error(`invalid identifier in ${field}: ${String(item)}`)
    }
    const clean = item.trim()
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

export function parsePluginMcpList(value: unknown): string[] {
  return parseNameList(value, 'mcpServers', isMcpServerName)
}

export interface UserOrgSkillSettings {
  enabled: boolean
  disabledSlugs: string[]
}

interface UserOrgSkillSettingsRow {
  org_id: string
  user_id: string
  enabled: number
  disabled_slugs_json: string
  updated_at: string
}

/**
 * Load a member's org-skills / plugin-rules opt-out preferences (#11).
 * Defaults to `{ enabled: true, disabledSlugs: [] }` when no preference row exists.
 */
export async function getUserOrgSkillSettings(
  db: Db,
  orgId: string,
  userId: string,
): Promise<UserOrgSkillSettings> {
  const row = await db.get<UserOrgSkillSettingsRow>(
    `SELECT org_id, user_id, enabled, disabled_slugs_json, updated_at
       FROM user_org_skill_settings
      WHERE org_id = $1 AND user_id = $2`,
    [orgId, userId],
  )
  if (!row) return { enabled: true, disabledSlugs: [] }
  return {
    enabled: row.enabled === 1,
    disabledSlugs: parseJsonStringArray(row.disabled_slugs_json),
  }
}

/**
 * Persist a member's org-skills / plugin-rules opt-out preferences (#11).
 */
export async function saveUserOrgSkillSettings(
  db: Db,
  orgId: string,
  userId: string,
  patch: { enabled?: boolean; disabledSlugs?: string[] },
): Promise<UserOrgSkillSettings> {
  const current = await getUserOrgSkillSettings(db, orgId, userId)
  const enabled = typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled
  const disabledSlugs =
    patch.disabledSlugs !== undefined
      ? parseNameList(patch.disabledSlugs, 'disabledSlugs')
      : current.disabledSlugs
  const now = nowIso()
  await db.run(
    `INSERT INTO user_org_skill_settings (org_id, user_id, enabled, disabled_slugs_json, updated_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (org_id, user_id) DO UPDATE
       SET enabled = EXCLUDED.enabled,
           disabled_slugs_json = EXCLUDED.disabled_slugs_json,
           updated_at = EXCLUDED.updated_at`,
    [orgId, userId, enabled ? 1 : 0, JSON.stringify(disabledSlugs), now],
  )
  return { enabled, disabledSlugs }
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const suffix = '… [truncated]'
  if (maxChars <= suffix.length) return text.slice(0, Math.max(0, maxChars))
  return `${text.slice(0, maxChars - suffix.length)}${suffix}`
}

/** Extract explicit `/slug` or `@slug` invocations from a user prompt (lowercased). */
export function extractExplicitSkillOrPluginSlugs(promptText: string | undefined): Set<string> {
  const slugs = new Set<string>()
  if (!promptText) return slugs
  const re = /(?:^|[\s([{"'])([/@])([a-z0-9][a-z0-9-]{0,63})(?=$|[\s.,:;!?)\]}"'])/gi
  let match: RegExpExecArray | null
  while ((match = re.exec(promptText)) !== null) {
    if (match[2]) slugs.add(match[2].toLowerCase())
  }
  return slugs
}

/**
 * Build a bounded prompt block describing active org skills and enabled plugin
 * rules. When `userId` is provided, respects the member's opt-out settings (#11).
 * When `promptText` explicitly invokes `/slug` or `@slug`, matching enabled
 * skills/plugins are prioritized first in the budget so they are never truncated.
 * Individual entries are truncated to budget instead of breaking and dropping
 * subsequent plugins/skills (NEW-27). Returns `null` when nothing applies so
 * default prompts remain byte-for-byte identical.
 */
export async function buildOrgSkillsAndPluginsPromptBlock(
  db: Db,
  orgId: string,
  userId?: string,
  promptText?: string,
): Promise<string | null> {
  let disabledSlugs: Set<string> | null = null
  if (userId) {
    const userSettings = await getUserOrgSkillSettings(db, orgId, userId)
    if (!userSettings.enabled) return null
    if (userSettings.disabledSlugs.length > 0) {
      disabledSlugs = new Set(userSettings.disabledSlugs)
    }
  }

  const [allSkills, allPlugins] = await Promise.all([
    db.all<OrgSkillRow>(
      `SELECT org_id, slug, name, description, content, content_sha256, source_repo, enabled, version, created_by, created_at, updated_at
         FROM org_skills
        WHERE org_id = $1 AND enabled = 1
        ORDER BY slug ASC`,
      [orgId],
    ),
    db.all<OrgPluginRow>(
      `SELECT org_id, slug, name, description, version, mcp_servers_json, skill_slugs_json, rules_markdown, enabled, created_by, created_at, updated_at
         FROM org_plugins
        WHERE org_id = $1 AND enabled = 1
        ORDER BY slug ASC`,
      [orgId],
    ),
  ])

  const mentionedSlugs = extractExplicitSkillOrPluginSlugs(promptText)
  const prioritizeMentioned = <T extends { slug: string }>(items: T[]): T[] => {
    if (mentionedSlugs.size === 0) return items
    const mentioned: T[] = []
    const rest: T[] = []
    for (const item of items) {
      if (mentionedSlugs.has(item.slug.toLowerCase())) mentioned.push(item)
      else rest.push(item)
    }
    return mentioned.length > 0 ? [...mentioned, ...rest] : items
  }

  const skills = prioritizeMentioned(
    disabledSlugs ? allSkills.filter((s) => !disabledSlugs.has(s.slug)) : allSkills,
  )
  const pluginsWithRules = prioritizeMentioned(
    allPlugins.filter(
      (p) => p.rules_markdown.trim().length > 0 && (!disabledSlugs || !disabledSlugs.has(p.slug)),
    ),
  )
  if (skills.length === 0 && pluginsWithRules.length === 0) return null

  const sections: string[] = []
  let remaining = MAX_SKILLS_PROMPT_CHARS

  if (pluginsWithRules.length > 0) {
    const lines = ['[Organization plugin rules — follow these policies:]']
    // Share the budget across all plugins so one large plugin rule block is
    // truncated instead of silencing every subsequent plugin (NEW-27).
    const pluginSectionCap =
      skills.length > 0 ? Math.floor(MAX_SKILLS_PROMPT_CHARS * 0.5) : MAX_SKILLS_PROMPT_CHARS
    const fairShare = Math.max(400, Math.floor(pluginSectionCap / pluginsWithRules.length))
    for (let i = 0; i < pluginsWithRules.length; i += 1) {
      const plugin = pluginsWithRules[i]!
      const header = `### ${plugin.name} (${plugin.slug} v${plugin.version})\n`
      const slotsLeft = pluginsWithRules.length - i
      const allowance = Math.min(
        Math.max(fairShare, Math.floor(remaining / slotsLeft)),
        remaining,
      )
      const bodyMax = allowance - header.length
      if (bodyMax < 40) break
      const snippet = truncateText(plugin.rules_markdown.trim(), bodyMax)
      const entry = `${header}${snippet}`
      lines.push(entry)
      remaining = Math.max(0, remaining - entry.length)
    }
    if (lines.length > 1) {
      lines.push('[End of organization plugin rules]')
      sections.push(lines.join('\n\n'))
    }
  }

  if (skills.length > 0 && remaining > 120) {
    const lines = ['[Organization skills — apply when relevant to the user request:]']
    for (let i = 0; i < skills.length; i += 1) {
      const skill = skills[i]!
      const header = `### ${skill.name} (/${skill.slug})${skill.description ? ` — ${skill.description}` : ''}\n`
      const slotsLeft = skills.length - i
      const allowance = Math.min(2500 + header.length, Math.floor(remaining / slotsLeft), remaining)
      const bodyMax = allowance - header.length
      if (bodyMax < 40) break
      const snippet = truncateText(skill.content.trim(), bodyMax)
      const entry = `${header}${snippet}`
      lines.push(entry)
      remaining = Math.max(0, remaining - entry.length)
    }
    if (lines.length > 1) {
      lines.push('[End of organization skills]')
      sections.push(lines.join('\n\n'))
    }
  }

  return sections.length > 0 ? sections.join('\n\n') : null
}

/**
 * Which of the org's enabled skills a member's device should hold
 * (#47): none when they've opted out wholesale, otherwise everything
 * except the slugs they disabled. Device sync used to skip this check
 * entirely, so pressing the combined sync button wrote the skills into
 * OpenCode's discovery directory and quietly undid the opt-out for
 * every device run — the prompt builder respected the settings, the
 * files on the device didn't have to.
 *
 * Plugin slugs in `disabledSlugs` simply don't match a skill here;
 * plugin rules only ever travel in the prompt, so there's nothing on a
 * device to prune for them.
 */
export function orgSkillsForDeviceSync<T extends { slug: string }>(
  enabledSkills: readonly T[],
  settings: UserOrgSkillSettings,
): T[] {
  if (!settings.enabled) return []
  const disabled = new Set(settings.disabledSlugs)
  return enabledSkills.filter((skill) => !disabled.has(skill.slug))
}
