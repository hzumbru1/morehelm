/**
 * Remote credential delivery: hub-sealed provider keys to a remote device.
 *
 * Contract: docs/providers-models.md "Remote credential delivery".
 *
 * Why this channel exists: Open Terminal 0.18.9's agent session create
 * (`open_terminal/agents/sessions.py`, `Start`) takes `request_id`, `cwd`,
 * `model`, `resume`, `instructions` and `approval_mode` — no `env` field —
 * so the hub cannot inject provider keys into a remote agent process the way
 * it does for local runs. The agent process inherits the Open Terminal server
 * environment, and `identity()` strips provider variables only when a
 * per-user filesystem is in play (multi-user mode). The one hub-to-device
 * write channel Open Terminal 0.18.9 does offer is `POST /files/write`, and
 * OpenCode v2.4.5 reads a provider API key from its config file
 * (`~/.config/opencode/opencode.json`, `provider.<id>.apiKey`) on every fresh
 * `opencode acp` spawn — verified live against the installed Open Terminal
 * and OpenCode with a throwaway server, throwaway home and a fake key (see
 * docs/providers-models.md). So delivery writes the key into that file.
 *
 * Safety rules, all load-bearing:
 *
 * - The plaintext key is held only in memory for one delivery call and is
 *   never logged, returned, audited or stored. What the hub does store is
 *   the delivery record (`device_provider_credentials`: org, device,
 *   provider, env var, SHA-256 of the key, timestamps) — a hash identifies
 *   the delivered key without being usable as one.
 * - Delivery is a read-modify-write of the device's own config file: the
 *   existing file is read first (missing = start from `{}`), only the one
 *   `provider.<id>.apiKey` field is set, and everything else in the file is
 *   preserved byte-for-byte in meaning. A file that is not valid JSON is
 *   never clobbered — delivery refuses instead.
 * - A device-owned key is never overwritten: when the file already holds an
 *   `apiKey` for the provider, delivery refuses unless that key is the one
 *   this org previously delivered (its hash matches the stored delivery
 *   row), which is the key-rotation case. A member's own `opencode auth
 *   login` key is therefore never destroyed or silently replaced.
 * - Removal is guarded the same way: it deletes the field only when the
 *   on-device value still hashes to the delivered key. If the device user
 *   replaced it meanwhile, removal refuses instead of deleting their key.
 * - `writeOpenTerminalFile` discards the upstream response body without
 *   parsing it: overwriting a file answers with a patch of the previous
 *   content, which can carry fragments of the device user's own keys.
 * - The file read transiently brings the device's config content — which
 *   may hold the device user's own keys — into hub memory. It is parsed,
 *   merged and discarded inside this module; no caller ever sees it.
 *
 * Scope limits (deliberate, see the doc): the config file is global to the
 * device user, so a delivered key is device-wide and persistent until
 * removed — it is not scoped to one org, conversation or run. Per-run
 * write-and-restore was considered and rejected: the agent reads the config
 * once at spawn, concurrent turns and orgs share the same file, and a hub
 * crash mid-run would leave the key on disk. Explicit deliver/remove in the
 * Providers tab is the mechanism; remote runs then use the delivered key
 * exactly as they would use a key from `opencode auth login`.
 */
import { createHash } from 'node:crypto'
import {
  listOpenTerminalFiles,
  readOpenTerminalFile,
  writeOpenTerminalFile,
  OpenTerminalRequestError,
  type OpenTerminalConfig,
} from './open-terminal.js'
import { withDeviceConfigLock } from './delivery-lock.js'

/** OpenCode's config, relative to the device user's home. */
export const OPENCODE_CONFIG_RELATIVE_PATH = '.config/opencode/opencode.json'

/** SHA-256 hex of a secret. A hash identifies a delivered key; it cannot be used as one. */
export function sha256Hex(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex')
}

/**
 * The device's OpenCode config cannot be merged safely (not valid JSON, or a
 * provider entry with an unexpected shape). Callers map this to a 422: the
 * file is left exactly as it is.
 */
export class DeviceCredentialConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DeviceCredentialConfigError'
  }
}

export type MergeStatus = 'merged' | 'already-present'

export interface MergeResult {
  status: MergeStatus
  /** Serialized config to write; null when nothing should be written. */
  json: string | null
  /**
   * True when a forced merge overwrote a device-owned value that a
   * normal merge would have refused (see the `force` option on
   * {@link mergeProviderApiKey}).
   */
  overrode?: boolean
}

/**
 * Merge one provider API key into an OpenCode config file's text.
 *
 * `configText` is the file's current content (`null` when the file does not
 * exist yet). `deliveredHash` is the SHA-256 of a key this org previously
 * delivered to this device (null when none was): an existing `apiKey` whose
 * hash matches it is the hub's own old key and may be overwritten (key
 * rotation); any other existing key is the device user's own and delivery
 * refuses with `already-present`. Every other field in the file is
 * preserved; the provider object's other keys (e.g. `models`) are kept.
 *
 * With `options.force` (the hub-wins override, docs/providers-models.md),
 * a device-owned key is overwritten instead of refused, and the result
 * carries `overrode: true`. Force never relaxes the shape guards: a
 * config that is not valid JSON, or whose entries are not objects,
 * still throws — overwriting a file the hub cannot parse would corrupt
 * state the force exists to reconcile.
 */
export function mergeProviderApiKey(
  configText: string | null,
  provider: string,
  apiKey: string,
  deliveredHash: string | null,
  options?: { force?: boolean },
): MergeResult {
  const config = parseOpencodeConfig(configText)
  let providers = config.provider
  if (providers === undefined) {
    providers = {}
    config.provider = providers
  }
  if (!isRecord(providers)) {
    throw new DeviceCredentialConfigError(
      'device OpenCode config has a "provider" entry that is not an object; refusing to overwrite it',
    )
  }
  const existing = providers[provider]
  if (existing !== undefined && !isRecord(existing)) {
    throw new DeviceCredentialConfigError(
      `device OpenCode config has a "${provider}" entry that is not an object; refusing to overwrite it`,
    )
  }
  const currentKey =
    existing !== undefined && typeof existing.apiKey === 'string' ? existing.apiKey : ''
  let overrode = false
  if (currentKey.length > 0) {
    if (deliveredHash !== null && sha256Hex(currentKey) === deliveredHash) {
      // The hub's own previously delivered key: rotate it in place.
    } else if (options?.force) {
      overrode = true
    } else {
      return { status: 'already-present', json: null }
    }
  }
  providers[provider] = { ...existing, apiKey }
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
  /** True when a forced removal deleted a value whose hash no longer matched the delivered one. */
  overrode?: boolean
}

/**
 * Remove a previously delivered provider API key from an OpenCode config
 * file's text.
 *
 * `deliveredHash` is the SHA-256 of the key the hub delivered. The field is
 * deleted only when the on-device value still hashes to it; `changed` means
 * the device user replaced the key meanwhile and removal refuses rather than
 * deleting their key. `absent` means the file holds no key for the provider
 * (already removed, or never delivered). An empty provider object is pruned.
 *
 * With `options.force` (the hub-wins override), a `changed` key is
 * deleted anyway and the result carries `overrode: true` — this is
 * what unsticks a delivery record whose on-device value drifted: the
 * record can finally be cleared instead of refusing forever.
 */
export function removeProviderApiKey(
  configText: string | null,
  provider: string,
  deliveredHash: string,
  options?: { force?: boolean },
): RemoveResult {
  const config = parseOpencodeConfig(configText)
  const providers = config.provider
  if (!isRecord(providers)) return { status: 'absent', json: null }
  const existing = providers[provider]
  if (!isRecord(existing)) return { status: 'absent', json: null }
  const currentKey = typeof existing.apiKey === 'string' ? existing.apiKey : ''
  if (currentKey.length === 0) return { status: 'absent', json: null }
  const overrode = sha256Hex(currentKey) !== deliveredHash
  if (overrode && !options?.force) return { status: 'changed', json: null }
  const { apiKey: _removed, ...rest } = existing
  void _removed
  if (Object.keys(rest).length === 0) delete providers[provider]
  else providers[provider] = rest
  if (Object.keys(providers).length === 0) delete config.provider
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
    throw new DeviceCredentialConfigError(
      'device OpenCode config is not valid JSON; refusing to overwrite it',
    )
  }
  if (!isRecord(parsed)) {
    throw new DeviceCredentialConfigError(
      'device OpenCode config is not a JSON object; refusing to overwrite it',
    )
  }
  return parsed
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Absolute path of the device's OpenCode config (home resolved via the device). */
export async function resolveOpencodeConfigPath(config: OpenTerminalConfig): Promise<string> {
  const home = (await listOpenTerminalFiles(config, '.')).path
  return `${home.replace(/\/+$/, '')}/${OPENCODE_CONFIG_RELATIVE_PATH}`
}

/** Read the device's OpenCode config; null when the file does not exist yet. */
async function readDeviceConfig(
  config: OpenTerminalConfig,
  configPath: string,
): Promise<string | null> {
  try {
    const file = await readOpenTerminalFile(config, configPath)
    if (file.truncated === true) {
      throw new DeviceCredentialConfigError(
        'device OpenCode config is too large to merge safely; refusing to overwrite it',
      )
    }
    return file.content
  } catch (err) {
    if (err instanceof OpenTerminalRequestError && err.kind === 'not_found') return null
    throw err
  }
}

/**
 * Deliver one hub-stored provider key to a device's OpenCode config.
 *
 * Returns `already-present` when the device already holds its own key for
 * the provider (nothing written); the caller reports that as a 409.
 * With `options.force` the device-owned key is overwritten instead and
 * the result carries `overrode: true`. The plaintext key is only held
 * for this call.
 */
export async function deliverProviderCredentialToDevice(
  config: OpenTerminalConfig,
  provider: string,
  apiKey: string,
  deliveredHash: string | null,
  options?: { force?: boolean },
): Promise<{ configPath: string; status: MergeStatus; overrode?: boolean }> {
  return withDeviceConfigLock(config, async () => {
    const configPath = await resolveOpencodeConfigPath(config)
    const existing = await readDeviceConfig(config, configPath)
    const merged = mergeProviderApiKey(existing, provider, apiKey, deliveredHash, options)
    if (merged.status === 'already-present' || merged.json === null) {
      return { configPath, status: 'already-present' }
    }
    await writeOpenTerminalFile(config, configPath, merged.json)
    return { configPath, status: 'merged', ...(merged.overrode ? { overrode: true } : {}) }
  })
}

/**
 * Remove a previously delivered provider key from a device's OpenCode config.
 *
 * `changed` means the on-device key is no longer the delivered one; `absent`
 * means the file already holds no key for the provider. With
 * `options.force` a changed key is removed anyway (`overrode: true`).
 */
export async function removeDeliveredProviderCredentialFromDevice(
  config: OpenTerminalConfig,
  provider: string,
  deliveredHash: string,
  options?: { force?: boolean },
): Promise<{ status: RemoveStatus; overrode?: boolean }> {
  return withDeviceConfigLock(config, async () => {
    const configPath = await resolveOpencodeConfigPath(config)
    const existing = await readDeviceConfig(config, configPath)
    if (existing === null) return { status: 'absent' }
    const removed = removeProviderApiKey(existing, provider, deliveredHash, options)
    if (removed.status !== 'removed' || removed.json === null) return { status: removed.status }
    await writeOpenTerminalFile(config, configPath, removed.json)
    return { status: 'removed', ...(removed.overrode ? { overrode: true } : {}) }
  })
}
