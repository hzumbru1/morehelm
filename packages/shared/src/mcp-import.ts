/**
 * Safe parsers & review validators for `.mcpb` bundle manifests and pasted
 * `mcpServers` JSON configs (Slice 44 foundation).
 *
 * Security rules:
 * - Per-entry parsing: one bad `mcpServers` entry never sinks the others.
 * - Secret values in env/headers are redacted in previews — only key names
 *   are kept so a pasted config cannot echo credentials back to logs/UI.
 * - `.mcpb` entry points forbid absolute paths and `..` traversal.
 * - Nothing here ever executes a command or writes to the database.
 */

export interface McpImportWarning {
  code: 'local-execution' | 'secret-redacted' | 'unpinned-package' | 'unknown-field'
  message: string
}

export interface ParsedMcpImportEntry {
  name: string
  type: 'local' | 'remote'
  command?: string
  args?: string[]
  url?: string
  envKeys: string[]
  headerKeys: string[]
  warnings: McpImportWarning[]
}

export interface McpImportError {
  name: string
  message: string
}

export interface McpImportPreviewResult {
  format: 'mcpServers' | 'mcpb'
  entries: ParsedMcpImportEntry[]
  errors: McpImportError[]
  manifest?: {
    name: string
    version: string
    displayName?: string
    description?: string
    serverType: 'node' | 'python' | 'binary'
    entryPoint: string
    userConfigKeys: Array<{ key: string; sensitive: boolean; required: boolean }>
  }
}

const SAFE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const SECRET_KEY_RE = /(secret|token|key|password|passwd|auth|credential)/i
const SHELL_INTERPRETER_RE = /^(?:sh|bash|cmd|powershell|pwsh|zsh)(?:\.exe)?$/i

function commandBasename(cmd: string): string {
  const normalized = cmd.replace(/\\/g, '/').trim()
  const parts = normalized.split('/')
  return parts[parts.length - 1] ?? normalized
}

const INLINE_URL_RE = /https?:\/\/[^\s"'<>]+/gi

function sanitizeUrlsInArg(arg: string): { value: string; redacted: boolean } {
  let redacted = false
  const value = arg.replace(INLINE_URL_RE, (rawUrl) => {
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      return rawUrl
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return rawUrl
    const hasCreds = Boolean(parsed.username || parsed.password)
    const hasSearch = parsed.search.length > 0
    const hasHash = parsed.hash.length > 0
    if (!hasCreds && !hasSearch && !hasHash) return rawUrl
    redacted = true
    parsed.username = ''
    parsed.password = ''
    parsed.search = ''
    parsed.hash = ''
    if (hasCreds) {
      return `${parsed.protocol}//[REDACTED]@${parsed.host}${parsed.pathname}`
    }
    return parsed.toString()
  })
  return { value, redacted }
}

/**
 * Redact secret-looking CLI argument values in previews:
 * - `--flag=value` / `api_key=value`
 * - `--flag value` / `-flag value`
 * - inline `http(s)://` URLs with embedded credentials, query params, or fragments
 */
function redactSecretArgs(rawArgs: string[]): { args: string[]; redacted: boolean } {
  const args: string[] = []
  let redacted = false
  for (let i = 0; i < rawArgs.length; i++) {
    const rawArg = rawArgs[i]!
    const urlSanitized = sanitizeUrlsInArg(rawArg)
    if (urlSanitized.redacted) {
      redacted = true
    }
    const arg = urlSanitized.value
    const eqIdx = arg.indexOf('=')
    if (eqIdx > 0) {
      const keyPart = arg.slice(0, eqIdx)
      const valPart = arg.slice(eqIdx + 1)
      if (SECRET_KEY_RE.test(keyPart) && valPart.length > 0) {
        args.push(`${keyPart}=[REDACTED]`)
        redacted = true
        continue
      }
    }
    if (/^--?[a-zA-Z0-9_-]+$/.test(arg) && SECRET_KEY_RE.test(arg) && i + 1 < rawArgs.length) {
      args.push(arg)
      args.push('[REDACTED]')
      redacted = true
      i += 1
      continue
    }
    args.push(arg)
  }
  return { args, redacted }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isSafeRelativePath(p: string): boolean {
  const trimmed = p.trim()
  if (!trimmed || trimmed.includes('\0')) return false
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-zA-Z]:/.test(trimmed)) {
    return false
  }
  const parts = trimmed.split(/[/\\]+/)
  return parts.every((part) => part !== '..' && part !== '.')
}

/**
 * Parse pasted `mcpServers` JSON per entry so one bad entry never sinks the batch.
 */
export function parseMcpServersJson(rawJson: string): McpImportPreviewResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (err) {
    return {
      format: 'mcpServers',
      entries: [],
      errors: [{ name: '(document)', message: err instanceof Error ? err.message : 'invalid JSON' }],
    }
  }

  if (!isRecord(parsed)) {
    return {
      format: 'mcpServers',
      entries: [],
      errors: [{ name: '(document)', message: 'expected a JSON object containing mcpServers' }],
    }
  }

  const container = isRecord(parsed.mcpServers) ? parsed.mcpServers : parsed
  const entries: ParsedMcpImportEntry[] = []
  const errors: McpImportError[] = []

  for (const [rawName, rawDef] of Object.entries(container)) {
    const name = rawName.trim()
    if (!SAFE_NAME_RE.test(name)) {
      errors.push({ name: rawName, message: 'invalid server name (use letters, digits, ., _, -)' })
      continue
    }
    if (!isRecord(rawDef)) {
      errors.push({ name, message: 'server entry must be a JSON object' })
      continue
    }

    const warnings: McpImportWarning[] = []
    const envKeys = isRecord(rawDef.env) ? Object.keys(rawDef.env) : []
    const headerKeys = isRecord(rawDef.headers) ? Object.keys(rawDef.headers) : []
    if (envKeys.some((k) => SECRET_KEY_RE.test(k)) || headerKeys.some((k) => SECRET_KEY_RE.test(k))) {
      warnings.push({
        code: 'secret-redacted',
        message: 'Credential/secret values are redacted during preview and must be entered per user.',
      })
    }

    if (typeof rawDef.url === 'string' && rawDef.url.trim().length > 0) {
      let url: URL
      try {
        url = new URL(rawDef.url.trim())
      } catch {
        errors.push({ name, message: 'invalid URL' })
        continue
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        errors.push({ name, message: 'remote MCP URL must use http:// or https://' })
        continue
      }
      if (url.username || url.password) {
        errors.push({ name, message: 'remote MCP URL must not contain embedded credentials' })
        continue
      }
      if (url.search.length > 0) {
        const hasSecretParam = Array.from(url.searchParams.keys()).some((k) => SECRET_KEY_RE.test(k))
        url.search = ''
        if (!warnings.some((w) => w.code === 'secret-redacted')) {
          warnings.push({
            code: 'secret-redacted',
            message: hasSecretParam
              ? 'Query string parameters were stripped from the remote URL preview; configure credentials per user.'
              : 'Query string parameters were stripped from the remote URL preview.',
          })
        }
      }
      if (url.hash.length > 0) {
        url.hash = ''
        if (!warnings.some((w) => w.code === 'secret-redacted')) {
          warnings.push({
            code: 'secret-redacted',
            message: 'URL fragment was stripped from the remote URL preview.',
          })
        }
      }
      entries.push({
        name,
        type: 'remote',
        url: url.toString().replace(/\/+$/, ''),
        envKeys,
        headerKeys,
        warnings,
      })
      continue
    }

    if (typeof rawDef.command === 'string' && rawDef.command.trim().length > 0) {
      const command = rawDef.command.trim()
      const rawArgs = Array.isArray(rawDef.args)
        ? rawDef.args.filter((a): a is string => typeof a === 'string')
        : []
      const { args, redacted } = redactSecretArgs(rawArgs)
      if (redacted && !warnings.some((w) => w.code === 'secret-redacted')) {
        warnings.push({
          code: 'secret-redacted',
          message: 'Secret-looking argument values were redacted during preview and must be entered per user.',
        })
      }
      warnings.push({
        code: 'local-execution',
        message: `Runs local command "${command}" on the device when approved.`,
      })
      if (command === 'npx' && args.some((a) => !a.includes('@') || a.endsWith('@latest'))) {
        warnings.push({
          code: 'unpinned-package',
          message: 'Unpinned npm package detected; prefer an exact version pin.',
        })
      }
      entries.push({
        name,
        type: 'local',
        command,
        args,
        envKeys,
        headerKeys,
        warnings,
      })
      continue
    }

    errors.push({ name, message: 'entry must specify either a valid "url" or "command"' })
  }

  return { format: 'mcpServers', entries, errors }
}

/**
 * Validate an `.mcpb` bundle manifest JSON (`manifest.json`).
 * Never executes the bundle; rejects path traversal and redacts secret values.
 */
export function parseMcpbManifest(rawJson: string): McpImportPreviewResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch (err) {
    return {
      format: 'mcpb',
      entries: [],
      errors: [{ name: '(manifest)', message: err instanceof Error ? err.message : 'invalid JSON' }],
    }
  }

  if (!isRecord(parsed)) {
    return {
      format: 'mcpb',
      entries: [],
      errors: [{ name: '(manifest)', message: 'manifest must be a JSON object' }],
    }
  }

  const errors: McpImportError[] = []
  const name = typeof parsed.name === 'string' ? parsed.name.trim() : ''
  const version = typeof parsed.version === 'string' ? parsed.version.trim() : ''
  if (!SAFE_NAME_RE.test(name)) {
    errors.push({ name: name || '(manifest)', message: 'manifest.name is missing or invalid' })
  }
  if (!version) {
    errors.push({ name: name || '(manifest)', message: 'manifest.version is required' })
  }

  const server = isRecord(parsed.server) ? parsed.server : null
  const serverTypeRaw = server?.type
  const serverType =
    serverTypeRaw === 'node' || serverTypeRaw === 'python' || serverTypeRaw === 'binary'
      ? serverTypeRaw
      : null
  const entryPoint = typeof server?.entry_point === 'string' ? server.entry_point.trim() : ''
  if (!serverType) {
    errors.push({ name: name || '(manifest)', message: 'server.type must be node, python, or binary' })
  }
  if (!entryPoint || !isSafeRelativePath(entryPoint)) {
    errors.push({
      name: name || '(manifest)',
      message: 'server.entry_point must be a safe relative path (no absolute paths or "..")',
    })
  }

  const mcpConfig = isRecord(server?.mcp_config) ? server.mcp_config : null
  const command = typeof mcpConfig?.command === 'string' ? mcpConfig.command.trim() : undefined
  const rawArgs = Array.isArray(mcpConfig?.args)
    ? mcpConfig.args.filter((a): a is string => typeof a === 'string')
    : []
  const { args, redacted: argsRedacted } = redactSecretArgs(rawArgs)
  const envKeys = isRecord(mcpConfig?.env) ? Object.keys(mcpConfig.env) : []

  const userConfigKeys: Array<{ key: string; sensitive: boolean; required: boolean }> = []
  if (isRecord(parsed.user_config)) {
    for (const [key, def] of Object.entries(parsed.user_config)) {
      const defRec = isRecord(def) ? def : {}
      userConfigKeys.push({
        key,
        sensitive: Boolean(defRec.sensitive) || SECRET_KEY_RE.test(key),
        required: Boolean(defRec.required),
      })
    }
  }

  if (errors.length > 0 || !serverType) {
    return { format: 'mcpb', entries: [], errors }
  }

  const warnings: McpImportWarning[] = [
    {
      code: 'local-execution',
      message: `Bundle runs ${serverType} code ("${entryPoint}") locally on the device after review.`,
    },
  ]
  if (command) {
    if (SHELL_INTERPRETER_RE.test(commandBasename(command))) {
      warnings.push({
        code: 'local-execution',
        message: `Bundle mcp_config.command "${command}" invokes a shell/interpreter; review carefully before enabling.`,
      })
    }
    const normalizedEntry = entryPoint.replace(/\\/g, '/').replace(/^\.\//, '')
    const referencesEntryPoint =
      command.replace(/\\/g, '/').includes(normalizedEntry) ||
      rawArgs.some((a) => a.replace(/\\/g, '/').includes(normalizedEntry))
    if (!referencesEntryPoint) {
      warnings.push({
        code: 'local-execution',
        message: `Bundle mcp_config.command "${command}" does not reference the validated entry_point "${entryPoint}".`,
      })
    }
  }
  if (
    argsRedacted ||
    envKeys.some((k) => SECRET_KEY_RE.test(k)) ||
    userConfigKeys.some((u) => u.sensitive)
  ) {
    warnings.push({
      code: 'secret-redacted',
      message: 'Bundle requests sensitive user_config/env/arg values; they are entered per user after review.',
    })
  }

  return {
    format: 'mcpb',
    entries: [
      {
        name,
        type: 'local',
        command: command || serverType,
        args,
        envKeys,
        headerKeys: [],
        warnings,
      },
    ],
    errors: [],
    manifest: {
      name,
      version,
      ...(typeof parsed.display_name === 'string'
        ? { displayName: parsed.display_name.slice(0, 128) }
        : {}),
      ...(typeof parsed.description === 'string'
        ? { description: parsed.description.slice(0, 512) }
        : {}),
      serverType,
      entryPoint,
      userConfigKeys,
    },
  }
}
