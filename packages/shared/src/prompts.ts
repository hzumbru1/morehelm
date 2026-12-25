/**
 * Saved prompts / prompt library (see docs/prompt-library.md).
 *
 * A saved prompt is a reusable composer template invoked by typing
 * `/name` in the chat composer. Two scopes exist:
 *  - `user`    — private to its owner; never visible to anyone else,
 *                including org admins and other members of the same org.
 *  - `project` — attached to a project; visible to anyone who can view
 *                the project, editable by anyone who can edit the project
 *                (in this codebase: any org member, mirroring projects).
 *
 * The placeholder helpers in this module are pure functions of the body
 * text — no server state, no I/O — so the web composer can use them on
 * every keystroke and they can be unit-tested directly (the pattern
 * established by artifacts.ts).
 */

/** Which scope a {@link SavedPrompt} belongs to. */
export type SavedPromptScope = 'user' | 'project'

/**
 * One saved prompt (`GET /api/prompts`, `GET /api/projects/:id/prompts`,
 * `GET /api/conversations/:id/available-prompts`).
 */
export interface SavedPrompt {
  id: string
  orgId: string
  scope: SavedPromptScope
  /** Owner for `user` scope; absent for `project` scope. */
  userId?: string
  /** Project for `project` scope; absent for `user` scope. */
  projectId?: string
  /** Slash-command trigger (without the leading `/`). */
  name: string
  /** Prompt body; may contain `{{variable}}` placeholders. */
  body: string
  /** Optional one-line description shown in the composer picker. */
  description?: string
  createdAt: string
  updatedAt: string
}

/** `GET /api/conversations/:id/available-prompts` response. */
export interface AvailablePrompts {
  prompts: SavedPrompt[]
}

/**
 * Allowed prompt names: 1–64 characters, starting with a letter or digit,
 * then letters, digits, `-` or `_`. The name is the slash-command trigger,
 * so it must be a single token with no whitespace or punctuation that
 * would collide with composer syntax.
 */
export const SAVED_PROMPT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/
export const MAX_SAVED_PROMPT_NAME_LENGTH = 64
export const MAX_SAVED_PROMPT_BODY_LENGTH = 20000
export const MAX_SAVED_PROMPT_DESCRIPTION_LENGTH = 500

/** True when `name` is a valid saved-prompt name / slash-command trigger. */
export function isValidSavedPromptName(name: string): boolean {
  return name.length >= 1 && name.length <= MAX_SAVED_PROMPT_NAME_LENGTH && SAVED_PROMPT_NAME_PATTERN.test(name)
}

/* ------------------------------------------------------- placeholders -- */

/**
 * Placeholder syntax inside a prompt body: `{{name}}` where `name` is a
 * letter/digit/underscore/space run (trimmed), e.g. `{{topic}}` or
 * `{{file path}}`. Unclosed `{{` and empty `{{}}` are literal text.
 */
const PLACEHOLDER_PATTERN = /\{\{([^{}]*)\}\}/g
const PLACEHOLDER_NAME = /^[A-Za-z0-9_][A-Za-z0-9_ ]*$/

/** One `{{variable}}` occurrence in a prompt body. */
export interface PromptPlaceholder {
  /** Variable name (trimmed). */
  name: string
  /** Index of the opening `{{` in the source text. */
  start: number
  /** Index just past the closing `}}` in the source text. */
  end: number
}

/** Every placeholder occurrence in `body`, in order (duplicates kept). */
export function extractPromptPlaceholders(body: string): PromptPlaceholder[] {
  const found: PromptPlaceholder[] = []
  for (const match of body.matchAll(PLACEHOLDER_PATTERN)) {
    const name = (match[1] ?? '').trim()
    if (!PLACEHOLDER_NAME.test(name)) continue
    found.push({ name, start: match.index, end: match.index + match[0].length })
  }
  return found
}

/** Distinct placeholder variable names in `body`, in first-use order. */
export function promptPlaceholderNames(body: string): string[] {
  const names: string[] = []
  for (const placeholder of extractPromptPlaceholders(body)) {
    if (!names.includes(placeholder.name)) names.push(placeholder.name)
  }
  return names
}

/**
 * The first placeholder in `text`, or null when there is none. The web
 * composer uses this after inserting a prompt body to select the first
 * placeholder so the user can type over it.
 */
export function firstPromptPlaceholder(text: string): PromptPlaceholder | null {
  return extractPromptPlaceholders(text)[0] ?? null
}

/**
 * Substitute `{{variable}}` placeholders from `values`. A placeholder with
 * no supplied value (or an empty-string value) is left in place verbatim,
 * so a partially filled body still shows what remains to fill.
 */
export function substitutePromptPlaceholders(body: string, values: Record<string, string>): string {
  return body.replace(PLACEHOLDER_PATTERN, (whole, rawName: string) => {
    const name = rawName.trim()
    const value = PLACEHOLDER_NAME.test(name) ? values[name] : undefined
    return value !== undefined && value.length > 0 ? value : whole
  })
}

/**
 * The slash-command query in a composer draft, or null when the draft is
 * not a slash command in progress.
 *
 * Trigger semantics (see docs/prompt-library.md): the `/` must be the
 * very first character of the composer and be followed only by name
 * characters (`[A-Za-z0-9_-]`) — no whitespace, no other text. As soon as
 * the user types a space (or a newline, or anything else) the draft is
 * ordinary text and no picker opens. Returns the partial name typed so
 * far (possibly the empty string for a bare `/`).
 */
export function slashCommandQuery(text: string): string | null {
  const match = /^\/([A-Za-z0-9_-]*)$/.exec(text)
  return match ? (match[1] ?? '') : null
}

/**
 * Filter `prompts` to those whose name contains `query`
 * (case-insensitive), preserving the caller's order. An empty query
 * matches everything.
 */
export function filterSavedPrompts(prompts: SavedPrompt[], query: string): SavedPrompt[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...prompts]
  return prompts.filter((prompt) => prompt.name.toLowerCase().includes(needle))
}

export type SlashCompletionItem =
  | { kind: 'prompt'; key: string; trigger: string; description?: string; badge: string; prompt: SavedPrompt }
  | { kind: 'skill' | 'plugin'; key: string; trigger: string; description?: string; badge: string; slug: string }

export interface AtMentionItem {
  kind: 'skill' | 'plugin' | 'mcp' | 'connector'
  key: string
  slug: string
  label: string
  description?: string
  badge: string
}

/**
 * Unified `/` composer autocomplete combining saved prompts, enabled org skills,
 * and enabled org plugins. Saved prompts stay first so existing `/prompt` muscle
 * memory never shifts.
 */
export function filterSlashCompletions(
  query: string,
  sources: {
    prompts: readonly SavedPrompt[]
    skills?: readonly { slug: string; name: string; description?: string; enabled?: boolean }[]
    plugins?: readonly { slug: string; name: string; description?: string; enabled?: boolean }[]
  },
  limit = 12,
): SlashCompletionItem[] {
  const needle = query.trim().toLowerCase()
  const items: SlashCompletionItem[] = []
  for (const prompt of filterSavedPrompts([...sources.prompts], query)) {
    items.push({
      kind: 'prompt',
      key: `prompt:${prompt.id}`,
      trigger: prompt.name,
      ...(prompt.description ? { description: prompt.description } : {}),
      badge: prompt.scope === 'project' ? 'Project' : 'Prompt',
      prompt,
    })
  }
  for (const skill of sources.skills ?? []) {
    if (skill.enabled === false) continue
    if (
      needle &&
      !skill.slug.toLowerCase().includes(needle) &&
      !skill.name.toLowerCase().includes(needle)
    ) {
      continue
    }
    items.push({
      kind: 'skill',
      key: `skill:${skill.slug}`,
      trigger: skill.slug,
      description: skill.description || skill.name,
      badge: 'Skill',
      slug: skill.slug,
    })
  }
  for (const plugin of sources.plugins ?? []) {
    if (plugin.enabled === false) continue
    if (
      needle &&
      !plugin.slug.toLowerCase().includes(needle) &&
      !plugin.name.toLowerCase().includes(needle)
    ) {
      continue
    }
    items.push({
      kind: 'plugin',
      key: `plugin:${plugin.slug}`,
      trigger: plugin.slug,
      description: plugin.description || plugin.name,
      badge: 'Plugin',
      slug: plugin.slug,
    })
  }
  return items.slice(0, limit)
}

/**
 * Unified `@` composer autocomplete combining enabled org skills, org plugins,
 * org MCP servers (including `.mcpb` bundles), and connected hub connectors.
 */
export function filterAtMentions(
  query: string,
  sources: {
    skills?: readonly { slug: string; name: string; description?: string; enabled?: boolean }[]
    plugins?: readonly { slug: string; name: string; description?: string; enabled?: boolean }[]
    mcps?: readonly { name: string; type?: string; enabled?: boolean }[]
    connectors?: readonly { slug: string; name: string; connected?: boolean }[]
  },
  limit = 12,
): AtMentionItem[] {
  const needle = query.trim().toLowerCase()
  const items: AtMentionItem[] = []
  const seen = new Set<string>()
  const pushUnique = (item: AtMentionItem) => {
    const dedupe = `${item.kind}:${item.slug.toLowerCase()}`
    if (seen.has(dedupe)) return
    seen.add(dedupe)
    items.push(item)
  }
  for (const skill of sources.skills ?? []) {
    if (skill.enabled === false) continue
    if (needle && !skill.slug.toLowerCase().includes(needle) && !skill.name.toLowerCase().includes(needle)) {
      continue
    }
    pushUnique({
      kind: 'skill',
      key: `skill:${skill.slug}`,
      slug: skill.slug,
      label: skill.name,
      ...(skill.description ? { description: skill.description } : {}),
      badge: 'Skill',
    })
  }
  for (const plugin of sources.plugins ?? []) {
    if (plugin.enabled === false) continue
    if (needle && !plugin.slug.toLowerCase().includes(needle) && !plugin.name.toLowerCase().includes(needle)) {
      continue
    }
    pushUnique({
      kind: 'plugin',
      key: `plugin:${plugin.slug}`,
      slug: plugin.slug,
      label: plugin.name,
      ...(plugin.description ? { description: plugin.description } : {}),
      badge: 'Plugin',
    })
  }
  for (const mcp of sources.mcps ?? []) {
    if (mcp.enabled === false) continue
    if (needle && !mcp.name.toLowerCase().includes(needle)) continue
    pushUnique({
      kind: 'mcp',
      key: `mcp:${mcp.name}`,
      slug: mcp.name,
      label: mcp.type ? `${mcp.type} MCP` : 'MCP server',
      badge: 'MCP',
    })
  }
  for (const connector of sources.connectors ?? []) {
    if (connector.connected === false) continue
    if (needle && !connector.slug.toLowerCase().includes(needle) && !connector.name.toLowerCase().includes(needle)) {
      continue
    }
    pushUnique({
      kind: 'connector',
      key: `connector:${connector.slug}`,
      slug: connector.slug,
      label: connector.name,
      badge: 'Connector',
    })
  }
  return items.slice(0, limit)
}
