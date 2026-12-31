/**
 * Agent health probe for `open-terminal` devices.
 *
 * A device without OpenCode (or with an unreachable agent endpoint) must fail
 * at conversation creation with a clear error instead of mid-turn, so the
 * probe runs before a conversation is created on such a device (see
 * `src/routes/conversations.ts`) and backs the Devices panel health badge
 * (`GET /api/devices/:deviceId/health`).
 *
 * The probe is the device's existing `GET /agents?provider=…` discovery
 * (`src/device/open-terminal.ts`): Open Terminal spawns the agent CLI and
 * reports `available: false` with a human `error` when it is not installed
 * or cannot start — including the "No models are available" case, when
 * OpenCode is installed but has no provider credential on the device, since
 * a turn would fail there anyway. An older Open Terminal without the agents
 * endpoint answers 404 and is reported as unsupported rather than down.
 *
 * Results are cached in memory for a minute (keyed by device origin + org +
 * provider + a fingerprint of the device token) with in-flight
 * de-duplication, so creating several conversations
 * — or loading the Devices panel — does not re-probe a device every time,
 * and a dead device is bounded by the probe timeout instead of hanging the
 * request. The cache holds no token and no device URL beyond the key — the
 * token enters the key only as a truncated SHA-256 fingerprint, which is
 * what makes a corrected token take effect immediately instead of after
 * the TTL. The probe itself decrypts the stored token in memory only,
 * like every other device call.
 */
import { createHash } from 'node:crypto'
import {
  DEVICE_PROBE_TIMEOUT_MS,
  OpenTerminalRequestError,
  isOpenTerminalUnreachableError,
  isTransientOpenTerminalError,
  listOpenTerminalAgents,
  type OpenTerminalAgent,
  type OpenTerminalConfig,
} from './open-terminal.js'

/** Fail-fast timeout for one health probe (~4.5s) so offline/blackholed hosts never stall UI tabs. */
export const AGENT_HEALTH_PROBE_TIMEOUT_MS = DEVICE_PROBE_TIMEOUT_MS

/** Fast retry delay (600ms) for one transient transport blip on a previously online device. */
export const AGENT_HEALTH_TRANSIENT_RETRY_DELAY_MS = 600

/** Minimum remaining timeout budget required before attempting a transient retry. */
const MIN_TRANSIENT_RETRY_ATTEMPT_MS = 200

/** How long a health probe result is reused (success and failure alike). */
export const AGENT_HEALTH_CACHE_TTL_MS = 60_000

/**
 * Short negative-cache window for transport-unreachable (offline / blackholed)
 * devices, shared across `/health`, `/providers`, and `/agents` probes so
 * switching Settings tabs never spawns repeated stalled sockets.
 */
export const DEVICE_UNREACHABLE_CACHE_TTL_MS = 20_000

const MAX_CACHE_ENTRIES = 2_048

export interface AgentHealth {
  /** Whether the agent can run a turn on this device right now. */
  available: boolean
  /** Whether the device itself answered, even if its agent cannot run. */
  reachable: boolean
  /** Human reason when `available` is false (never contains a token). */
  error?: string
}

export interface AgentHealthOptions {
  /** Agent provider id on the device; defaults to `opencode`. */
  provider?: string
  /** `x-user-id` scope value: the MoreHelm org id. */
  owner?: string
  /** Optional device id to bind the shared unreachable negative cache per `(orgId, deviceId)`. */
  deviceId?: string
  /** Override the probe timeout. */
  timeoutMs?: number
  /** Bypass cached health and unreachable negative-cache entries. */
  force?: boolean
  /** Optional abort signal forwarded to the underlying HTTP request. */
  signal?: AbortSignal
  /**
   * When true (device was previously `'online'`), perform 1 fast automatic
   * retry after `transientRetryDelayMs` on transient transport blips
   * (`ECONNRESET`, `ETIMEDOUT`, `UND_ERR_SOCKET`, `fetch failed`) within the
   * overall `timeoutMs` budget before marking the device offline.
   */
  retryTransient?: boolean
  /** Override the delay before the single transient retry (default 600ms). */
  transientRetryDelayMs?: number
}

export interface DeviceUnreachableKey {
  orgId: string
  deviceId?: string
  baseUrl: string
  token?: string
}

export interface CachedUnreachableEntry {
  error: string
  cachedAt: number
  expiresAt: number
}

interface CacheEntry {
  at: number
  result: Promise<AgentHealth>
  /** True once the settled probe reported `reachable: false`, so recovery evicts only stale offline entries. */
  settledUnreachable?: boolean
}

const cache = new Map<string, CacheEntry>()
const unreachableCache = new Map<string, CachedUnreachableEntry>()
const inFlightAgentProbes = new Map<string, Promise<OpenTerminalAgent[]>>()

function tokenFingerprintOf(token: string | undefined): string {
  return createHash('sha256')
    .update(token ?? '')
    .digest('hex')
    .slice(0, 16)
}

function unreachableKeyString(target: DeviceUnreachableKey): string {
  return `${target.orgId}\n${target.deviceId ?? ''}\n${target.baseUrl}\n${tokenFingerprintOf(target.token)}`
}

function boundCacheSize<K, V>(map: Map<K, V>): void {
  while (map.size >= MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/**
 * Look up a still-valid negative-cache entry for an unreachable device.
 * Returns `null` when absent or expired.
 */
export function getCachedDeviceUnreachable(
  target: DeviceUnreachableKey,
  now = Date.now(),
): CachedUnreachableEntry | null {
  const key = unreachableKeyString(target)
  const entry = unreachableCache.get(key)
  if (!entry) return null
  if (now >= entry.expiresAt) {
    unreachableCache.delete(key)
    return null
  }
  return entry
}

/** Record that a device was transport-unreachable for the short negative-cache window. */
export function markDeviceUnreachable(
  target: DeviceUnreachableKey,
  error: string,
  now = Date.now(),
): void {
  const key = unreachableKeyString(target)
  if (!unreachableCache.has(key)) boundCacheSize(unreachableCache)
  unreachableCache.set(key, {
    error,
    cachedAt: now,
    expiresAt: now + DEVICE_UNREACHABLE_CACHE_TTL_MS,
  })
}

/**
 * Clear the unreachable negative cache for a device that answered (or reconnected),
 * and evict any settled offline health-cache entries for that `(baseUrl, orgId, token)`
 * without disturbing healthy or in-flight probes.
 */
export function markDeviceReachable(target: DeviceUnreachableKey): void {
  unreachableCache.delete(unreachableKeyString(target))
  if (target.deviceId) {
    unreachableCache.delete(
      unreachableKeyString({
        orgId: target.orgId,
        baseUrl: target.baseUrl,
        token: target.token,
      }),
    )
  }
  const fp = tokenFingerprintOf(target.token)
  const prefix = `${target.baseUrl}\n${target.orgId}\n`
  const suffix = `\n${fp}`
  for (const [key, entry] of cache.entries()) {
    if (entry.settledUnreachable && key.startsWith(prefix) && key.endsWith(suffix)) {
      cache.delete(key)
    }
  }
}

/**
 * Deduplicate in-flight `GET /agents` discovery probes for the same
 * `(orgId, deviceId, baseUrl, provider, token)` so simultaneous `/health`,
 * `/providers`, and `/agents` calls share one bounded socket instead of opening
 * parallel blackholed connections. Clears immediately on settlement so online
 * devices always see fresh data on sequential requests.
 */
export function probeOpenTerminalAgents(
  config: OpenTerminalConfig,
  options: {
    provider?: string
    owner?: string
    deviceId?: string
    timeoutMs?: number
    force?: boolean
    signal?: AbortSignal
    /** Internal: defer negative-cache writes while a single transient retry is still pending. */
    skipNegativeCacheOnError?: boolean
  } = {},
): Promise<OpenTerminalAgent[]> {
  const provider = options.provider ?? 'opencode'
  const owner = options.owner ?? ''
  const fp = tokenFingerprintOf(config.token)
  const unreachableTarget: DeviceUnreachableKey = {
    orgId: owner,
    deviceId: options.deviceId,
    baseUrl: config.baseUrl,
    token: config.token,
  }
  const inFlightKey = `${owner}\n${options.deviceId ?? ''}\n${config.baseUrl}\n${provider}\n${fp}`

  if (!options.force && !options.signal && !options.skipNegativeCacheOnError) {
    const existing = inFlightAgentProbes.get(inFlightKey)
    if (existing) return existing
  }

  const run = listOpenTerminalAgents(config, {
    provider,
    owner: owner || undefined,
    timeoutMs: options.timeoutMs ?? AGENT_HEALTH_PROBE_TIMEOUT_MS,
    signal: options.signal,
  }).then(
    (agents) => {
      markDeviceReachable(unreachableTarget)
      return agents
    },
    (err: unknown) => {
      // Caller-initiated cancellation via AbortSignal says nothing about
      // whether the device is reachable; never poison the shared negative cache.
      if (options.signal?.aborted) {
        throw err
      }
      if (isOpenTerminalUnreachableError(err)) {
        if (!options.skipNegativeCacheOnError) {
          markDeviceUnreachable(
            unreachableTarget,
            err instanceof Error ? err.message : 'open-terminal is unreachable',
          )
        }
      } else if (err instanceof OpenTerminalRequestError && !err.unreachable) {
        markDeviceReachable(unreachableTarget)
      }
      throw err
    },
  )

  if (!options.force && !options.signal && !options.skipNegativeCacheOnError) {
    inFlightAgentProbes.set(inFlightKey, run)
    void run.then(
      () => {
        if (inFlightAgentProbes.get(inFlightKey) === run) inFlightAgentProbes.delete(inFlightKey)
      },
      () => {
        if (inFlightAgentProbes.get(inFlightKey) === run) inFlightAgentProbes.delete(inFlightKey)
      },
    )
  }

  return run
}

/**
 * Probe one device's agent and report whether it can run a turn.
 *
 * Never throws: every failure mode is an `{available: false, error}` result
 * so callers can turn it into a 400 or a UI badge without a 5xx.
 */
export async function checkOpenTerminalAgentHealth(
  config: OpenTerminalConfig,
  options: AgentHealthOptions = {},
): Promise<AgentHealth> {
  const provider = options.provider ?? 'opencode'
  const owner = options.owner ?? ''
  const tokenFingerprint = tokenFingerprintOf(config.token)
  const key = `${config.baseUrl}\n${owner}\n${provider}\n${tokenFingerprint}`
  const unreachableTarget: DeviceUnreachableKey = {
    orgId: owner,
    deviceId: options.deviceId,
    baseUrl: config.baseUrl,
    token: config.token,
  }
  const now = Date.now()

  if (!options.force) {
    const cached = cache.get(key)
    if (cached && now - cached.at < AGENT_HEALTH_CACHE_TTL_MS) return cached.result

    const negative = getCachedDeviceUnreachable(unreachableTarget, now)
    if (negative) {
      return {
        available: false,
        reachable: false,
        error: negative.error,
      }
    }
  } else {
    cache.delete(key)
    unreachableCache.delete(unreachableKeyString(unreachableTarget))
    if (options.deviceId) {
      unreachableCache.delete(
        unreachableKeyString({
          orgId: owner,
          baseUrl: config.baseUrl,
          token: config.token,
        }),
      )
    }
  }

  const runHealth = probe(
    config,
    provider,
    owner,
    options.deviceId,
    options.timeoutMs,
    options.force,
    options.signal,
    options.retryTransient,
    options.transientRetryDelayMs,
  ).catch(
    (err: unknown): AgentHealth => ({
      available: false,
      reachable: false,
      error: err instanceof Error ? err.message : 'agent health probe failed',
    }),
  )

  if (options.signal) {
    return runHealth.then((health) => {
      // Never poison the shared 60s health cache with a caller-aborted probe.
      if (!options.signal?.aborted) {
        const settledEntry: CacheEntry = {
          at: Date.now(),
          result: Promise.resolve(health),
          ...(health.reachable ? {} : { settledUnreachable: true }),
        }
        if (!cache.has(key)) boundCacheSize(cache)
        cache.set(key, settledEntry)
      }
      return health
    })
  }

  const entry: CacheEntry = {
    at: now,
    result: Promise.resolve({ available: false, reachable: false }),
  }
  entry.result = runHealth.then((health) => {
    if (!health.reachable) entry.settledUnreachable = true
    return health
  })
  // A stale entry is replaced by the next probe for the same key, so the map
  // holds at most one entry per (device, org, provider).
  if (!cache.has(key)) boundCacheSize(cache)
  cache.set(key, entry)
  return entry.result
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false
  if (ms <= 0) return true
  return await new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function probe(
  config: OpenTerminalConfig,
  provider: string,
  owner: string,
  deviceId?: string,
  timeoutMs?: number,
  force?: boolean,
  signal?: AbortSignal,
  retryTransient = false,
  transientRetryDelayMs = AGENT_HEALTH_TRANSIENT_RETRY_DELAY_MS,
): Promise<AgentHealth> {
  const budgetMs = timeoutMs ?? AGENT_HEALTH_PROBE_TIMEOUT_MS
  const startedAt = Date.now()
  const unreachableTarget: DeviceUnreachableKey = {
    orgId: owner,
    deviceId,
    baseUrl: config.baseUrl,
    token: config.token,
  }

  let agents: OpenTerminalAgent[]
  try {
    agents = await probeOpenTerminalAgents(config, {
      provider,
      owner: owner || undefined,
      deviceId,
      timeoutMs: budgetMs,
      force,
      signal,
      skipNegativeCacheOnError: retryTransient,
    })
  } catch (err) {
    const elapsedMs = Date.now() - startedAt
    const retryDelay = Math.max(0, transientRetryDelayMs)
    const remainingBudgetMs = budgetMs - elapsedMs - retryDelay
    const canRetryTransient =
      retryTransient &&
      !signal?.aborted &&
      isTransientOpenTerminalError(err) &&
      remainingBudgetMs >= MIN_TRANSIENT_RETRY_ATTEMPT_MS

    if (canRetryTransient) {
      const slept = await sleepAbortable(retryDelay, signal)
      if (slept && !signal?.aborted) {
        const remainingAfterSleepMs = Math.max(
          MIN_TRANSIENT_RETRY_ATTEMPT_MS,
          budgetMs - (Date.now() - startedAt),
        )
        try {
          agents = await probeOpenTerminalAgents(config, {
            provider,
            owner: owner || undefined,
            deviceId,
            timeoutMs: remainingAfterSleepMs,
            force: true,
            signal,
          })
          return evaluateAgentHealth(agents, provider)
        } catch (retryErr) {
          return formatProbeError(retryErr)
        }
      }
    }

    if (retryTransient && !signal?.aborted && isOpenTerminalUnreachableError(err)) {
      markDeviceUnreachable(
        unreachableTarget,
        err instanceof Error ? err.message : 'open-terminal is unreachable',
      )
    }
    return formatProbeError(err)
  }
  return evaluateAgentHealth(agents, provider)
}

function formatProbeError(err: unknown): AgentHealth {
  if (isNotFound(err)) {
    return {
      available: false,
      reachable: true,
      error: 'this device does not support agent discovery (older Open Terminal?)',
    }
  }
  if (err instanceof OpenTerminalRequestError && err.kind === 'bad_request') {
    return {
      available: false,
      reachable: true,
      error: err.message,
    }
  }
  return {
    available: false,
    reachable: false,
    error: err instanceof Error ? err.message : 'agent discovery failed',
  }
}

function evaluateAgentHealth(agents: OpenTerminalAgent[], provider: string): AgentHealth {
  const entry = agents.find((agent) => agent.id === provider)
  if (!entry) {
    return { available: false, reachable: true, error: `agent "${provider}" is not installed on this device` }
  }
  // Claude and Codex are listed because they are set up there. Listing their
  // models can time out on a busy computer, so a failure is left to the first turn.
  if (!entry.available && !provider.startsWith('acp-')) {
    return {
      available: false,
      reachable: true,
      error: entry.error ?? `agent "${provider}" is not available on this device`,
    }
  }
  return { available: true, reachable: true }
}

function isNotFound(err: unknown): boolean {
  return (
    err !== null &&
    typeof err === 'object' &&
    'kind' in err &&
    (err as { kind?: unknown }).kind === 'not_found'
  )
}

/** Test-only: drop every cached probe result and unreachable negative-cache entry. */
export function clearAgentHealthCache(): void {
  cache.clear()
  unreachableCache.clear()
  inFlightAgentProbes.clear()
}

/** Drop every cached unreachable-device negative-cache entry. */
export function clearDeviceUnreachableCache(): void {
  unreachableCache.clear()
}
