/**
 * MCP connector delivery: hub-managed MCP servers into a remote device's
 * OpenCode config.
 *
 * Contract: docs/providers-models.md "MCP connector management".
 *
 * OpenCode reads MCP servers from its config file
 * (`~/.config/opencode/opencode.json`) on every fresh `opencode acp` spawn
 * — the same read-modify-write channel over the device files API that
 * remote credential delivery uses (see `src/device/credentials.ts`). The
 * current config shape (https://opencode.ai/config.json) is
 * `mcp.servers.<name>`; the direct `mcp.<name>` shape is deprecated. The hub
 * writes only the current shape:
 *
 *   local:  { "type": "local",  "command": [...], "environment": {...} }
 *   remote: { "type": "remote", "url": "...",     "headers": {...} }
 *
 * with `"disabled": true` added when the hub server is disabled (an enabled
 * server omits the key — there is no `enabled` field in the current shape).
 * `cwd`, `timeout`, `oauth` and friends are not managed by the hub: the
 * delivered entry is exactly the hub definition, nothing else.
 *
 * Safety rules, all load-bearing (mirroring `credentials.ts`):
 *
 * - A device-owned server is never overwritten: when the file already holds
 *   an entry for the name under `mcp.servers` — or a deprecated direct
 *   `mcp.<name>` entry — delivery refuses unless that entry is the one this
 *   org previously delivered (its canonical hash matches the stored delivery
 *   row), which is the update/rotation case. A device user's own MCP server
 *   is therefore never destroyed or silently replaced.
 * - Removal is guarded the same way: the entry is deleted only when the
 *   on-device value still hashes to the delivered one. If the device user
 *   changed it meanwhile, removal refuses instead of deleting their server.
 * - What the hub stores is the delivery record (`device_mcp_servers`: org,
 *   device, name, keyed hash of the canonical delivered entry, timestamps) —
 *   a hash identifies the delivered entry without carrying its secrets.
 *   The plaintext environment/headers are held only in memory for one
 *   delivery call and are never logged, returned or audited.
 * - The config file is never clobbered when it is not valid JSON, or when
 *   `mcp` / `mcp.servers` is not an object: delivery refuses instead.
 * - `writeOpenTerminalFile` discards the upstream response body without
 *   parsing it (see `open-terminal.ts`): overwriting a file answers with a
 *   patch of the previous content, which can carry fragments of the device
 *   user's own keys. The file read transiently brings the device's config
 *   content into hub memory; it is parsed, merged and discarded inside this
 *   module and no caller ever sees it.
 *
 * Scope limits (deliberate, see the doc): the config file is global to the
 * device user, so a delivered server is device-wide and persistent until
 * removed — it is not scoped to one org, conversation or run. Explicit
 * deliver/remove in the Providers tab is the mechanism; remote runs then
 * use the delivered server exactly as they would use one the device user
 * configured by hand.
 */
import {
  deleteOpenTerminalFile,
  listOpenTerminalFiles,
  readOpenTerminalFile,
  uploadOpenTerminalFile,
  writeOpenTerminalFile,
  OpenTerminalRequestError,
  type OpenTerminalConfig,
} from './open-terminal.js'
import { withDeviceConfigLock } from './delivery-lock.js'
import { OPENCODE_CONFIG_RELATIVE_PATH } from './credentials.js'
import { deliveryFingerprint, matchesDeliveryFingerprint } from './delivery-fingerprint.js'
import {
  MCPB_MARKER_FILENAME,
  extractMcpbEntriesFromZip,
  resolveMcpbDirnamePlaceholders,
} from '../mcpb-archive.js'
import { isMcpServerName } from '../mcp.js'

/**
 * The device's OpenCode config cannot be merged safely (not valid JSON, or
 * an `mcp` / `mcp.servers` entry with an unexpected shape). Callers map this
 * to a 422: the file is left exactly as it is.
 */
export class DeviceMcpConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DeviceMcpConfigError'
  }
}

/** The on-device entry for one MCP server, exactly as written to `opencode.json`. */
export type McpServerConfig =
  | {
      type: 'local'
      command: string[]
      environment?: Record<string, string>
      disabled?: boolean
    }
  | {
      type: 'remote'
      url: string
      headers?: Record<string, string>
      disabled?: boolean
    }

/** Canonical JSON for one server entry: object keys sorted recursively, so the hash is stable across formatting. */
export function canonicalMcpServerJson(config: unknown): string {
  return JSON.stringify(canonicalize(config))
}

/** Stored fingerprint of a server entry's canonical JSON. Identifies a delivered entry; it cannot be used as a credential. */
export function mcpServerHash(config: McpServerConfig): string {
  return deliveryFingerprint(canonicalMcpServerJson(config))
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalize(item))
  if (isRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key])
    return out
  }
  return value
}

export type MergeStatus = 'merged' | 'already-present'

export interface MergeResult {
  status: MergeStatus
  /** Serialized config to write; null when nothing should be written. */
  json: string | null
  /** True when a forced merge replaced a device-owned entry a normal merge would have refused. */
  overrode?: boolean
}

/**
 * Merge one MCP server into an OpenCode config file's text, under
 * `mcp.servers.<name>`.
 *
 * `configText` is the file's current content (`null` when the file does not
 * exist yet). `deliveredHash` is the stored fingerprint of a server entry this org
 * previously delivered to this device (null when none was): an existing
 * entry whose hash matches it is the hub's own old entry and may be replaced
 * (update / enable-disable toggle); any other existing entry is the device
 * user's own and delivery refuses with `already-present`. A deprecated
 * direct `mcp.<name>` entry is likewise the device user's own and always
 * refuses. Every other field in the file is preserved.
 *
 * With `options.force` (the hub-wins override, docs/providers-models.md),
 * a device-owned entry is replaced instead of refused, and a deprecated
 * direct entry is removed so the delivered `mcp.servers` entry is the
 * one that takes effect; the result carries `overrode: true`. Force
 * never relaxes the shape guards: entries that are not objects still
 * throw, because force reconciles drift — it does not rewrite a file
 * the hub cannot safely model.
 */
export function mergeMcpServer(
  configText: string | null,
  name: string,
  server: McpServerConfig,
  deliveredHash: string | null,
  options?: { force?: boolean },
): MergeResult {
  const config = parseOpencodeConfig(configText)
  const mcp = config.mcp
  if (mcp !== undefined && !isRecord(mcp)) {
    throw new DeviceMcpConfigError(
      'device OpenCode config has an "mcp" entry that is not an object; refusing to overwrite it',
    )
  }
  let overrode = false
  // A deprecated direct entry (mcp.<name>) is the device user's own server
  // with this name. The hub never writes the deprecated shape, and refuses
  // to shadow it with a mcp.servers entry of the same name — unless
  // forced, in which case the direct entry is removed outright: leaving
  // it would keep the device user's server in effect and the "hub wins"
  // delivery would silently not win.
  if (isRecord(mcp) && name !== 'servers' && name !== 'timeout') {
    const direct = mcp[name]
    if (direct !== undefined) {
      if (!isRecord(direct)) {
        throw new DeviceMcpConfigError(
          `device OpenCode config has an "mcp.${name}" entry that is not an object; refusing to overwrite it`,
        )
      }
      if (!options?.force) return { status: 'already-present', json: null }
      delete mcp[name]
      overrode = true
    }
  }
  let servers = isRecord(mcp) ? mcp.servers : undefined
  if (servers === undefined) {
    servers = {}
    if (isRecord(mcp)) mcp.servers = servers
    else config.mcp = { servers }
  }
  if (!isRecord(servers)) {
    throw new DeviceMcpConfigError(
      'device OpenCode config has an "mcp.servers" entry that is not an object; refusing to overwrite it',
    )
  }
  const existing = servers[name]
  if (existing !== undefined && !isRecord(existing)) {
    throw new DeviceMcpConfigError(
      `device OpenCode config has an "mcp.servers.${name}" entry that is not an object; refusing to overwrite it`,
    )
  }
  if (existing !== undefined) {
    if (!matchesDeliveryFingerprint(canonicalMcpServerJson(existing), deliveredHash)) {
      if (!options?.force) return { status: 'already-present', json: null }
      overrode = true
    }
    // The hub's own previously delivered entry: replace it in place.
  }
  servers[name] = server
  return {
    status: 'merged',
    json: `${JSON.stringify(config, null, 2)}\n`,
    ...(overrode ? { overrode: true } : {}),
  }
}

export type RemoveStatus = 'removed' | 'absent' | 'changed'

export interface RemoveResult {
  status: RemoveStatus
  /** Serialized config to write; null when nothing should be written. */
  json: string | null
  /** True when a forced removal deleted an entry whose hash no longer matched the delivered one. */
  overrode?: boolean
}

/**
 * Remove a previously delivered MCP server from an OpenCode config file's
 * text.
 *
 * `deliveredHash` is the stored fingerprint of the entry the hub delivered. The entry
 * is deleted only when the on-device value still hashes to it; `changed`
 * means the device user replaced the entry meanwhile and removal refuses
 * rather than deleting their server. `absent` means the file holds no entry
 * for the name (already removed, or never delivered). Empty `servers` and
 * `mcp` objects are pruned. A deprecated direct `mcp.<name>` entry is the
 * device user's own and is never touched.
 *
 * With `options.force` (the hub-wins override), a `changed` entry is
 * deleted anyway and the result carries `overrode: true`.
 */
export function removeMcpServer(
  configText: string | null,
  name: string,
  deliveredHash: string,
  options?: { force?: boolean },
): RemoveResult {
  const config = parseOpencodeConfig(configText)
  const mcp = config.mcp
  if (!isRecord(mcp)) return { status: 'absent', json: null }
  const servers = mcp.servers
  if (!isRecord(servers)) return { status: 'absent', json: null }
  const existing = servers[name]
  if (existing === undefined) return { status: 'absent', json: null }
  if (!isRecord(existing)) {
    throw new DeviceMcpConfigError(
      `device OpenCode config has an "mcp.servers.${name}" entry that is not an object; refusing to overwrite it`,
    )
  }
  const overrode = !matchesDeliveryFingerprint(canonicalMcpServerJson(existing), deliveredHash)
  if (overrode && !options?.force) {
    return { status: 'changed', json: null }
  }
  delete servers[name]
  if (Object.keys(servers).length === 0) delete mcp.servers
  if (Object.keys(mcp).length === 0) delete config.mcp
  return {
    status: 'removed',
    json: `${JSON.stringify(config, null, 2)}\n`,
    ...(overrode ? { overrode: true } : {}),
  }
}

/** Parse an opencode.json text (`null` = no file yet); never clobber bad JSON. */
function parseOpencodeConfig(configText: string | null): Record<string, unknown> {
  if (configText === null || configText.trim().length === 0) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(configText)
  } catch {
    throw new DeviceMcpConfigError(
      'device OpenCode config is not valid JSON; refusing to overwrite it',
    )
  }
  if (!isRecord(parsed)) {
    throw new DeviceMcpConfigError(
      'device OpenCode config is not a JSON object; refusing to overwrite it',
    )
  }
  return parsed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Read the device's OpenCode config; null when the file does not exist yet. */
async function readDeviceConfig(
  config: OpenTerminalConfig,
  configPath: string,
): Promise<string | null> {
  try {
    const file = await readOpenTerminalFile(config, configPath)
    if (file.truncated === true) {
      throw new DeviceMcpConfigError(
        'device OpenCode config is too large to merge safely; refusing to overwrite it',
      )
    }
    return file.content
  } catch (err) {
    if (err instanceof OpenTerminalRequestError && err.kind === 'not_found') return null
    throw err
  }
}

/** Verified `.mcpb` bundle payload staged alongside an MCP server delivery. */
export interface McpBundleDeliveryPayload {
  sha256: string
  archive: Buffer
}

const MCPB_EXTRACT_CONCURRENCY = 6
const MAX_EXTENSION_CLEANUP_DEPTH = 12
const MAX_EXTENSION_CLEANUP_ENTRIES = 5_500

const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true })

function decodeSafeUtf8Text(buf: Buffer): string | null {
  if (buf.includes(0)) return null
  try {
    return UTF8_FATAL_DECODER.decode(buf)
  } catch {
    return null
  }
}

function normalizeOtPath(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/\/+$/, '')
}

/**
 * Compute the native extension directory path (`~/.morehelm/extensions/<slug>/<sha256-16>`)
 * for resolving `${__dirname}` on a device whose home directory is `homeDir`.
 */
export function buildMcpBundleExtensionDir(
  homeDir: string,
  serverName: string,
  sha256: string,
): string {
  if (!isMcpServerName(serverName)) {
    throw new Error(`invalid MCP server name "${serverName}" for extension directory`)
  }
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error('invalid bundle SHA-256 digest')
  }
  const shortHash = sha256.slice(0, 16)
  const isWindows = /^[a-zA-Z]:[\\/]/.test(homeDir) || homeDir.includes('\\')
  const trimmed = homeDir.replace(/[\\/]+$/, '')
  if (isWindows) {
    const winHome = trimmed.replace(/\//g, '\\')
    return `${winHome}\\.morehelm\\extensions\\${serverName}\\${shortHash}`
  }
  return `${trimmed}/.morehelm/extensions/${serverName}/${shortHash}`
}

function buildOtExtensionPaths(
  homeDir: string,
  serverName: string,
  sha256?: string,
): { otRoot: string; otVersionDir?: string } {
  const otHome = normalizeOtPath(homeDir)
  const otRoot = `${otHome}/.morehelm/extensions/${serverName}`
  return sha256
    ? { otRoot, otVersionDir: `${otRoot}/${sha256.slice(0, 16)}` }
    : { otRoot }
}

async function resolveDeviceHomeAndConfig(
  config: OpenTerminalConfig,
): Promise<{ homeDir: string; configPath: string }> {
  const homeDir = (await listOpenTerminalFiles(config, '.')).path
  const configPath = `${homeDir.replace(/\/+$/, '')}/${OPENCODE_CONFIG_RELATIVE_PATH}`
  return { homeDir, configPath }
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  let idx = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const current = idx
      idx += 1
      if (current >= items.length) return
      await worker(items[current]!)
    }
  })
  await Promise.all(runners)
}

async function deleteDeviceSubtreeBestEffort(
  config: OpenTerminalConfig,
  rootGuard: string,
  targetDir: string,
  depth = 0,
  budget = { remaining: MAX_EXTENSION_CLEANUP_ENTRIES },
): Promise<void> {
  if (depth > MAX_EXTENSION_CLEANUP_DEPTH || budget.remaining <= 0) return
  const normalizedTarget = normalizeOtPath(targetDir)
  const normalizedGuard = normalizeOtPath(rootGuard)
  if (
    normalizedTarget !== normalizedGuard &&
    !normalizedTarget.startsWith(`${normalizedGuard}/`)
  ) {
    return
  }
  let listing: Awaited<ReturnType<typeof listOpenTerminalFiles>>
  try {
    listing = await listOpenTerminalFiles(config, normalizedTarget)
  } catch {
    return
  }
  const resolvedListingDir = normalizeOtPath(listing.path)
  // Guard against mock or misbehaving servers returning an unrelated directory listing.
  if (resolvedListingDir !== normalizedTarget) {
    await deleteOpenTerminalFile(config, normalizedTarget).catch(() => false)
    return
  }
  for (const entry of listing.entries) {
    if (budget.remaining <= 0) break
    budget.remaining -= 1
    const entryPath = normalizeOtPath(entry.path)
    if (!entryPath.startsWith(`${normalizedGuard}/`) || entryPath.split('/').includes('..')) {
      continue
    }
    if (entry.type === 'directory') {
      await deleteDeviceSubtreeBestEffort(config, normalizedGuard, entryPath, depth + 1, budget)
    } else {
      await deleteOpenTerminalFile(config, entryPath).catch(() => false)
    }
  }
  await deleteOpenTerminalFile(config, normalizedTarget).catch(() => false)
}

/**
 * Best-effort safe cleanup of `~/.morehelm/extensions/<slug>/` on an
 * `open-terminal` device (never fails removal if missing or unsupported).
 */
export async function cleanupDeviceMcpExtensionDir(
  config: OpenTerminalConfig,
  homeDir: string,
  name: string,
): Promise<void> {
  if (!isMcpServerName(name)) return
  const { otRoot } = buildOtExtensionPaths(homeDir, name)
  await deleteDeviceSubtreeBestEffort(config, otRoot, otRoot).catch(() => undefined)
}

async function ensureMcpbBundleUnpackedOnDevice(
  config: OpenTerminalConfig,
  homeDir: string,
  name: string,
  bundle: McpBundleDeliveryPayload,
): Promise<{ extensionDir: string; extracted: boolean }> {
  const extensionDir = buildMcpBundleExtensionDir(homeDir, name, bundle.sha256)
  const { otRoot, otVersionDir } = buildOtExtensionPaths(homeDir, name, bundle.sha256)
  const versionDir = otVersionDir!
  const markerPath = `${versionDir}/${MCPB_MARKER_FILENAME}`

  try {
    const existingMarker = await readOpenTerminalFile(config, markerPath)
    if (existingMarker.content.trim() === bundle.sha256) {
      return { extensionDir, extracted: false }
    }
  } catch (err) {
    if (!(err instanceof OpenTerminalRequestError && err.kind === 'not_found')) {
      throw err
    }
  }

  const { validation, entries } = extractMcpbEntriesFromZip(bundle.archive)
  if (validation.sha256 !== bundle.sha256) {
    throw new Error('stored .mcpb bundle failed SHA-256 integrity verification')
  }

  await runWithConcurrency(entries, MCPB_EXTRACT_CONCURRENCY, async (entry) => {
    const targetPath = `${versionDir}/${entry.relativePath}`
    const utf8Text = decodeSafeUtf8Text(entry.content)
    if (utf8Text !== null) {
      await writeOpenTerminalFile(config, targetPath, utf8Text)
    } else {
      await uploadOpenTerminalFile(config, targetPath, entry.content)
    }
  })

  await writeOpenTerminalFile(config, markerPath, `${bundle.sha256}\n`)

  // Best-effort prune older hash versions of this extension under `~/.morehelm/extensions/<slug>/`.
  const keepDirName = bundle.sha256.slice(0, 16)
  try {
    const siblings = await listOpenTerminalFiles(config, otRoot)
    if (normalizeOtPath(siblings.path) === normalizeOtPath(otRoot)) {
      for (const item of siblings.entries) {
        if (item.type !== 'directory' || item.name === keepDirName) continue
        await deleteDeviceSubtreeBestEffort(config, otRoot, item.path).catch(() => undefined)
      }
    }
  } catch {
    /* best-effort stale version cleanup */
  }

  return { extensionDir, extracted: true }
}

/**
 * Deliver one hub-managed MCP server to a device's OpenCode config.
 *
 * When `options.bundle` is provided, verifies & unpacks the `.mcpb` archive into
 * `~/.morehelm/extensions/<name>/<sha256-16>` (skipped when `.morehelm-bundle-sha256`
 * already matches) and resolves `${__dirname}` in `command` and `environment`
 * before merging into `opencode.json`. The returned `deliveredHash` reflects the
 * resolved on-device entry.
 *
 * Returns `already-present` when the device already holds its own server
 * for the name (nothing written); the caller reports that as a 409. The
 * entry (including any secrets in its environment/headers) is only held
 * for this call. With `options.force` a device-owned entry is replaced
 * instead and the result carries `overrode: true`.
 */
export async function deliverMcpServerToDevice(
  config: OpenTerminalConfig,
  name: string,
  server: McpServerConfig,
  deliveredHash: string | null,
  options?: { force?: boolean; bundle?: McpBundleDeliveryPayload | null },
): Promise<{
  configPath: string
  status: MergeStatus
  overrode?: boolean
  deliveredServer: McpServerConfig
  deliveredHash: string
  extensionDir?: string
  bundleExtracted?: boolean
}> {
  return withDeviceConfigLock(config, async () => {
    const { homeDir, configPath } = await resolveDeviceHomeAndConfig(config)
    const existing = await readDeviceConfig(config, configPath)
    const bundle = options?.bundle ?? null
    const extensionDir = bundle
      ? buildMcpBundleExtensionDir(homeDir, name, bundle.sha256)
      : undefined
    const effectiveServer = extensionDir
      ? resolveMcpbDirnamePlaceholders(server, extensionDir)
      : server
    const effectiveHash = mcpServerHash(effectiveServer)
    const merged = mergeMcpServer(existing, name, effectiveServer, deliveredHash, options)
    if (merged.status === 'already-present' || merged.json === null) {
      return {
        configPath,
        status: 'already-present',
        deliveredServer: effectiveServer,
        deliveredHash: effectiveHash,
        ...(extensionDir ? { extensionDir } : {}),
      }
    }
    let bundleExtracted = false
    if (bundle) {
      const unpacked = await ensureMcpbBundleUnpackedOnDevice(config, homeDir, name, bundle)
      bundleExtracted = unpacked.extracted
    }
    await writeOpenTerminalFile(config, configPath, merged.json)
    return {
      configPath,
      status: 'merged',
      deliveredServer: effectiveServer,
      deliveredHash: effectiveHash,
      ...(extensionDir ? { extensionDir } : {}),
      ...(bundle ? { bundleExtracted } : {}),
      ...(merged.overrode ? { overrode: true } : {}),
    }
  })
}

/**
 * Remove a previously delivered MCP server from a device's OpenCode config,
 * and best-effort clean up `~/.morehelm/extensions/<name>/` when removed or absent.
 *
 * `changed` means the on-device entry is no longer the delivered one;
 * `absent` means the file already holds no entry for the name. With
 * `options.force` a changed entry is removed anyway (`overrode: true`).
 */
export async function removeDeliveredMcpServerFromDevice(
  config: OpenTerminalConfig,
  name: string,
  deliveredHash: string,
  options?: { force?: boolean; cleanupExtensionDir?: boolean },
): Promise<{ status: RemoveStatus; overrode?: boolean }> {
  return withDeviceConfigLock(config, async () => {
    const { homeDir, configPath } = await resolveDeviceHomeAndConfig(config)
    const existing = await readDeviceConfig(config, configPath)
    if (existing === null) {
      if (options?.cleanupExtensionDir !== false) {
        await cleanupDeviceMcpExtensionDir(config, homeDir, name)
      }
      return { status: 'absent' }
    }
    const removed = removeMcpServer(existing, name, deliveredHash, options)
    if (removed.status === 'changed') return { status: removed.status }
    if (removed.status === 'removed' && removed.json !== null) {
      await writeOpenTerminalFile(config, configPath, removed.json)
    }
    if (options?.cleanupExtensionDir !== false) {
      await cleanupDeviceMcpExtensionDir(config, homeDir, name)
    }
    return { status: removed.status, ...(removed.overrode ? { overrode: true } : {}) }
  })
}
