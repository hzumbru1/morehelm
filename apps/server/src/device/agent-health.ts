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
  listOpenTerminalAgents,
  type OpenTerminalConfig,
} from './open-terminal.js'

/** Timeout for one health probe. The device caches discovery for 30 s, but a
 * cold probe spawns the agent CLI and can take seconds, so this is longer
 * than the plain REST timeout while still bounding a dead device. */
export const AGENT_HEALTH_PROBE_TIMEOUT_MS = 15_000

/** How long a probe result is reused (success and failure alike). */
export const AGENT_HEALTH_CACHE_TTL_MS = 60_000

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
  /** Override the probe timeout. */
  timeoutMs?: number
}

interface CacheEntry {
  at: number
  result: Promise<AgentHealth>
}

const cache = new Map<string, CacheEntry>()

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
  const tokenFingerprint = createHash('sha256')
    .update(config.token ?? '')
    .digest('hex')
    .slice(0, 16)
  const key = `${config.baseUrl}\n${owner}\n${provider}\n${tokenFingerprint}`
  const now = Date.now()
  const cached = cache.get(key)
  if (cached && now - cached.at < AGENT_HEALTH_CACHE_TTL_MS) return cached.result

  const result = probe(config, provider, owner, options.timeoutMs).catch(
    (err: unknown): AgentHealth => ({
      available: false,
      reachable: false,
      error: err instanceof Error ? err.message : 'agent health probe failed',
    }),
  )
  // A stale entry is replaced by the next probe for the same key, so the map
  // holds at most one entry per (device, org, provider).
  cache.set(key, { at: now, result })
  return result
}

async function probe(
  config: OpenTerminalConfig,
  provider: string,
  owner: string,
  timeoutMs?: number,
): Promise<AgentHealth> {
  let agents
  try {
    agents = await listOpenTerminalAgents(config, {
      provider,
      owner: owner || undefined,
      timeoutMs: timeoutMs ?? AGENT_HEALTH_PROBE_TIMEOUT_MS,
    })
  } catch (err) {
    if (isNotFound(err)) {
      return {
        available: false,
        reachable: true,
        error: 'this device does not support agent discovery (older Open Terminal?)',
      }
    }
    return {
      available: false,
      reachable: false,
      error: err instanceof Error ? err.message : 'agent discovery failed',
    }
  }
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

/** Test-only: drop every cached probe result. */
export function clearAgentHealthCache(): void {
  cache.clear()
}
