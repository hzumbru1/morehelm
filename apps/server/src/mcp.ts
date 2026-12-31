/**
 * Hub-side MCP server definitions (Settings → Providers).
 *
 * An MCP server is an org-scoped definition the hub can deliver to a
 * device's OpenCode config (`mcp.servers.<name>`, see
 * `src/device/mcp.ts`). The command (local) or URL (remote) is not a secret
 * and is stored in the clear so the list can show it. The environment
 * variables (local) and headers (remote) may carry tokens, so they are
 * sealed with AES-256-GCM under `INSTANCE_SECRET_KEY` exactly like provider
 * credentials (see `settings.ts`): the API is write-only for those maps —
 * the list reports only whether any are stored, never a value — and they are
 * only ever decrypted in memory, to be delivered to a remote device through
 * the device files API. A server the device user configured by hand is never
 * touched (see `src/device/mcp.ts` ownership rules).
 *
 * A definition's `enabled` flag is org-wide: delivering pushes the current
 * flag to the device (`disabled: true` in the device entry when off, key
 * omitted when on). Deleting a definition does not undeliver it from
 * devices — remove it per device first, exactly as with provider
 * credentials; the delivery rows survive so the Providers tab can still
 * offer Remove.
 */
import { createHash, createHmac } from 'node:crypto'
import type { McpServer as AcpMcpServer } from '@agentclientprotocol/sdk'
import type { McpHostingMode, McpSandboxMode, McpUserConfigField } from '@morehelm/shared'
import type { Db } from './db.js'
import { nowIso } from './db.js'
import {
  SECRET_CIPHERTEXT_VERSION,
  SECRET_CIPHERTEXT_VERSION_AAD,
  decryptInstanceSecret,
  encryptInstanceSecret,
  InstanceSecretKeyMissingError,
  resolveInstanceSecretKey,
  sealedSecretVersion,
} from './settings.js'
import type { McpServerConfig } from './device/mcp.js'
import { validateOutboundUrl, type DnsLookupFn } from './ssrf.js'
import { BadRequestError } from './tenancy.js'
import { MCP_TARGET_HASH_DOMAIN } from './legacy-names.js'

export type { DnsLookupFn }

/**
 * Instance-level opt-in required to inject org-defined `local` (stdio) MCP
 * servers into hub-local OpenCode runs. Off by default: org admins are not
 * instance admins, and hub-local stdio MCP commands execute on the hub host.
 */
export const ALLOW_HUB_LOCAL_ORG_MCP_ENV = 'MOREHELM_ALLOW_HUB_LOCAL_ORG_MCP'

/** True only when the hub explicitly opted in to hub-local org stdio MCP injection. */
export function isHubLocalOrgMcpAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[ALLOW_HUB_LOCAL_ORG_MCP_ENV] === '1'
}

/** Secret column name for AAD binding (prevents cross-column swaps within a row). */
export type McpSecretField = 'environment' | 'headers'

/** Row identity for an org `mcp_servers` sealed map (AAD-bound in v2). */
export interface OrgMcpServerAadIdentity {
  orgId: string
  name: string
  field: McpSecretField
}

/** Row identity for a per-user `user_mcp_credentials` sealed map (AAD-bound in v2). */
export interface UserMcpCredentialAadIdentity {
  orgId: string
  userId: string
  serverName: string
  field: McpSecretField
}

/** Canonical GCM AAD binding an org MCP server secret map to its row and column. */
export function orgMcpServerAad(identity: OrgMcpServerAadIdentity): string {
  return `org-mcp-server:${JSON.stringify([identity.orgId, identity.name, identity.field])}`
}

/** Canonical GCM AAD binding a per-user MCP credential map to its row and column. */
export function userMcpCredentialAad(identity: UserMcpCredentialAadIdentity): string {
  return `user-mcp-credential:${JSON.stringify([
    identity.orgId,
    identity.userId,
    identity.serverName,
    identity.field,
  ])}`
}

/**
 * Canonical hash of everything about an MCP server that decides what
 * actually runs or answers: `type`, `command`, `url`, and the org
 * `environment` / `headers` maps (#43). The environment belongs in the
 * consent boundary even though members never see it — an admin who adds
 * a package-registry or runtime entry to a familiar `npx` command has
 * changed the code that loads, and personal credentials pinned to the
 * old definition (`user_mcp_credentials.definition_sha256`) and chat
 * opt-ins pinned to it (see {@link McpServerConsent}) must both stop
 * applying.
 *
 * The digest is an HMAC under `INSTANCE_SECRET_KEY` whenever a key is
 * configured, because the maps can hold low-entropy secrets and the
 * stored hash must not become an offline guessing target for them. With
 * no key there can be no sealed map either, so a plain SHA-256 over the
 * (public) remainder is fine; a non-empty map without a key throws
 * instead of hashing a secret in the clear. Configuring a key later
 * changes every hash, which suspends opt-ins once — annoying, but the
 * safe direction. Map order never matters: entries are sorted first.
 */
export function mcpServerTargetHash(
  target: {
    type: string
    command: string[] | null
    url: string | null
    environment: Record<string, string>
    headers: Record<string, string>
    bundleSha256?: string | null
  },
  env: NodeJS.ProcessEnv = process.env,
): string {
  const tuple: unknown[] = [
    MCP_TARGET_HASH_DOMAIN,
    target.type,
    target.command ?? null,
    target.url ?? null,
    Object.entries(target.environment).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    Object.entries(target.headers).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  ]
  if (typeof target.bundleSha256 === 'string' && target.bundleSha256.length > 0) {
    tuple.push(target.bundleSha256)
  }
  const canonical = JSON.stringify(tuple)
  const key = resolveInstanceSecretKey(env)
  if (key) return createHmac('sha256', key).update(canonical, 'utf8').digest('hex')
  if (Object.keys(target.environment).length > 0 || Object.keys(target.headers).length > 0) {
    throw new InstanceSecretKeyMissingError(MCP_SECRETS_KEY_MISSING_MESSAGE)
  }
  return createHash('sha256').update(canonical, 'utf8').digest('hex')
}

/**
 * One member's opt-in to one org MCP server, bound to the execution
 * target they opted into (#42) — never to the name alone. Conversations
 * store these in `enabled_mcp_servers_json`; chat attaches a server
 * only while its current {@link mcpServerTargetHash} still matches, so
 * an admin repointing the name (or deleting and recreating it, or
 * editing the row directly) suspends the opt-in until the member
 * chooses the new target themselves. Pre-fix rows stored bare names;
 * the parser drops those, which invalidates legacy opt-ins once rather
 * than guessing what target they meant.
 */
export interface McpServerConsent {
  name: string
  targetSha256: string
  /**
   * A tombstone, not a consent: the member once opted into
   * `targetSha256`, an admin then changed or deleted the target, and
   * the record stays so the hub can tell "this was switched off under
   * the member" apart from "the member never chose this". Deleting
   * the record outright is what let a stale tab re-consent by
   * accident — it still showed the server on, an unrelated toggle
   * sent the whole list back, and the missing name read as newly
   * chosen, binding whatever collector the name now points at.
   * Tombstones attach nothing, read as off in the API, and clear only
   * on a deliberate choice: the toggle delta that names this server,
   * or a list write that first leaves it out and later puts it back.
   */
  suspended?: true
}

/**
 * Parse `enabled_mcp_servers_json` back into consents. Null (no stored
 * choice) and corrupt JSON read as null; a stored array keeps only
 * well-formed `{ name, targetSha256 }` entries, so legacy bare names
 * and tampered shapes grant nothing.
 */
export function parseStoredMcpConsents(
  json: string | null | undefined,
): McpServerConsent[] | null {
  if (!json) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(json) as unknown
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null
  const consents: McpServerConsent[] = []
  const seen = new Set<string>()
  for (const item of parsed) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) continue
    const { name, targetSha256, suspended } = item as Record<string, unknown>
    if (typeof name !== 'string' || !isMcpServerName(name) || seen.has(name)) continue
    if (typeof targetSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(targetSha256)) continue
    seen.add(name)
    consents.push({ name, targetSha256, ...(suspended === true ? { suspended: true as const } : {}) })
  }
  return consents
}

/** Longest accepted MCP server name. */
export const MAX_MCP_SERVER_NAME_LENGTH = 64
/** Most command words accepted for a local server. */
export const MAX_MCP_COMMAND_ITEMS = 32
/** Longest accepted single command word. */
export const MAX_MCP_COMMAND_ITEM_LENGTH = 512
/** Longest accepted remote server URL. */
export const MAX_MCP_URL_LENGTH = 2048
/** Most entries accepted in one environment/headers map. */
export const MAX_MCP_MAP_ENTRIES = 64
/** Longest accepted environment variable / header name. */
export const MAX_MCP_MAP_KEY_LENGTH = 128
/** Longest accepted environment variable / header value. */
export const MAX_MCP_MAP_VALUE_LENGTH = 4096
/** Longest accepted sealed environment/headers JSON (keeps one row small). */
export const MAX_MCP_SEALED_JSON_LENGTH = 8192

/** 503 message for an MCP-server write without a usable instance key. */
export const MCP_SECRETS_KEY_MISSING_MESSAGE =
  'INSTANCE_SECRET_KEY is not configured (32 bytes as hex or base64), so the MCP server secrets cannot be stored; set it and retry'

/** MCP server name shape: lowercase letters, digits, dashes, starting alnum (same as provider ids). */
export function isMcpServerName(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_MCP_SERVER_NAME_LENGTH &&
    /^[a-z0-9][a-z0-9-]*$/.test(value)
  )
}

/** A stored `mcp_servers` row (sealed maps included; never returned). */
export interface McpServerRow {
  org_id: string
  name: string
  type: string
  command_json: string | null
  url: string | null
  environment_ciphertext: string | null
  headers_ciphertext: string | null
  enabled: number
  user_config_json?: string | null
  device_scope?: string | null
  hosting_mode?: string | null
  sandbox_mode?: string | null
  /** Optional joined `mcp_server_bundles.sha256` for target-hash & consent binding. */
  bundle_sha256?: string | null
  created_at: string
  updated_at: string
}

/** Stored metadata for an uploaded `.mcpb` archive in `mcp_server_bundles`. */
export interface McpServerBundleMetaRow {
  org_id: string
  server_name: string
  sha256: string
  size_bytes: number
  filename: string
  created_at: string
  updated_at: string
}

/** Full `mcp_server_bundles` row including binary `archive_data`. */
export interface McpServerBundleRow extends McpServerBundleMetaRow {
  archive_data: unknown
}

/** Convert a Postgres/PGlite BYTEA column value to a Node `Buffer`. */
export function toMcpBundleBuffer(raw: unknown): Buffer {
  if (Buffer.isBuffer(raw)) return raw
  if (raw instanceof Uint8Array) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
  if (typeof raw === 'string' && raw.startsWith('\\x')) {
    return Buffer.from(raw.slice(2), 'hex')
  }
  throw new Error('unexpected binary representation for mcp_server_bundles.archive_data')
}

export const MAX_MCP_USER_CONFIG_FIELDS = 32
export const MAX_MCP_USER_CONFIG_JSON_BYTES = 16_384
const FORBIDDEN_JS_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export interface StoredMcpUserConfigMetadata {
  displayName?: string
  description?: string
  userConfig?: McpUserConfigField[]
}

/**
 * Validate and normalize an array of declared per-user config fields
 * (e.g. from an `.mcpb` bundle's `user_config`). Rejects dangerous env keys
 * for local servers and forbidden hop-by-hop headers for remote servers.
 */
export function parseMcpUserConfigFields(
  value: unknown,
  serverType: 'local' | 'remote',
): { ok: true; fields: McpUserConfigField[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) {
    return { ok: false, error: 'userConfig must be an array of field definitions' }
  }
  if (value.length > MAX_MCP_USER_CONFIG_FIELDS) {
    return { ok: false, error: `userConfig cannot exceed ${MAX_MCP_USER_CONFIG_FIELDS} fields` }
  }
  const fields: McpUserConfigField[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: 'each userConfig entry must be an object' }
    }
    const rec = item as Record<string, unknown>
    const key = typeof rec.key === 'string' ? rec.key.trim() : ''
    if (!key || FORBIDDEN_JS_OBJECT_KEYS.has(key) || !isMcpMapKey(key)) {
      return { ok: false, error: `invalid userConfig key "${String(rec.key ?? '')}"` }
    }
    if (seen.has(key)) {
      return { ok: false, error: `duplicate userConfig key "${key}"` }
    }
    seen.add(key)
    const rawTarget =
      typeof rec.targetKey === 'string' && rec.targetKey.trim().length > 0
        ? rec.targetKey.trim()
        : key
    if (FORBIDDEN_JS_OBJECT_KEYS.has(rawTarget) || !isMcpMapKey(rawTarget)) {
      return { ok: false, error: `invalid userConfig targetKey "${rawTarget}"` }
    }
    if (serverType === 'local' && isForbiddenUserMcpEnvKey(rawTarget)) {
      return {
        ok: false,
        error: `userConfig environment variable "${rawTarget}" is not allowed`,
      }
    }
    if (serverType === 'remote' && isForbiddenMcpHeader(rawTarget)) {
      return {
        ok: false,
        error: `userConfig header "${rawTarget}" is not allowed`,
      }
    }
    const rawLabel =
      typeof rec.label === 'string' && rec.label.trim().length > 0 ? rec.label.trim() : key
    if (rawLabel.length > 128 || /[\x00-\x1f\x7f]/.test(rawLabel)) {
      return { ok: false, error: `invalid userConfig label for "${key}"` }
    }
    let description: string | undefined
    if (rec.description !== undefined && rec.description !== null) {
      if (typeof rec.description !== 'string' || rec.description.includes('\0')) {
        return { ok: false, error: `invalid userConfig description for "${key}"` }
      }
      const trimmed = rec.description.trim().slice(0, 512)
      if (trimmed.length > 0) description = trimmed
    }
    fields.push({
      key,
      targetKey: rawTarget,
      label: rawLabel,
      ...(description ? { description } : {}),
      sensitive: Boolean(rec.sensitive),
      required: Boolean(rec.required),
    })
  }
  return { ok: true, fields }
}

/** Serialize validated non-secret extension metadata for `mcp_servers.user_config_json`. */
export function serializeMcpUserConfigMetadata(
  meta: StoredMcpUserConfigMetadata,
): string | null {
  const displayName = meta.displayName?.trim().slice(0, 128) || undefined
  const description = meta.description?.trim().slice(0, 512) || undefined
  const fields = meta.userConfig && meta.userConfig.length > 0 ? meta.userConfig : undefined
  if (!displayName && !description && !fields) return null
  const json = JSON.stringify({
    ...(displayName ? { displayName } : {}),
    ...(description ? { description } : {}),
    ...(fields ? { fields } : {}),
  })
  if (Buffer.byteLength(json, 'utf8') > MAX_MCP_USER_CONFIG_JSON_BYTES) {
    throw new BadRequestError('userConfig metadata exceeds maximum size')
  }
  return json
}

/** Parse stored `mcp_servers.user_config_json` safely without throwing. */
export function parseStoredMcpUserConfigMetadata(
  raw: string | null | undefined,
  serverType: 'local' | 'remote',
): StoredMcpUserConfigMetadata {
  if (!raw) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return {}
  }
  if (Array.isArray(parsed)) {
    const res = parseMcpUserConfigFields(parsed, serverType)
    return res.ok && res.fields.length > 0 ? { userConfig: res.fields } : {}
  }
  if (!parsed || typeof parsed !== 'object') return {}
  const rec = parsed as Record<string, unknown>
  const out: StoredMcpUserConfigMetadata = {}
  if (typeof rec.displayName === 'string' && rec.displayName.trim().length > 0) {
    out.displayName = rec.displayName.trim().slice(0, 128)
  }
  if (typeof rec.description === 'string' && rec.description.trim().length > 0) {
    out.description = rec.description.trim().slice(0, 512)
  }
  if (Array.isArray(rec.fields)) {
    const res = parseMcpUserConfigFields(rec.fields, serverType)
    if (res.ok && res.fields.length > 0) out.userConfig = res.fields
  }
  return out
}

/** A stored `device_mcp_servers` row (no secrets — only the delivered entry's hash). */
export interface DeviceMcpServerRow {
  org_id: string
  device_id: string
  name: string
  type: string
  config_sha256: string
  enabled: number
  has_personal_credentials?: number
  credentials_stale?: number
  credentials_stale_reason?: string | null
  credentials_stale_kind?: string | null
  delivered_at: string
  updated_at: string
}

/** A per-user sealed MCP credential override (`user_mcp_credentials`, schema v33/v40). */
export interface UserMcpCredentialRow {
  org_id: string
  user_id: string
  server_name: string
  environment_ciphertext: string | null
  headers_ciphertext: string | null
  definition_sha256?: string | null
  updated_at: string
}

/** A hub MCP server definition with its secret maps opened (in memory only). */
export interface McpServerDefinition {
  name: string
  type: 'local' | 'remote'
  command: string[] | null
  url: string | null
  environment: Record<string, string>
  headers: Record<string, string>
  enabled: boolean
  /** Execution location for local stdio servers ('device' or 'hub'). */
  hostingMode?: McpHostingMode
  /** Sandbox isolation for hub-hosted stdio servers ('process' or 'docker'). */
  sandboxMode?: McpSandboxMode
  /** Device permit policy ('all' or 'selected'). */
  deviceScope?: 'all' | 'selected'
  /** SHA-256 of the attached `.mcpb` bundle (local servers only), bound into target hashes. */
  bundleSha256?: string | null
}

/**
 * Validate a local server's command: a non-empty array of non-empty words.
 * Returns the command, or null when the shape is wrong.
 */
export function parseMcpCommand(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MCP_COMMAND_ITEMS) {
    return null
  }
  for (const word of value) {
    if (
      typeof word !== 'string' ||
      word.length === 0 ||
      word.length > MAX_MCP_COMMAND_ITEM_LENGTH ||
      /[\s\x00-\x1f\x7f]/.test(word)
    ) {
      return null
    }
  }
  return [...value]
}

/**
 * Validate a remote server's URL: an `http:` or `https:` URL within the
 * length cap, with no embedded `user:pass@` credentials (which would leak in
 * plaintext through `GET /api/mcp/servers`). Returns the URL, or null when invalid.
 */
export function parseMcpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const url = value.trim()
  if (url.length === 0 || url.length > MAX_MCP_URL_LENGTH) return null
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (parsed.username.length > 0 || parsed.password.length > 0) return null
  } catch {
    return null
  }
  return url
}

/** Map-key shape (environment variable / header name): no whitespace, control characters, `=` or `:`. */
export function isMcpMapKey(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_MCP_MAP_KEY_LENGTH &&
    /^[^\s\x00-\x1f\x7f=:]+$/.test(value)
  )
}

export type McpStringMapKind = 'environment' | 'headers'

/** Hop-by-hop and framing headers that MCP configs/credentials must never set. */
export const FORBIDDEN_MCP_HEADERS: ReadonlySet<string> = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
  'te',
  'trailer',
])

export function isForbiddenMcpHeader(name: string): boolean {
  return FORBIDDEN_MCP_HEADERS.has(name.toLowerCase())
}

export function findForbiddenMcpHeader(map: Record<string, string>): string | null {
  for (const key of Object.keys(map)) {
    if (isForbiddenMcpHeader(key)) return key
  }
  return null
}

/**
 * Dangerous process-loader / interpreter / shell / exec-hijack environment
 * variables disallowed in per-user MCP credential overrides (defense-in-depth
 * while preserving legitimate API-key overrides like `GITHUB_TOKEN`).
 */
const FORBIDDEN_USER_MCP_ENV_KEYS: ReadonlySet<string> = new Set([
  'PATH',
  'PATHEXT',
  'IFS',
  'ENV',
  'BASH_ENV',
  'CDPATH',
  'SHELL',
  'SHELLOPTS',
  'PS4',
  'PROMPT_COMMAND',
  'ZDOTDIR',
  'FPATH',
  'NODE_OPTIONS',
  'NODE_PATH',
  'NODE_V8_COVERAGE',
  'NODE_REPL_EXTERNAL_MODULE',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'PYTHONHOME',
  'PYTHONUSERBASE',
  'PYTHONBREAKPOINT',
  'RUBYOPT',
  'RUBYLIB',
  'PERL5OPT',
  'PERL5LIB',
  'PERLLIB',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
  'JDK_JAVA_OPTIONS',
  'CLASSPATH',
  'DOTNET_STARTUP_HOOKS',
  'CORECLR_PROFILER',
  'CORECLR_PROFILER_PATH',
  'COR_PROFILER',
  'COR_PROFILER_PATH',
  'ELECTRON_RUN_AS_NODE',
  'GCONV_PATH',
  'GETCONF_DIR',
  'HOSTALIASES',
  'LOCALDOMAIN',
  'LOCPATH',
  'MALLOC_TRACE',
  'NIS_PATH',
  'NLSPATH',
  'RESOLV_HOST_CONF',
  'RES_OPTIONS',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_PROXY_COMMAND',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_CONFIG',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'NPM_CONFIG_SCRIPT_SHELL',
  'NPM_CONFIG_USERCONFIG',
  'NPM_CONFIG_GLOBALCONFIG',
  'NPM_CONFIG_REGISTRY',
  'YARN_RC_FILENAME',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_CONFIG_DIR',
  'COMSPEC',
  'WINDIR',
  'SYSTEMROOT',
])

const FORBIDDEN_USER_MCP_ENV_PREFIXES = [
  'LD_',
  'DYLD_',
  'BASH_FUNC_',
  'GIT_CONFIG_KEY_',
  'GIT_CONFIG_VALUE_',
] as const

export function isForbiddenUserMcpEnvKey(key: string): boolean {
  const upper = key.toUpperCase()
  if (FORBIDDEN_USER_MCP_ENV_KEYS.has(upper)) return true
  return FORBIDDEN_USER_MCP_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
}

export function findForbiddenUserMcpEnvKey(map: Record<string, string>): string | null {
  for (const key of Object.keys(map)) {
    if (isForbiddenUserMcpEnvKey(key)) return key
  }
  return null
}

/**
 * Validate an environment/headers map: a string-to-string record within the
 * entry and value caps. Value validation splits by kind:
 *   - `'environment'` bans NUL (`\0`), preserving multiline PEM keys.
 *   - `'headers'` bans all ASCII control characters (`[\x00-\x1f\x7f]`),
 *     preventing CRLF/header-injection payloads.
 * Returns the map, or null when the shape is wrong.
 */
export function parseMcpStringMap(
  value: unknown,
  kind: McpStringMapKind = 'environment',
): Record<string, string> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > MAX_MCP_MAP_ENTRIES) return null
  const cleanEntries: Array<[string, string]> = []
  for (const [key, entry] of entries) {
    if (FORBIDDEN_JS_OBJECT_KEYS.has(key) || !isMcpMapKey(key)) return null
    if (typeof entry !== 'string' || entry.length > MAX_MCP_MAP_VALUE_LENGTH) return null
    if (kind === 'headers') {
      if (/[\x00-\x1f\x7f]/.test(entry)) return null
    } else {
      if (entry.includes('\0')) return null
    }
    cleanEntries.push([key, entry])
  }
  return Object.fromEntries(cleanEntries)
}

/**
 * Seal one secret-bearing map (environment or headers). Null when the map is
 * empty (nothing to seal). When `aad` is supplied, the ciphertext is sealed in
 * the v2 AAD-bound format so it can only open for that row/column identity.
 */
export function sealMcpServerMap(
  map: Record<string, string>,
  aad?: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (Object.keys(map).length === 0) return null
  const key = resolveInstanceSecretKey(env)
  if (!key) throw new InstanceSecretKeyMissingError(MCP_SECRETS_KEY_MISSING_MESSAGE)
  return encryptInstanceSecret(JSON.stringify(map), key, aad)
}

/**
 * Open a stored secret-bearing map.
 *
 * Returns `{}` for a null ciphertext (empty map) and null when the key is
 * missing/invalid or the ciphertext cannot be authenticated (rotated key,
 * tampered or transplanted row), so callers can fail the delivery instead of
 * delivering a server with its secrets silently dropped.
 *
 * A bound (`v2`) ciphertext opens only when `aad` matches the identity it was
 * sealed for; a legacy unbound (`v1`) ciphertext still opens for backwards
 * compatibility and is lazily upgraded to `v2` on load.
 */
export function openMcpServerMap(
  ciphertext: string | null,
  aad?: string,
  env: NodeJS.ProcessEnv = process.env,
  kind: McpStringMapKind = 'environment',
): Record<string, string> | null {
  if (ciphertext === null) return {}
  const key = resolveInstanceSecretKey(env)
  if (!key) return null
  try {
    let plaintext: string
    if (sealedSecretVersion(ciphertext) === SECRET_CIPHERTEXT_VERSION_AAD) {
      if (aad === undefined) return null
      plaintext = decryptInstanceSecret(ciphertext, key, aad)
    } else {
      plaintext = decryptInstanceSecret(ciphertext, key)
    }
    const parsed: unknown = JSON.parse(plaintext)
    return parseMcpStringMap(parsed, kind)
  } catch {
    return null
  }
}

/**
 * Open a stored definition's secret maps into a definition. Returns null
 * when either sealed map cannot be decrypted — the caller fails the
 * delivery (502) rather than delivering a server with secrets dropped.
 */
export function openMcpServerDefinition(
  row: McpServerRow,
  env: NodeJS.ProcessEnv = process.env,
): McpServerDefinition | null {
  const environment = openMcpServerMap(
    row.environment_ciphertext,
    orgMcpServerAad({ orgId: row.org_id, name: row.name, field: 'environment' }),
    env,
    'environment',
  )
  const headers = openMcpServerMap(
    row.headers_ciphertext,
    orgMcpServerAad({ orgId: row.org_id, name: row.name, field: 'headers' }),
    env,
    'headers',
  )
  if (environment === null || headers === null) return null
  if (row.type !== 'local' && row.type !== 'remote') return null
  let command: string[] | null = null
  if (row.command_json !== null) {
    try {
      command = parseMcpCommand(JSON.parse(row.command_json) as unknown)
    } catch {
      command = null
    }
    if (row.type === 'local' && command === null) return null
  }
  const bundleSha256 =
    row.type === 'local' && typeof row.bundle_sha256 === 'string' && row.bundle_sha256.length > 0
      ? row.bundle_sha256
      : null
  const hostingMode: McpHostingMode =
    row.type === 'local' && row.hosting_mode === 'hub' ? 'hub' : 'device'
  const sandboxMode: McpSandboxMode =
    hostingMode === 'hub' && row.sandbox_mode === 'docker' ? 'docker' : 'process'
  return {
    name: row.name,
    type: row.type,
    command,
    url: row.url,
    environment,
    headers,
    enabled: row.enabled === 1,
    hostingMode,
    sandboxMode,
    deviceScope: row.device_scope === 'selected' ? 'selected' : 'all',
    ...(bundleSha256 ? { bundleSha256 } : {}),
  }
}


/**
 * Bind server names a member just chose to the targets those names point
 * at right now (#42). Names with no openable org definition are simply
 * absent from the result — the caller decides whether that is a 400
 * (conversation writes) or a skip. Disabled servers still bind: the
 * enabled flag is org-wide availability, not part of the target, and
 * chat already refuses disabled definitions.
 */
export async function currentMcpServerConsents(
  db: Db,
  orgId: string,
  names: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<McpServerConsent[]> {
  if (names.length === 0) return []
  const wanted = new Set(names)
  const rows = await db.all<McpServerRow>(
    `SELECT s.org_id, s.name, s.type, s.command_json, s.url, s.environment_ciphertext, s.headers_ciphertext, s.enabled, s.device_scope, b.sha256 AS bundle_sha256, s.created_at, s.updated_at
       FROM mcp_servers s
       LEFT JOIN mcp_server_bundles b ON b.org_id = s.org_id AND b.server_name = s.name
      WHERE s.org_id = $1`,
    [orgId],
  )
  const byName = new Map<string, McpServerConsent>()
  for (const row of rows) {
    if (!wanted.has(row.name)) continue
    const def = openMcpServerDefinition(row, env)
    if (!def) continue
    byName.set(row.name, { name: row.name, targetSha256: mcpServerTargetHash(def, env) })
  }
  return names.flatMap((name) => byName.get(name) ?? [])
}

/**
 * Suspend one server in every conversation opt-in in the org, leaving
 * a tombstone with the hash the member actually consented to. Chat's
 * hash check is the security boundary; this keeps the stored choice
 * honest in the UI when an admin changes or deletes a target through
 * the API, so a member sees the server switched off and re-enables it
 * deliberately instead of wondering why it silently stopped
 * attaching. The tombstone is what makes "deliberately" enforceable:
 * without it, a tab opened before the change still shows the server
 * on, and its next unrelated toggle sends the full list back with
 * this name in it — indistinguishable from a fresh choice if the
 * record is simply gone. An existing tombstone keeps its original
 * hash; repeated edits don't creep it toward the current target.
 */
export async function suspendMcpServerConsents(db: Db, orgId: string, name: string): Promise<void> {
  const tombstoned = (json: string | null): string | null => {
    const consents = parseStoredMcpConsents(json)
    if (!consents?.some((consent) => consent.name === name && !consent.suspended)) return null
    return JSON.stringify(
      consents.map((consent) =>
        consent.name === name ? { ...consent, suspended: true as const } : consent,
      ),
    )
  }
  const rows = await db.all<{ id: string; enabled_mcp_servers_json: string | null }>(
    `SELECT id, enabled_mcp_servers_json FROM conversations
      WHERE org_id = $1 AND enabled_mcp_servers_json IS NOT NULL`,
    [orgId],
  )
  for (const row of rows) {
    const next = tombstoned(row.enabled_mcp_servers_json)
    if (next === null) continue
    await db.run('UPDATE conversations SET enabled_mcp_servers_json = $1 WHERE id = $2 AND org_id = $3', [
      next,
      row.id,
      orgId,
    ])
  }
  // Device selections carry the same consent shape and get the same
  // tombstone (#45/#48): a repointed server drops out of every device's
  // chosen set, so the strip that runs on the target change — and any
  // later sync or stale retry — takes the old entry off the device
  // instead of helpfully re-delivering whatever the name points at now.
  const selections = await db.all<{ device_id: string; selection_json: string }>(
    'SELECT device_id, selection_json FROM device_mcp_selections WHERE org_id = $1',
    [orgId],
  )
  for (const row of selections) {
    const next = tombstoned(row.selection_json)
    if (next === null) continue
    await db.run(
      'UPDATE device_mcp_selections SET selection_json = $1, updated_at = $2 WHERE org_id = $3 AND device_id = $4',
      [next, nowIso(), orgId, row.device_id],
    )
  }
}

/* ------------------------------------------ per-device MCP selection -- */

/**
 * One deliberate selection change for one device (#45): the owner
 * checked or unchecked exactly this server. The API takes deltas, never
 * a whole list, for the same reason conversation toggles name their
 * change — a tab opened before an admin repointed some other server
 * must not be able to re-consent that server by sending its stale list
 * back.
 */
export interface McpSelectionChange {
  name: string
  selected: boolean
}

/**
 * Parse a selection-change body. Only `{ name, selected }` with a valid
 * server name and a real boolean is a change; anything else — a list, a
 * truthy string, a name with separators in it — is null and the route
 * answers 400. Names aren't trimmed or lowercased here: the picker
 * sends the name the hub gave it, and quietly repairing a different
 * string into a valid name is how a consent ends up attached to a
 * server nobody clicked.
 */
export function parseMcpSelectionChange(value: unknown): McpSelectionChange | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  const { name, selected } = value as Record<string, unknown>
  if (typeof name !== 'string' || !isMcpServerName(name)) return null
  if (typeof selected !== 'boolean') return null
  return { name, selected }
}

/** The owner's stored selection for one device; `[]` when they haven't chosen anything. */
export async function loadDeviceMcpSelection(
  db: Db,
  orgId: string,
  deviceId: string,
): Promise<McpServerConsent[]> {
  const row = await db.get<{ selection_json: string }>(
    'SELECT selection_json FROM device_mcp_selections WHERE org_id = $1 AND device_id = $2',
    [orgId, deviceId],
  )
  return parseStoredMcpConsents(row?.selection_json) ?? []
}

export async function saveDeviceMcpSelection(
  db: Db,
  orgId: string,
  deviceId: string,
  selection: readonly McpServerConsent[],
): Promise<void> {
  await db.run(
    `INSERT INTO device_mcp_selections (org_id, device_id, selection_json, updated_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, device_id) DO UPDATE
       SET selection_json = EXCLUDED.selection_json,
           updated_at = EXCLUDED.updated_at`,
    [orgId, deviceId, JSON.stringify(selection), nowIso()],
  )
}

/**
 * Apply one deliberate delta to a stored selection. Selecting binds the
 * name to `consent` — the target as it stands right now, resolved by
 * the caller — which is also what clears a tombstone: the owner saw the
 * server switched off and switched this exact one back on. Deselecting
 * drops the record entirely, tombstone included, because "off" doesn't
 * need protecting from a stale tab the way "on" does. Every other entry
 * is carried through untouched, suspended or not.
 */
export function applyMcpSelectionChange(
  selection: readonly McpServerConsent[],
  change: McpSelectionChange,
  consent: McpServerConsent | null,
): McpServerConsent[] {
  const rest = selection.filter((entry) => entry.name !== change.name)
  if (!change.selected || consent === null) return rest
  return [...rest, { name: change.name, targetSha256: consent.targetSha256 }].sort((a, b) =>
    a.name.localeCompare(b.name),
  )
}

/**
 * Why the hub won't attach a server to a hub-local chat run (#71), or
 * null when it will. Two reasons are knowable without touching the
 * network — an admin disabled the definition, or it's a local (stdio)
 * server and the operator hasn't opted hub-local org commands in — and
 * those are the ones the picker shows. Remote-URL validation stays out
 * of this function on purpose: DNS is rechecked fail-closed at run
 * start, where a refusal can name the server and the actual answer it
 * got, instead of the picker caching a transient outage as policy.
 */
export function hubLocalMcpUnavailableReason(
  server: {
    type: string
    enabled: boolean
    hostingMode?: string | null
    hosting_mode?: string | null
    deviceScope?: string | null
    device_scope?: string | null
  },
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (!server.enabled) return 'disabled by a workspace admin'
  const hostingMode = server.hostingMode ?? server.hosting_mode ?? 'device'
  if (server.type === 'local' && hostingMode === 'hub') {
    return null
  }
  const deviceScope = server.deviceScope ?? server.device_scope ?? 'all'
  if (deviceScope === 'selected') {
    return 'restricted to specific permitted open-terminal devices by a workspace admin'
  }
  if (server.type === 'local' && !isHubLocalOrgMcpAllowed(env)) {
    return (
      'local (stdio) org MCP servers don\'t run on the hub host unless the operator sets ' +
      'MOREHELM_ALLOW_HUB_LOCAL_ORG_MCP=1; sync it to a device instead'
    )
  }
  return null
}

/** Operator opt-in that lets remote MCP servers live on private/LAN addresses. */
export const MCP_ALLOW_PRIVATE_ENV = 'MOREHELM_MCP_ALLOW_PRIVATE'

/**
 * Revalidate a remote MCP definition immediately before it is attached
 * to a chat run or written to a device, failing closed (#44): a DNS
 * error, an empty answer, or any blocked address refuses the server,
 * and stored rows that predate validation get no free pass. Saving a
 * definition stays lenient about DNS (an offline hostname is a normal
 * thing to configure); every path that would actually use the URL goes
 * through here.
 *
 * The honest limit: this validates the hub's DNS answer, then OpenCode
 * — on the hub for chat, on the device for a delivered config —
 * resolves the hostname again when it connects. There is no way to hand
 * OpenCode a pinned IP with the right SNI/Host through ACP or its
 * config file, so a rebinding window remains: split-horizon or
 * fast-flipping DNS can show the hub a public address and the connector
 * a private one. Closing it for real means proxying MCP traffic
 * through the hub with `ssrfSafeFetch`-style pinning, which is a
 * feature, not a fix — until then, treat remote MCP hostnames as
 * admin-trusted and keep `MOREHELM_MCP_ALLOW_PRIVATE` off on
 * multi-tenant hubs. See docs/providers-models.md.
 */
export async function assertRemoteMcpServerAllowed(
  def: Pick<McpServerDefinition, 'name' | 'type' | 'url'>,
  options: { env?: NodeJS.ProcessEnv; lookup?: DnsLookupFn } = {},
): Promise<void> {
  if (def.type !== 'remote') return
  if (!def.url) {
    throw new BadRequestError(`remote MCP server "${def.name}" has no URL`)
  }
  const env = options.env ?? process.env
  try {
    await validateOutboundUrl(def.url, {
      allowPrivate: env[MCP_ALLOW_PRIVATE_ENV] === '1',
      requireHttps: false,
      maxLength: MAX_MCP_URL_LENGTH,
      label: 'remote MCP server url',
      resolveDns: true,
      failOnDnsError: true,
      ...(options.lookup ? { lookup: options.lookup } : {}),
    })
  } catch (err) {
    throw new BadRequestError(
      `remote MCP server "${def.name}" was refused: ${err instanceof Error ? err.message : 'URL validation failed'}`,
    )
  }
}

/**
 * Best-effort lazy v1 -> v2 AAD upgrade for an org `mcp_servers` row once
 * opened successfully.
 */
export async function maybeUpgradeOrgMcpServerAad(
  db: Db,
  row: McpServerRow,
  def: McpServerDefinition,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const needsEnv =
    row.environment_ciphertext !== null &&
    sealedSecretVersion(row.environment_ciphertext) === SECRET_CIPHERTEXT_VERSION
  const needsHeaders =
    row.headers_ciphertext !== null &&
    sealedSecretVersion(row.headers_ciphertext) === SECRET_CIPHERTEXT_VERSION
  if (!needsEnv && !needsHeaders) return
  try {
    const nextEnv = needsEnv
      ? sealMcpServerMap(
          def.environment,
          orgMcpServerAad({ orgId: row.org_id, name: row.name, field: 'environment' }),
          env,
        )
      : row.environment_ciphertext
    const nextHeaders = needsHeaders
      ? sealMcpServerMap(
          def.headers,
          orgMcpServerAad({ orgId: row.org_id, name: row.name, field: 'headers' }),
          env,
        )
      : row.headers_ciphertext
    await db.run(
      `UPDATE mcp_servers
          SET environment_ciphertext = $1, headers_ciphertext = $2
        WHERE org_id = $3 AND name = $4`,
      [nextEnv, nextHeaders, row.org_id, row.name],
    )
  } catch {
    /* best-effort upgrade; legacy v1 ciphertext still opens */
  }
}

/**
 * Best-effort lazy v1 -> v2 AAD upgrade for a `user_mcp_credentials` row once
 * opened successfully.
 */
export async function maybeUpgradeUserMcpCredentialAad(
  db: Db,
  credRow: UserMcpCredentialRow,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const needsEnv =
    credRow.environment_ciphertext !== null &&
    sealedSecretVersion(credRow.environment_ciphertext) === SECRET_CIPHERTEXT_VERSION
  const needsHeaders =
    credRow.headers_ciphertext !== null &&
    sealedSecretVersion(credRow.headers_ciphertext) === SECRET_CIPHERTEXT_VERSION
  if (!needsEnv && !needsHeaders) return
  try {
    const envAad = userMcpCredentialAad({
      orgId: credRow.org_id,
      userId: credRow.user_id,
      serverName: credRow.server_name,
      field: 'environment',
    })
    const headersAad = userMcpCredentialAad({
      orgId: credRow.org_id,
      userId: credRow.user_id,
      serverName: credRow.server_name,
      field: 'headers',
    })
    const userEnv = openMcpServerMap(credRow.environment_ciphertext, envAad, env, 'environment')
    const userHeaders = openMcpServerMap(credRow.headers_ciphertext, headersAad, env, 'headers')
    if (userEnv === null || userHeaders === null) return
    const nextEnv = needsEnv ? sealMcpServerMap(userEnv, envAad, env) : credRow.environment_ciphertext
    const nextHeaders = needsHeaders
      ? sealMcpServerMap(userHeaders, headersAad, env)
      : credRow.headers_ciphertext
    await db.run(
      `UPDATE user_mcp_credentials
          SET environment_ciphertext = $1, headers_ciphertext = $2
        WHERE org_id = $3 AND user_id = $4 AND server_name = $5`,
      [nextEnv, nextHeaders, credRow.org_id, credRow.user_id, credRow.server_name],
    )
  } catch {
    /* best-effort upgrade; legacy v1 ciphertext still opens */
  }
}

/**
 * Build the on-device entry for a definition, in the current
 * `mcp.servers.<name>` shape: `disabled: true` when the hub server is
 * disabled, omitted when enabled; empty environment/headers maps omitted.
 */
export function buildDeviceMcpServerConfig(def: McpServerDefinition): McpServerConfig {
  if (def.type === 'local') {
    const entry: {
      type: 'local'
      command: string[]
      environment?: Record<string, string>
      disabled?: boolean
    } = { type: 'local', command: def.command ?? [] }
    if (Object.keys(def.environment).length > 0) entry.environment = def.environment
    if (!def.enabled) entry.disabled = true
    return entry
  }
  const entry: {
    type: 'remote'
    url: string
    headers?: Record<string, string>
    disabled?: boolean
  } = { type: 'remote', url: def.url ?? '' }
  if (Object.keys(def.headers).length > 0) entry.headers = def.headers
  if (!def.enabled) entry.disabled = true
  return entry
}

/** True only while a personal credential row is pinned to exactly this target (#43). */
export function userMcpCredentialsPinnedTo(
  credRow: UserMcpCredentialRow,
  def: McpServerDefinition,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    typeof credRow.definition_sha256 === 'string' &&
    credRow.definition_sha256.length > 0 &&
    credRow.definition_sha256 === mcpServerTargetHash(def, env)
  )
}

/**
 * Merge a user's personal sealed MCP credential overrides on top of an org
 * MCP server definition (in memory only). User keys override org defaults of
 * the same name; non-overridden org keys remain intact.
 *
 * Bait-and-switch protection: personal credentials merge only while
 * their pinned `definition_sha256` still matches the org server's full
 * execution target — environment and headers included (#43). A missing
 * pin (a pre-pinning row) merges nothing either; re-saving the
 * credential pins it to the current target deliberately.
 */
export function mergeUserMcpCredentials(
  def: McpServerDefinition,
  credRow: UserMcpCredentialRow | undefined,
  env: NodeJS.ProcessEnv = process.env,
): McpServerDefinition | null {
  if (!credRow) return def
  if (!userMcpCredentialsPinnedTo(credRow, def, env)) return def
  const userEnv = openMcpServerMap(
    credRow.environment_ciphertext,
    userMcpCredentialAad({
      orgId: credRow.org_id,
      userId: credRow.user_id,
      serverName: credRow.server_name,
      field: 'environment',
    }),
    env,
    'environment',
  )
  const userHeaders = openMcpServerMap(
    credRow.headers_ciphertext,
    userMcpCredentialAad({
      orgId: credRow.org_id,
      userId: credRow.user_id,
      serverName: credRow.server_name,
      field: 'headers',
    }),
    env,
    'headers',
  )
  if (userEnv === null || userHeaders === null) return null
  const safeUserEnv: Record<string, string> = {}
  if (def.type === 'local') {
    for (const [key, value] of Object.entries(userEnv)) {
      if (isForbiddenUserMcpEnvKey(key) || value.includes('\0')) continue
      safeUserEnv[key] = value
    }
  }
  const safeUserHeaders: Record<string, string> = {}
  if (def.type === 'remote') {
    for (const [key, value] of Object.entries(userHeaders)) {
      if (isForbiddenMcpHeader(key) || /[\x00-\x1f\x7f]/.test(value)) continue
      safeUserHeaders[key] = value
    }
  }
  return {
    ...def,
    environment: { ...def.environment, ...safeUserEnv },
    headers: { ...def.headers, ...safeUserHeaders },
  }
}

/** One opted-in server the hub can't attach, with the reason in plain words (#71). */
export interface McpUnavailableServer {
  name: string
  reason: string
}

export interface EffectiveMcpDefinitions {
  definitions: McpServerDefinition[]
  /**
   * Every live (non-suspended) consent that didn't resolve, and why.
   * Tombstones aren't listed: the member already sees those switched
   * off, so nothing they chose is missing.
   */
  unavailable: McpUnavailableServer[]
}

/**
 * Resolve opted-in enabled org MCP servers for `userId`, merging that user's
 * personal sealed credentials, and account for the rest (#71). Opt-in by
 * default: `null`, `undefined`, or `[]` resolves nothing, so org MCPs are
 * never silently injected into chats where the member did not explicitly
 * enable them. Each opt-in is a {@link McpServerConsent} and attaches only
 * while the server's current target hash still matches it (#42/#43) — a
 * repointed name, a changed org environment, or a delete-and-recreate all
 * suspend the server here even when no API write cleaned the stored choice
 * up.
 *
 * The accounting is the #71 fix's server half. The old resolver just
 * skipped a disabled, deleted or unopenable server, so a run quietly
 * started without tools the member had switched on and nobody could tell
 * policy from breakage. Now every live consent lands in exactly one of
 * `definitions` or `unavailable`, and the caller decides how to be loud
 * about it.
 */
export async function resolveEffectiveMcpDefinitionsDetailed(
  db: Db,
  orgId: string,
  userId: string,
  consents?: readonly McpServerConsent[] | null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<EffectiveMcpDefinitions> {
  if (!Array.isArray(consents) || consents.length === 0) {
    return { definitions: [], unavailable: [] }
  }
  // Tombstones grant nothing, even if an admin later points the name
  // back at the exact target the member once consented to: the member
  // saw it switched off, and switching it back on is theirs to do.
  const allowed = new Map(
    consents.filter((consent) => !consent.suspended).map((consent) => [consent.name, consent.targetSha256]),
  )
  if (allowed.size === 0) return { definitions: [], unavailable: [] }

  const [serverRows, credRows] = await Promise.all([
    db.all<McpServerRow>(
      `SELECT s.org_id, s.name, s.type, s.command_json, s.url, s.environment_ciphertext, s.headers_ciphertext, s.enabled, s.device_scope, s.hosting_mode, s.sandbox_mode, b.sha256 AS bundle_sha256, s.created_at, s.updated_at
         FROM mcp_servers s
         LEFT JOIN mcp_server_bundles b ON b.org_id = s.org_id AND b.server_name = s.name
        WHERE s.org_id = $1
        ORDER BY s.name ASC`,
      [orgId],
    ),
    db.all<UserMcpCredentialRow>(
      `SELECT org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, definition_sha256, updated_at
         FROM user_mcp_credentials
        WHERE org_id = $1 AND user_id = $2`,
      [orgId, userId],
    ),
  ])

  const credsByName = new Map(credRows.map((row) => [row.server_name, row]))
  const rowsByName = new Map(serverRows.map((row) => [row.name, row]))
  const definitions: McpServerDefinition[] = []
  const unavailable: McpUnavailableServer[] = []
  for (const [name, consentedHash] of allowed) {
    const row = rowsByName.get(name)
    if (!row) {
      unavailable.push({ name, reason: 'the definition was deleted' })
      continue
    }
    if (row.enabled !== 1) {
      unavailable.push({ name, reason: 'disabled by a workspace admin' })
      continue
    }
    if (row.device_scope === 'selected') {
      unavailable.push({
        name,
        reason: 'restricted to specific permitted open-terminal devices by a workspace admin',
      })
      continue
    }
    const base = openMcpServerDefinition(row, env)
    if (!base) {
      unavailable.push({ name, reason: 'its stored secrets cannot be decrypted' })
      continue
    }
    if (mcpServerTargetHash(base, env) !== consentedHash) {
      unavailable.push({
        name,
        reason: 'its command, URL or org environment changed since you opted in, so the opt-in is suspended',
      })
      continue
    }
    await maybeUpgradeOrgMcpServerAad(db, row, base, env)
    const credRow = credsByName.get(name)
    const merged = mergeUserMcpCredentials(base, credRow, env)
    if (!merged) {
      unavailable.push({ name, reason: 'your stored personal credentials cannot be decrypted' })
      continue
    }
    if (credRow) {
      await maybeUpgradeUserMcpCredentialAad(db, credRow, env)
    }
    definitions.push(merged)
  }
  definitions.sort((a, b) => a.name.localeCompare(b.name))
  unavailable.sort((a, b) => a.name.localeCompare(b.name))
  return { definitions, unavailable }
}

/** {@link resolveEffectiveMcpDefinitionsDetailed} for callers that only want what resolved. */
export async function resolveEffectiveMcpDefinitions(
  db: Db,
  orgId: string,
  userId: string,
  consents?: readonly McpServerConsent[] | null,
  env: NodeJS.ProcessEnv = process.env,
): Promise<McpServerDefinition[]> {
  return (await resolveEffectiveMcpDefinitionsDetailed(db, orgId, userId, consents, env)).definitions
}

/**
 * The org MCP servers one hub-local chat run attaches, or a refusal that
 * names what couldn't attach (#50/#71).
 *
 * Plan mode attaches nothing at all — not the local commands, not the
 * remote servers, and it doesn't even resolve DNS for them. There's no
 * reliable way to classify an MCP server's tools as read-only from the
 * hub: the names are the server's own (`github_create_issue` matches no
 * verb list, and a server can call a write tool `read` if it likes), and
 * ACP gives the hub no per-tool capability it could trust instead. So
 * plan mode keeps the one promise it can actually keep here — the hub
 * attaches nothing — and the picker says so. The ACP guard's allowlist
 * covers the other door as far as a notification can: servers a
 * device's own config loads on a remote run may still start there, and
 * an auto-allowing device can begin a call before the hub hears of it,
 * which is why the docs don't claim nothing ran.
 *
 * Outside plan mode the invariant is "opted in means attached or the run
 * doesn't start". A local server the operator hasn't allowed on the hub
 * host, a disabled or deleted definition, an unopenable secret and a
 * remote URL that fails validation all refuse the prompt before any
 * message or quota is spent, with the server named. Running anyway with
 * the tools quietly missing is the bug this replaces; a member who'd
 * rather run without a server can switch it off in the picker, which is
 * a choice they get to make with the reason in front of them.
 */
export async function buildChatOrgMcpServers(
  db: Db,
  input: {
    orgId: string
    userId: string
    consents: readonly McpServerConsent[] | null
    planMode: boolean
    lookup?: DnsLookupFn
    env?: NodeJS.ProcessEnv
  },
): Promise<AcpMcpServer[]> {
  if (input.planMode) return []
  const env = input.env ?? process.env
  const { definitions, unavailable } = await resolveEffectiveMcpDefinitionsDetailed(
    db,
    input.orgId,
    input.userId,
    input.consents,
    env,
  )
  const refused = [...unavailable]
  const attachable: McpServerDefinition[] = []
  for (const def of definitions) {
    // Hub-hosted local MCP servers attach through the hub connector proxy
    // (`POST /api/connectors/mcp`) with Plan-mode & write-approval enforcement
    // rather than as raw stdio commands on OpenCode.
    if (def.type === 'local' && def.hostingMode === 'hub') {
      continue
    }
    const reason = hubLocalMcpUnavailableReason(def, env)
    if (reason !== null) {
      refused.push({ name: def.name, reason })
      continue
    }
    // Fail closed and say so (#44): a remote server whose URL doesn't
    // resolve, or resolves anywhere blocked, refuses the prompt with
    // the server named instead of attaching anyway. The rebinding
    // limit lives on the helper.
    await assertRemoteMcpServerAllowed(def, {
      env,
      ...(input.lookup ? { lookup: input.lookup } : {}),
    })
    attachable.push(def)
  }
  if (refused.length > 0) {
    refused.sort((a, b) => a.name.localeCompare(b.name))
    throw new BadRequestError(
      'this chat has MCP servers switched on that the hub won\'t run, so the run wasn\'t started without them: ' +
        refused.map((entry) => `"${entry.name}" (${entry.reason})`).join('; ') +
        '. Switch the server off under Tools to run without it.',
    )
  }
  return buildAcpMcpServers(attachable, { allowLocal: isHubLocalOrgMcpAllowed(env) })
}

/**
 * Convert resolved hub MCP server definitions into ACP `session/new`
 * `mcpServers` entries (stdio for `type: 'local'`, Streamable HTTP for
 * `type: 'remote'`).
 *
 * Security: `type: 'local'` stdio servers are omitted unless `allowLocal` is
 * true (defaults to `MOREHELM_ALLOW_HUB_LOCAL_ORG_MCP=1`), so org-admin
 * definitions cannot execute arbitrary commands on the hub host.
 */
export function buildAcpMcpServers(
  defs: readonly McpServerDefinition[],
  options: { allowLocal?: boolean; env?: NodeJS.ProcessEnv } = {},
): AcpMcpServer[] {
  const allowLocal = options.allowLocal ?? isHubLocalOrgMcpAllowed(options.env)
  const out: AcpMcpServer[] = []
  for (const def of defs) {
    if (!def.enabled) continue
    if (def.type === 'local') {
      if (!allowLocal) continue
      const cmd = def.command?.[0]
      if (!cmd) continue
      out.push({
        name: def.name,
        command: cmd,
        args: def.command ? def.command.slice(1) : [],
        env: Object.entries(def.environment).map(([name, value]) => ({ name, value })),
      })
    } else if (def.type === 'remote' && def.url) {
      out.push({
        type: 'http',
        name: def.name,
        url: def.url,
        headers: Object.entries(def.headers).map(([name, value]) => ({ name, value })),
      })
    }
  }
  return out
}
