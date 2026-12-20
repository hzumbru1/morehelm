/**
 * Assistants saved bundles & safe import/export helpers (Slice 46).
 *
 * Security & round-trip rules:
 * - Private/credential fields (`ownerUserId`, `deviceId`, `credentials`,
 *   `tokens`, `apiKey`, `secret`, `headers`, `env`) are stripped recursively
 *   on export and during import preview.
 * - Unknown non-private fields are preserved for forward-compatible round-trips.
 * - `humanNotes` is for human operators only and is NEVER included in
 *   model prompts built by `buildAssistantPromptBlock`.
 * - Everything here is pure (no DB, no filesystem, no network).
 */

export const ASSISTANT_BUNDLE_VERSION = 1

export const ASSISTANT_PRIVATE_FIELDS = [
  'ownerUserId',
  'deviceId',
  'credentials',
  'tokens',
  'apiKey',
  'secret',
  'headers',
  'env',
] as const

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Normalized (lowercase, `_`/`-` stripped) private/credential field names.
 */
const NORMALIZED_PRIVATE_FIELDS = new Set<string>([
  'owneruserid',
  'deviceid',
  'credential',
  'credentials',
  'token',
  'tokens',
  'apikey',
  'secret',
  'secrets',
  'header',
  'headers',
  'env',
  'password',
  'passwd',
  'authorization',
  'auth',
  'privatekey',
  'accesstoken',
  'refreshtoken',
  'clientsecret',
  'bearer',
])

const PRIVATE_KEY_SUFFIX_RE =
  /(?:^|[_-])(?:token|tokens|secret|secrets|password|passwd|apikey|privatekey|credential|credentials|bearer)$/i
const PRIVATE_KEY_CAMEL_SUFFIX_RE =
  /(?:Token|Tokens|Secret|Secrets|Password|Passwd|ApiKey|APIKey|PrivateKey|Credential|Credentials|Bearer)$/
const PRIVATE_KEY_PREFIX_RE =
  /^(?:secret|token|password|passwd|api[_-]?key|private[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|client[_-]?secret|bearer)[_-]/i
const PRIVATE_KEY_CREDENTIAL_KEY_RE =
  /(?:^|[_-])(?:api|auth|access|refresh|private|secret|client|signing|encryption|master|bearer)[_-]key$/i

function isPrivateFieldKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[_-]/g, '')
  if (NORMALIZED_PRIVATE_FIELDS.has(normalized)) return true
  return (
    PRIVATE_KEY_SUFFIX_RE.test(key) ||
    PRIVATE_KEY_CAMEL_SUFFIX_RE.test(key) ||
    PRIVATE_KEY_PREFIX_RE.test(key) ||
    PRIVATE_KEY_CREDENTIAL_KEY_RE.test(key)
  )
}

const KNOWN_TOP_LEVEL_KEYS = new Set<string>([
  'version',
  'name',
  'description',
  'instructions',
  'humanNotes',
  'starterPrompts',
  'tags',
  'lastUsedAt',
  'preferredModel',
  'skills',
  'mcpServers',
])

export interface AssistantMcpServerRef {
  name: string
  type?: 'local' | 'remote'
  url?: string
  command?: string[]
  tools?: string[]
  [key: string]: unknown
}

export interface AssistantBundle {
  version: number
  name: string
  description?: string
  instructions: string
  /** Operator-only notes. Strictly excluded from model prompts. */
  humanNotes?: string
  starterPrompts?: string[]
  tags?: string[]
  lastUsedAt?: string
  preferredModel?: string
  skills?: string[]
  mcpServers?: AssistantMcpServerRef[]
  [key: string]: unknown
}

export interface AssistantImportWarning {
  code:
    | 'private-field-stripped'
    | 'mcp-server-attached'
    | 'local-execution'
    | 'skills-attached'
    | 'unknown-version'
    | 'unknown-field'
    | 'empty-instructions'
    | 'human-notes-present'
  message: string
  field?: string
}

export interface AssistantImportPreview {
  ok: boolean
  error?: string
  /** Exact prompt block sent to the model (never includes `humanNotes`). */
  systemPrompt: string
  /** Instructions text from the bundle. */
  instructions: string
  /** Sanitized MCP servers requested by the bundle. */
  mcpServers: AssistantMcpServerRef[]
  /** Distinct tool names declared across `mcpServers`. */
  tools: string[]
  /** Skill slugs referenced by the bundle. */
  skills: string[]
  /** Non-private top-level fields not in the known schema (preserved). */
  unknownFields: string[]
  /** Dotted paths of private fields detected and stripped. */
  strippedPrivateFields: string[]
  /** Review warnings surfaced before trusting the imported bundle. */
  warnings: AssistantImportWarning[]
  /** Sanitized bundle ready for saving when `ok` is true. */
  bundle?: AssistantBundle
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stripPrivateRecursive(
  value: unknown,
  path: string,
  stripped: string[],
): unknown {
  if (Array.isArray(value)) {
    return value.map((item, idx) => stripPrivateRecursive(item, `${path}[${idx}]`, stripped))
  }
  if (!isRecord(value)) {
    return value
  }
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (UNSAFE_OBJECT_KEYS.has(key)) continue
    const nextPath = path ? `${path}.${key}` : key
    if (isPrivateFieldKey(key)) {
      stripped.push(nextPath)
      continue
    }
    out[key] = stripPrivateRecursive(entry, nextPath, stripped)
  }
  return out
}

function stringArrayOrUndefined(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === 'string')
}

function mcpServersOrUndefined(value: unknown): AssistantMcpServerRef[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: AssistantMcpServerRef[] = []
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.name !== 'string' || !entry.name.trim()) continue
    out.push(entry as AssistantMcpServerRef)
  }
  return out
}

/**
 * Return a shareable copy of `bundle` with all private fields removed
 * recursively and all unknown non-private fields preserved for round-trip.
 */
export function exportAssistantBundle(bundle: AssistantBundle): AssistantBundle {
  const stripped: string[] = []
  const cleaned = stripPrivateRecursive(bundle, '', stripped) as Record<string, unknown>
  const version =
    typeof cleaned.version === 'number' && Number.isFinite(cleaned.version) && cleaned.version > 0
      ? cleaned.version
      : ASSISTANT_BUNDLE_VERSION
  cleaned.version = version
  return cleaned as AssistantBundle
}

/**
 * Build the model-facing prompt block for an assistant.
 * Strictly NEVER reads or includes `humanNotes`.
 */
export function buildAssistantPromptBlock(
  assistant: Pick<AssistantBundle, 'name' | 'instructions' | 'skills' | 'mcpServers'>,
): string {
  const sections: string[] = []
  const name = typeof assistant.name === 'string' ? assistant.name.trim() : ''
  const instructions = typeof assistant.instructions === 'string' ? assistant.instructions.trim() : ''

  if (!name && !instructions) return ''

  if (name) {
    sections.push(`Assistant: ${name}`)
  }
  if (instructions) {
    sections.push(instructions)
  }
  if (Array.isArray(assistant.skills)) {
    const skills = assistant.skills.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean)
    if (skills.length > 0) {
      sections.push(`Skills: ${skills.join(', ')}`)
    }
  }
  if (Array.isArray(assistant.mcpServers)) {
    const servers = assistant.mcpServers
      .map((s) => (isRecord(s) && typeof s.name === 'string' ? s.name.trim() : ''))
      .filter(Boolean)
    if (servers.length > 0) {
      sections.push(`MCP servers: ${servers.join(', ')}`)
    }
  }

  return sections.join('\n\n')
}

/**
 * Parse and inspect a raw assistant bundle JSON string as a review gate
 * before trusting or importing it. Strips private fields, preserves unknown
 * non-private fields, and reports exact system prompt, tools/MCP servers,
 * and warnings.
 */
export function previewAssistantImport(rawJson: string): AssistantImportPreview {
  const emptyPreview = (error: string): AssistantImportPreview => ({
    ok: false,
    error,
    systemPrompt: '',
    instructions: '',
    mcpServers: [],
    tools: [],
    skills: [],
    unknownFields: [],
    strippedPrivateFields: [],
    warnings: [],
  })

  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (err) {
    return emptyPreview(err instanceof Error ? `Invalid JSON: ${err.message}` : 'Invalid JSON')
  }

  if (!isRecord(parsed)) {
    return emptyPreview('Assistant bundle must be a JSON object.')
  }

  const strippedPrivateFields: string[] = []
  const cleaned = stripPrivateRecursive(parsed, '', strippedPrivateFields) as Record<string, unknown>

  if (typeof cleaned.name !== 'string' || !cleaned.name.trim()) {
    return emptyPreview('Assistant bundle requires a non-empty string "name".')
  }
  if (typeof cleaned.instructions !== 'string') {
    return emptyPreview('Assistant bundle requires a string "instructions".')
  }

  const warnings: AssistantImportWarning[] = []
  if (strippedPrivateFields.length > 0) {
    warnings.push({
      code: 'private-field-stripped',
      message: `Stripped private field(s): ${strippedPrivateFields.join(', ')}.`,
    })
  }

  const version =
    typeof cleaned.version === 'number' && Number.isFinite(cleaned.version) && cleaned.version > 0
      ? cleaned.version
      : ASSISTANT_BUNDLE_VERSION
  if (cleaned.version !== undefined && cleaned.version !== ASSISTANT_BUNDLE_VERSION) {
    warnings.push({
      code: 'unknown-version',
      field: 'version',
      message: `Bundle version ${String(cleaned.version)} differs from supported version ${ASSISTANT_BUNDLE_VERSION}.`,
    })
  }

  const instructions = cleaned.instructions
  if (!instructions.trim()) {
    warnings.push({
      code: 'empty-instructions',
      field: 'instructions',
      message: 'Assistant instructions are empty.',
    })
  }

  if (typeof cleaned.humanNotes === 'string' && cleaned.humanNotes.trim().length > 0) {
    warnings.push({
      code: 'human-notes-present',
      field: 'humanNotes',
      message: 'humanNotes are kept for operators only and excluded from model prompts.',
    })
  }

  const mcpServers = mcpServersOrUndefined(cleaned.mcpServers) ?? []
  const toolSet = new Set<string>()
  for (const server of mcpServers) {
    if (Array.isArray(server.tools)) {
      for (const tool of server.tools) {
        if (typeof tool === 'string' && tool.trim()) {
          toolSet.add(tool.trim())
        }
      }
    }
    if (Array.isArray(server.command) && server.command.length > 0) {
      warnings.push({
        code: 'local-execution',
        field: `mcpServers.${server.name}`,
        message: `MCP server "${server.name}" specifies a local command and may execute code on your device.`,
      })
    }
  }
  if (mcpServers.length > 0) {
    warnings.push({
      code: 'mcp-server-attached',
      field: 'mcpServers',
      message: `Requests ${mcpServers.length} MCP server(s): ${mcpServers.map((s) => s.name).join(', ')}.`,
    })
  }

  const skills = stringArrayOrUndefined(cleaned.skills) ?? []
  if (skills.length > 0) {
    warnings.push({
      code: 'skills-attached',
      field: 'skills',
      message: `References ${skills.length} skill(s): ${skills.join(', ')}.`,
    })
  }

  const unknownFields = Object.keys(cleaned).filter((key) => !KNOWN_TOP_LEVEL_KEYS.has(key))
  if (unknownFields.length > 0) {
    warnings.push({
      code: 'unknown-field',
      message: `Preserved unknown field(s): ${unknownFields.join(', ')}.`,
    })
  }

  const bundle: AssistantBundle = {
    ...cleaned,
    version,
    name: cleaned.name.trim(),
    instructions,
    ...(mcpServers.length > 0 || cleaned.mcpServers !== undefined ? { mcpServers } : {}),
    ...(skills.length > 0 || cleaned.skills !== undefined ? { skills } : {}),
  }

  const systemPrompt = buildAssistantPromptBlock({
    name: bundle.name,
    instructions: bundle.instructions,
    skills: bundle.skills,
    mcpServers: bundle.mcpServers,
  })

  return {
    ok: true,
    systemPrompt,
    instructions,
    mcpServers,
    tools: [...toolSet],
    skills,
    unknownFields,
    strippedPrivateFields,
    warnings,
    bundle,
  }
}
