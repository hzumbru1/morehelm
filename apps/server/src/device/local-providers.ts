/**
 * Local-provider delivery: hub-configured local endpoints into a remote
 * device's OpenCode config.
 *
 * Contract: docs/providers-models.md "Local providers".
 *
 * The channel is the same read-modify-write over the device files API that
 * remote credential delivery and MCP delivery use (see
 * `src/device/credentials.ts` and `src/device/mcp.ts`): OpenCode v2.4.5
 * reads `providers.<id>.settings.baseURL` (and, for a custom endpoint, the
 * `package` and `models` map) from `~/.config/opencode/opencode.json` on
 * every fresh `opencode acp` spawn — verified live against the installed
 * OpenCode with a throwaway HOME and a fake Ollama server.
 *
 * Safety rules, all load-bearing (mirroring `credentials.ts` / `mcp.ts`):
 *
 * - A device-owned endpoint is never overwritten: when the file already
 *   holds a `providers.<id>` entry — or a legacy `provider.<id>` entry,
 *   which OpenCode v2 still honours for the same provider — delivery
 *   refuses unless that entry is the one this org previously delivered (its
 *   canonical hash matches the stored delivery row), which is the
 *   update/re-deliver case. A device user's own endpoint is therefore never
 *   destroyed or silently replaced.
 * - Removal is guarded the same way: the entry is deleted only when the
 *   on-device value still hashes to the delivered one. If the device user
 *   changed it meanwhile, removal refuses instead of deleting their
 *   endpoint. A legacy `provider.<id>` entry is never touched.
 * - What the hub stores is the delivery record (`device_local_providers`:
 *   org, device, provider, `delivered_sha256` of the canonical delivered
 *   entry, timestamps) — a hash identifies the delivered entry without
 *   carrying anything sensitive. The entry itself holds a base URL and
 *   model ids, plus — for an endpoint that requires one — its API key in
 *   `settings.apiKey`, written into the device config in plaintext exactly
 *   like slice-4 credential delivery writes `provider.<id>.apiKey`: the
 *   device config file is the only channel, and the key is sealed on the
 *   hub right up to the moment of delivery.
 * - The config file is never clobbered when it is not valid JSON, or when
 *   `providers` is not an object: delivery refuses instead.
 * - `writeOpenTerminalFile` discards the upstream response body without
 *   parsing it (see `open-terminal.ts`): overwriting a file answers with a
 *   patch of the previous content, which can carry fragments of the device
 *   user's own keys. The file read transiently brings the device's config
 *   content into hub memory; it is parsed, merged and discarded inside this
 *   module and no caller ever sees it.
 *
 * Scope limits (deliberate, see the doc): the config file is global to the
 * device user, so a delivered endpoint is device-wide and persistent until
 * removed — it is not scoped to one org, conversation or run. Explicit
 * deliver/remove in the Providers tab is the mechanism; remote runs then
 * use the delivered endpoint exactly as they would use one the device user
 * configured by hand.
 */
import type { Db } from '../db.js'
import {
  canonicalLocalProviderJson,
  readOpenAiModels,
  type LocalProviderConfigEntry,
} from '../local-providers.js'
import {
  fetchJsonOnDevice,
  readOpenTerminalFile,
  writeOpenTerminalFile,
  OpenTerminalRequestError,
  type OpenTerminalConfig,
} from './open-terminal.js'
import { withDeviceConfigLock } from './delivery-lock.js'
import { resolveOpencodeConfigPath } from './credentials.js'
import {
  deliveredSettingsFingerprint,
  deliveryFingerprint,
  matchesDeliveryFingerprint,
} from './delivery-fingerprint.js'

/**
 * The device's OpenCode config cannot be merged safely (not valid JSON, or
 * a `providers` entry with an unexpected shape). Callers map this to a 422:
 * the file is left exactly as it is.
 */
export class DeviceLocalProviderConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DeviceLocalProviderConfigError'
  }
}

/** Stored fingerprint of a local-provider entry's canonical JSON. */
export function localProviderHash(entry: LocalProviderConfigEntry): string {
  return deliveryFingerprint(canonicalLocalProviderJson(entry))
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
 * Merge one local-provider entry into an OpenCode config file's text, under
 * `providers.<id>`.
 *
 * `configText` is the file's current content (`null` when the file does not
 * exist yet). `deliveredHash` is the stored fingerprint of an entry this org previously
 * delivered to this device (null when none was): an existing entry whose hash
 * matches it is the hub's own old entry and may be replaced (re-deliver
 * after editing the endpoint); any other existing entry — under `providers`
 * or as a legacy `provider.<id>` entry — is the device user's own and
 * delivery refuses with `already-present`. Every other field in the file is
 * preserved.
 *
 * With `options.force` (the hub-wins override, docs/providers-models.md),
 * a device-owned entry is replaced instead of refused, and a legacy
 * `provider.<id>` entry is removed so the delivered `providers` entry
 * is the one that takes effect; the result carries `overrode: true`.
 * Force never relaxes the shape guards: entries that are not objects
 * still throw.
 */
export function mergeLocalProvider(
  configText: string | null,
  provider: string,
  entry: LocalProviderConfigEntry,
  deliveredHash: string | null,
  options?: { force?: boolean },
): MergeResult {
  const config = parseOpencodeConfig(configText)
  const providers = config.providers
  if (providers !== undefined && !isRecord(providers)) {
    throw new DeviceLocalProviderConfigError(
      'device OpenCode config has a "providers" entry that is not an object; refusing to overwrite it',
    )
  }
  let overrode = false
  // A legacy `provider.<id>` entry is the device user's own endpoint for
  // this provider (OpenCode v2 still honours it). The hub never writes the
  // legacy shape, and refuses to shadow it with a `providers` entry —
  // unless forced, in which case the legacy entry is removed outright:
  // leaving it would keep the device user's endpoint in effect and the
  // "hub wins" delivery would silently not win.
  const legacy = config.provider
  if (legacy !== undefined && !isRecord(legacy)) {
    throw new DeviceLocalProviderConfigError(
      'device OpenCode config has a "provider" entry that is not an object; refusing to overwrite it',
    )
  }
  if (isRecord(legacy) && legacy[provider] !== undefined) {
    if (!options?.force) return { status: 'already-present', json: null }
    delete legacy[provider]
    if (Object.keys(legacy).length === 0) delete config.provider
    overrode = true
  }
  let target = providers
  if (target === undefined) {
    target = {}
    config.providers = target
  }
  const existing = target[provider]
  if (existing !== undefined) {
    if (!isRecord(existing)) {
      throw new DeviceLocalProviderConfigError(
        `device OpenCode config has a "providers.${provider}" entry that is not an object; refusing to overwrite it`,
      )
    }
    if (!matchesDeliveryFingerprint(canonicalLocalProviderJson(existing), deliveredHash)) {
      if (!options?.force) return { status: 'already-present', json: null }
      overrode = true
    }
    // The hub's own previously delivered entry: replace it in place.
  }
  target[provider] = entry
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
 * Remove a previously delivered local-provider entry from an OpenCode
 * config file's text.
 *
 * `deliveredHash` is the stored fingerprint of the entry the hub delivered. The entry
 * is deleted only when the on-device value still hashes to it; `changed`
 * means the device user replaced the entry meanwhile and removal refuses
 * rather than deleting their endpoint. `absent` means the file holds no
 * entry for the provider (already removed, or never delivered). An empty
 * `providers` object is pruned. A legacy `provider.<id>` entry is never
 * touched.
 *
 * With `options.force` (the hub-wins override), a `changed` entry is
 * deleted anyway and the result carries `overrode: true`.
 */
export function removeLocalProvider(
  configText: string | null,
  provider: string,
  deliveredHash: string,
  options?: { force?: boolean },
): RemoveResult {
  const config = parseOpencodeConfig(configText)
  const providers = config.providers
  if (!isRecord(providers)) return { status: 'absent', json: null }
  const existing = providers[provider]
  if (existing === undefined) return { status: 'absent', json: null }
  if (!isRecord(existing)) {
    throw new DeviceLocalProviderConfigError(
      `device OpenCode config has a "providers.${provider}" entry that is not an object; refusing to overwrite it`,
    )
  }
  const overrode = !matchesDeliveryFingerprint(canonicalLocalProviderJson(existing), deliveredHash)
  if (overrode && !options?.force) {
    return { status: 'changed', json: null }
  }
  delete providers[provider]
  if (Object.keys(providers).length === 0) delete config.providers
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
    throw new DeviceLocalProviderConfigError(
      'device OpenCode config is not valid JSON; refusing to overwrite it',
    )
  }
  if (!isRecord(parsed)) {
    throw new DeviceLocalProviderConfigError(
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
      throw new DeviceLocalProviderConfigError(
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
 * The stored fingerprint of a delivery. It is read and written while the
 * device's config is locked, because a run that starts meanwhile updates both
 * the entry and its fingerprint ({@link refreshDeliveredContextSizes}).
 */
export interface DeliveryRecord {
  load: () => Promise<string | null>
  save?: () => Promise<void>
}

/**
 * Deliver one local-provider entry to a device's OpenCode config.
 *
 * Returns `already-present` when the device already holds its own entry for
 * the provider (nothing written); the caller reports that as a 409. With
 * `options.force` a device-owned entry is replaced instead and the result
 * carries `overrode: true`.
 */
export async function deliverLocalProviderToDevice(
  config: OpenTerminalConfig,
  provider: string,
  entry: LocalProviderConfigEntry,
  delivery: DeliveryRecord,
  options?: { force?: boolean },
): Promise<{ configPath: string; status: MergeStatus; overrode?: boolean }> {
  return withDeviceConfigLock(config, async () => {
    const configPath = await resolveOpencodeConfigPath(config)
    const existing = await readDeviceConfig(config, configPath)
    const merged = mergeLocalProvider(existing, provider, entry, await delivery.load(), options)
    if (merged.status === 'already-present' || merged.json === null) {
      return { configPath, status: 'already-present' }
    }
    await writeOpenTerminalFile(config, configPath, merged.json)
    await delivery.save?.()
    return { configPath, status: 'merged', ...(merged.overrode ? { overrode: true } : {}) }
  })
}

/**
 * Remove a previously delivered local-provider entry from a device's
 * OpenCode config.
 *
 * `changed` means the on-device entry is no longer the delivered one;
 * `absent` means the file already holds no entry for the provider. With
 * `options.force` a changed entry is removed anyway (`overrode: true`).
 */
export async function removeDeliveredLocalProviderFromDevice(
  config: OpenTerminalConfig,
  provider: string,
  delivery: DeliveryRecord,
  options?: { force?: boolean },
): Promise<{ status: RemoveStatus; overrode?: boolean }> {
  return withDeviceConfigLock(config, async () => {
    const configPath = await resolveOpencodeConfigPath(config)
    const existing = await readDeviceConfig(config, configPath)
    const deliveredHash = await delivery.load()
    if (existing === null || deliveredHash === null) return { status: 'absent' }
    const removed = removeLocalProvider(existing, provider, deliveredHash, options)
    if (removed.status !== 'removed' || removed.json === null) return { status: removed.status }
    await writeOpenTerminalFile(config, configPath, removed.json)
    return { status: 'removed', ...(removed.overrode ? { overrode: true } : {}) }
  })
}

/**
 * Bring the delivered model entries up to date, and return the context sizes
 * by model value (`<provider>/<model>`). An Unsloth entry also takes the
 * models Unsloth has now; a custom endpoint keeps the ones that were typed in.
 *
 * OpenCode takes a model's size from its config entry and assumes 200,000
 * when there is none, and it compacts by that number. Only the device can
 * reach its own model server, and the size changes whenever the model is
 * loaded again, so this asks through the device right before each run.
 * `model` limits the work to the provider the run uses; null means the
 * agent's default, which can be any of them.
 *
 * Only an entry that is exactly what the hub wrote is touched. Nothing here
 * may fail a run: a size that cannot be read is left out of the result.
 */
export async function refreshDeliveredContextSizes(
  db: Db,
  config: OpenTerminalConfig,
  input: { orgId: string; deviceId: string; model: string | null },
): Promise<Record<string, number>> {
  const rows = await db.all<{ provider: string; kind: 'unsloth' | 'custom' }>(
    `SELECT provider, kind FROM device_local_providers
      WHERE org_id = $1 AND device_id = $2 AND delivered_sha256 IS NOT NULL
        AND kind IN ('unsloth', 'custom')
      ORDER BY provider`,
    [input.orgId, input.deviceId],
  )
  const sizes: Record<string, number> = {}
  for (const { provider, kind } of rows) {
    if (input.model !== null && !input.model.startsWith(`${provider}/`)) continue
    try {
      await withDeviceConfigLock(config, async () => {
        const row = await db.get<{ delivered_sha256: string | null }>(
          `SELECT delivered_sha256 FROM device_local_providers
            WHERE org_id = $1 AND device_id = $2 AND provider = $3`,
          [input.orgId, input.deviceId, provider],
        )
        const configPath = await resolveOpencodeConfigPath(config)
        const fileText = await readDeviceConfig(config, configPath)
        const file = parseOpencodeConfig(fileText)
        const entry = isRecord(file.providers) ? file.providers[provider] : undefined
        if (
          !row?.delivered_sha256 ||
          !isRecord(file.providers) ||
          !isRecord(entry) ||
          !isRecord(entry.settings) ||
          !isRecord(entry.models) ||
          !matchesDeliveryFingerprint(canonicalLocalProviderJson(entry), row.delivered_sha256)
        ) {
          return
        }
        const { baseURL, apiKey } = entry.settings
        const { models: served, servedContextLengths } = readOpenAiModels(
          await fetchJsonOnDevice(
            config,
            `${String(baseURL)}/models`,
            typeof apiKey === 'string' ? apiKey : undefined,
          ),
          kind,
          provider,
        )
        const models: Record<string, unknown> = {}
        const found: Record<string, number> = {}
        const listed =
          kind === 'unsloth' && served.length > 0
            ? served.map((model) => model.id.slice(provider.length + 1))
            : Object.keys(entry.models)
        for (const id of listed) {
          const context = servedContextLengths.get(`${provider}/${id}`)
          models[id] = context === undefined ? {} : { limit: { context } }
          if (context !== undefined) found[`${provider}/${id}`] = context
        }
        const next = { ...entry, models }
        const entryText = canonicalLocalProviderJson(entry)
        const nextText = canonicalLocalProviderJson(next)
        if (nextText === entryText) {
          Object.assign(sizes, found)
          return
        }
        // Asking the model server takes seconds; do not write over an edit
        // somebody saved meanwhile. The next run tries again.
        if ((await readDeviceConfig(config, configPath)) !== fileText) return
        file.providers[provider] = next
        // Stored first, so an entry is never on the device without its fingerprint.
        await db.run(
          `UPDATE device_local_providers SET delivered_sha256 = $1
            WHERE org_id = $2 AND device_id = $3 AND provider = $4`,
          [
            [
              // A changed model list is part of what was sent, so it counts as sent.
              // Built from the computer's entry: an unsent change in the hub stays out of date.
              listed.join('\n') === Object.keys(entry.models).join('\n')
                ? deliveredSettingsFingerprint(row.delivered_sha256)
                : deliveryFingerprint(
                    canonicalLocalProviderJson({
                      ...next,
                      models: Object.fromEntries(listed.map((id) => [id, {}])),
                    }),
                  ),
              deliveryFingerprint(entryText),
              deliveryFingerprint(nextText),
            ].join('+'),
            input.orgId,
            input.deviceId,
            provider,
          ],
        )
        await writeOpenTerminalFile(config, configPath, `${JSON.stringify(file, null, 2)}\n`)
        if (kind === 'unsloth') {
          await db.run(
            `UPDATE device_local_providers SET models_json = $1
              WHERE org_id = $2 AND device_id = $3 AND provider = $4`,
            [JSON.stringify(listed), input.orgId, input.deviceId, provider],
          )
        }
        Object.assign(sizes, found)
      })
    } catch (err) {
      console.warn(`[local-providers] could not check the context size for ${provider}:`, err instanceof Error ? err.message : err)
    }
  }
  return sizes
}
