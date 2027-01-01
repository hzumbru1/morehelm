/**
 * Local provider/model discovery: ask the hub's own OpenCode for its model
 * catalog over ACP, the same way Open Terminal discovers it on a remote
 * device (`open_terminal/agents/acp.py`).
 *
 * The probe spawns `opencode acp` transiently (never a long-lived server),
 * runs `initialize` + `session/new`, and reads the `model` session config
 * option from the `session/new` response — the same option a run later sets
 * with `session/set_config_option` (see `src/acp/acp.ts`). Providers are
 * derived by grouping the option values (`<provider>/<model>`) because
 * OpenCode's `GET /api/provider` can be empty while models exist.
 *
 * A machine with no provider credentials has no models at all: OpenCode
 * answers `session/new` with "No models are available" until a key exists
 * (via `opencode auth login` on the host, or a credential stored in
 * Settings → Providers, which the caller injects through `extraEnv`).
 */
import {
  CLIENT_METHODS,
  ClientApp,
  PROTOCOL_VERSION,
  ndJsonStream,
  type SessionConfigSelectOption,
} from '@agentclientprotocol/sdk'
import {
  GOOGLE_AI_PLAN_DISPLAY_NAME,
  GOOGLE_AI_PLAN_PROVIDER_ID,
  type DeviceProvider,
  type DeviceProviders,
  type ProviderModel,
} from '@morehelm/shared'
import {
  resolveAcpCommand,
  spawnLocalAcpProcess,
  flattenSessionConfigOptionValues,
  toReadable,
  toWritable,
  type AcpProcess,
} from './acp.js'

/** How long the whole probe may take (matches Open Terminal's probe budget). */
export const DISCOVER_TIMEOUT_MS = 20_000

export interface DiscoverLocalModelsOptions {
  /** Agent command; defaults to `ACP_COMMAND` or `opencode acp`. */
  command?: string
  /** Working directory for the spawned agent (the hub's cwd by default). */
  cwd?: string
  /**
   * Extra environment for the probe child — the org's stored provider
   * credentials, so discovery reflects what the hub can actually run
   * (see `src/providers.ts`). The child env is otherwise the same
   * secret-free allowlist as a run (see `buildAcpChildEnv`).
   */
  extraEnv?: Record<string, string>
  /** Override the probe timeout. */
  timeoutMs?: number
}

/**
 * Discover the hub's providers/models.
 *
 * Throws a short human-readable error when discovery fails (agent missing,
 * no models available, timeout); the route turns that into the response's
 * `error` field instead of a 500, so the UI can explain what to do next.
 */
export async function discoverLocalModels(
  options: DiscoverLocalModelsOptions = {},
): Promise<DeviceProviders> {
  const timeoutMs = options.timeoutMs ?? DISCOVER_TIMEOUT_MS
  const command = resolveAcpCommand({ command: options.command })
  const cwd = options.cwd ?? process.cwd()
  let proc: AcpProcess | null = null
  try {
    proc = spawnLocalAcpProcess(command, cwd, options.extraEnv ?? {})
    const outcome = await withTimeout(runProbe(proc, cwd), timeoutMs, 'model discovery')
    return {
      deviceId: 'local',
      providers: outcome.providers,
      defaultModel: outcome.defaultModel,
      ...(outcome.warnings.length > 0 ? { warnings: outcome.warnings } : {}),
    }
  } catch (err) {
    throw new Error(describeDiscoveryError(err))
  } finally {
    if (proc) {
      try {
        proc.kill('SIGTERM')
      } catch {
        /* already gone */
      }
      await proc.waitForExit(1_000).catch(() => undefined)
    }
  }
}

async function runProbe(
  proc: AcpProcess,
  cwd: string,
): Promise<{ providers: DeviceProvider[]; defaultModel: string | null; warnings: string[] }> {
  const warnings: string[] = []
  const clientApp = new ClientApp({ name: 'morehelm' })
  clientApp.onRequest(CLIENT_METHODS.session_request_permission, async () => ({
    outcome: { outcome: 'cancelled' },
  }))

  const stream = ndJsonStream(toWritable(proc.stdin), toReadable(proc.stdout))
  const connection = clientApp.connect(stream)
  try {
    const exited = new Promise<never>((_resolve, reject) => {
      proc.onError((err: Error) => reject(err))
      proc.onExit((code, signal) => {
        reject(
          new Error(
            `agent exited before finishing (code ${code ?? 'null'}, signal ${signal ?? 'none'})`,
          ),
        )
      })
    })
    const initialize = await Promise.race([
      connection.agent.request('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        clientInfo: { name: 'morehelm', version: '0.0.0' },
      }),
      exited,
    ])
    // Version tolerance (docs/providers-models.md, "Version
    // tolerance"): a protocol-version mismatch WARNS and continues,
    // exactly like the run path, which records the version the agent
    // reports and proceeds (see recordInitialize in acp.ts). Refusing
    // here used to fail the device's whole provider/model discovery
    // over a skew the run itself would have tolerated — a hard break
    // for a condition that corrupts nothing. The session below either
    // works (the skew is benign) or fails on its own terms, which the
    // caller reports as a discovery error as before.
    if (initialize.protocolVersion !== PROTOCOL_VERSION) {
      warnings.push(
        `the agent speaks ACP protocol version ${initialize.protocolVersion} while the hub speaks ${PROTOCOL_VERSION}; ` +
          'discovery continued anyway — if the agent misbehaves, update the agent or the hub so the versions line up',
      )
    }

    const session = await Promise.race([
      connection.agent.buildSession(cwd).start(),
      exited,
    ])
    try {
      const configOptions = session.newSessionResponse.configOptions ?? []
      const modelOption = configOptions.find(
        (option) => option.category === 'model' || option.id === 'model',
      )
      if (!modelOption || modelOption.type !== 'select') {
        throw new Error('this agent does not advertise a model selector')
      }
      const values = flattenSessionConfigOptionValues(modelOption)
      if (values.length === 0) throw new Error('No models are available')
      return {
        providers: groupModels(values),
        defaultModel:
          modelOption.currentValue && modelOption.currentValue.length > 0
            ? modelOption.currentValue
            : null,
        warnings,
      }
    } finally {
      try {
        session.dispose()
      } catch {
        /* already disposed */
      }
    }
  } finally {
    try {
      connection.close()
    } catch {
      /* already closed */
    }
  }
}

/** Group advertised `provider/model` values into providers, in listed order. */
export function groupModels(values: SessionConfigSelectOption[]): DeviceProvider[] {
  const byProvider = new Map<string, { name: string; models: ProviderModel[] }>()
  for (const option of values) {
    const value = typeof option.value === 'string' ? option.value : ''
    if (!value) continue
    const slash = value.indexOf('/')
    const providerId = slash > 0 ? value.slice(0, slash) : value
    // The advertised name is kept whole ("Anthropic / Claude Test"); only
    // the provider's display name is taken from its "Provider / " prefix.
    const name = typeof option.name === 'string' ? option.name : value
    const providerName =
      providerId === GOOGLE_AI_PLAN_PROVIDER_ID
        ? GOOGLE_AI_PLAN_DISPLAY_NAME
        : name.includes(' / ')
          ? (name.split(' / ')[0] as string)
          : providerId
    let group = byProvider.get(providerId)
    if (!group) {
      group = { name: providerName || providerId, models: [] }
      byProvider.set(providerId, group)
    }
    group.models.push({ id: value, name: name || value })
  }
  return [...byProvider.entries()].map(([id, group]) => ({
    id,
    name: group.name,
    available: true,
    models: group.models,
  }))
}

/** Short human reason for a failed probe; never includes stderr or secrets. */
function describeDiscoveryError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  if (/ENOENT/i.test(message) || /spawn .* ENOENT/i.test(message)) {
    return 'OpenCode is not installed on the hub (opencode acp not found)'
  }
  if (/timed out/i.test(message)) {
    return 'model discovery timed out; is OpenCode responding on the hub?'
  }
  // The agent's own failure (e.g. "No models are available") is already
  // readable; keep it, minus any stderr tail the harness may have appended.
  const firstLine = message.split('\n')[0] ?? message
  const withoutStderr = firstLine.split('; agent stderr:')[0] ?? firstLine
  return withoutStderr.trim() || 'model discovery failed'
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return promise
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`))
    }, ms)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
