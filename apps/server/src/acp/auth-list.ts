/**
 * ChatGPT subscription detection: read a local device's OpenCode auth
 * listing to learn *how* its providers authenticate, without ever
 * touching credential material.
 *
 * The channel is OpenCode's own listing, `opencode auth list --format
 * json --standalone` (verified against the installed OpenCode v2.4.5):
 * it prints one entry per integration with its connections' `method`
 * (`oauth`, `key` or `external`) and a human label — and no secrets (the
 * secret-bearing command is `auth export`, which the hub never runs).
 * `--standalone` matters: without it the CLI tries to use the device
 * user's managed OpenCode service and *fails outright* when that
 * service already owns its port (a user running `opencode serve
 * --service` of their own is exactly the common case); a private
 * standalone server reads the same credential store without touching
 * the user's service. Connections are
 * listed active first, so the first connection's method is the login
 * OpenCode will actually use. For the `openai` integration an `oauth`
 * connection is a "Sign in with ChatGPT" login: OpenCode's OpenAI OAuth
 * methods are the ChatGPT ones (`chatgpt-browser`, `chatgpt-headless`,
 * `chatgpt-token-sharing`), and such a login makes the OpenAI provider
 * serve the ChatGPT plan's models from the Codex backend instead of the
 * API catalog (both verified live with a throwaway home and dummy
 * credentials — see docs/providers-models.md).
 *
 * Safety rules, all load-bearing:
 *
 * - The parser keeps only integration ids and connection methods. Labels
 *   (account emails) and connection ids are dropped at parse time and
 *   never logged, returned or stored anywhere.
 * - The listing runs with the same secret-free child environment as an
 *   ACP probe (`buildAcpChildEnv` with no `extraEnv`): the org's stored
 *   provider keys are *not* injected into it.
 * - Detection is best-effort and honest about its limits: any failure
 *   (agent missing, timeout, unparseable output) yields `null` — "could
 *   not check" — never a fabricated "not connected". It exists only for
 *   local devices: no existing hub-to-device channel can run this
 *   listing on a remote device, and reading a remote device's credential
 *   store directly would drag token values across the wire, so remote
 *   devices get guidance and a discovery re-check instead.
 */
import { spawn } from 'node:child_process'
import type {
  ChatGptSubscriptionStatus,
  DeviceProvider,
  GoogleAiPlanStatus,
  ProviderAuthKind,
} from '@morehelm/shared'
import {
  GOOGLE_AI_PLAN_DISPLAY_NAME,
  GOOGLE_AI_PLAN_PROVIDER_ID,
  isGoogleAiPlanModelId,
} from '@morehelm/shared'
import { buildAcpChildEnv, resolveAcpCommand, type ResolvedAcpCommand } from './acp.js'

/** Connection methods `opencode auth list` reports. */
export type OpencodeAuthMethod = 'oauth' | 'key' | 'external'

/** One integration from the auth listing: its id and connection methods. */
export interface OpencodeAuthIntegration {
  id: string
  /** Connection methods in listed order; the first is the active login. */
  methods: OpencodeAuthMethod[]
}

/** How long the auth-listing child may take (it answers in ~1 s locally). */
export const AUTH_LIST_TIMEOUT_MS = 10_000
/** Output cap for the listing (a handful of integrations is a few KB). */
export const MAX_AUTH_LIST_BYTES = 256 * 1024

const AUTH_METHODS: readonly OpencodeAuthMethod[] = ['oauth', 'key', 'external']

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Parse `opencode auth list --format json` output into structural facts.
 *
 * Only the integration `id` and each connection's `method` survive;
 * labels and connection ids are read past and discarded. Unparseable
 * output yields an empty list in this lenient form (which backs the
 * pure status derivation); the spawning detector below uses the
 * strict form and reports unparseable output as "could not check".
 */
export function parseOpencodeAuthList(text: string): OpencodeAuthIntegration[] {
  return parseAuthListStrict(text) ?? []
}

/**
 * Parse, or null when the output cannot be trusted as a listing: not
 * JSON, not an array, or — the subtle case — an array with entries in
 * which NOT ONE entry is recognizable. An empty array is a definitive
 * "no sign-ins"; a non-empty array whose every entry has an
 * unexpected shape (a future OpenCode changed the format, say) is a
 * listing this build cannot read, and reporting it as "no sign-ins"
 * would state a definitive "not connected" the hub never actually
 * checked. Entries that are recognizable still count when others are
 * not: one understood integration is real signal.
 */
function parseAuthListStrict(text: string): OpencodeAuthIntegration[] | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!Array.isArray(parsed)) return null
  const integrations: OpencodeAuthIntegration[] = []
  for (const entry of parsed) {
    if (!isRecord(entry)) continue
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (!id) continue
    const methods: OpencodeAuthMethod[] = []
    if (Array.isArray(entry.connections)) {
      for (const connection of entry.connections) {
        if (!isRecord(connection)) continue
        const method = connection.method
        if (
          typeof method === 'string' &&
          (AUTH_METHODS as readonly string[]).includes(method)
        ) {
          methods.push(method as OpencodeAuthMethod)
        }
      }
    }
    integrations.push({ id, methods })
  }
  if (parsed.length > 0 && integrations.length === 0) return null
  return integrations
}

/**
 * The `auth list` argv for the device's agent binary: the resolved ACP
 * command with any `acp` argument dropped and `auth list --format json
 * --standalone` appended, so a custom `ACP_COMMAND` (a wrapper, a
 * fixture) is honoured the same way discovery honours it.
 */
export function authListArgv(command: ResolvedAcpCommand): string[] {
  const argv = command.argv.filter((arg) => arg !== 'acp')
  return [...argv, 'auth', 'list', '--format', 'json', '--standalone']
}

export interface DetectLocalOpencodeAuthOptions {
  /** Agent command; defaults to `ACP_COMMAND` or `opencode acp`. */
  command?: string
  /** Override the listing timeout. */
  timeoutMs?: number
}

/**
 * Run `opencode auth list --format json` on the hub host and parse it.
 *
 * Returns the integrations on success (an empty array means the listing
 * ran and found no sign-ins), or `null` when detection could not run at
 * all — the agent is missing, the listing failed or timed out, or its
 * output was not the expected JSON. Callers must surface `null` as
 * "unknown", never as "not connected".
 */
export async function detectLocalOpencodeAuth(
  options: DetectLocalOpencodeAuthOptions = {},
): Promise<OpencodeAuthIntegration[] | null> {
  const command = resolveAcpCommand({ command: options.command })
  const argv = authListArgv(command)
  const [bin, ...args] = argv
  if (!bin) return null
  const timeoutMs = options.timeoutMs ?? AUTH_LIST_TIMEOUT_MS
  const text = await new Promise<string | null>((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(bin, args, {
        env: buildAcpChildEnv(process.env, process.platform),
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    } catch {
      resolve(null)
      return
    }
    let settled = false
    const finish = (value: string | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM')
      } catch {
        /* already gone */
      }
      finish(null)
    }, timeoutMs)
    timer.unref?.()
    const chunks: Buffer[] = []
    let size = 0
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_AUTH_LIST_BYTES) {
        try {
          child.kill('SIGTERM')
        } catch {
          /* already gone */
        }
        finish(null)
        return
      }
      chunks.push(chunk)
    })
    child.on('error', () => finish(null))
    child.on('exit', (code) => {
      if (code !== 0) {
        finish(null)
        return
      }
      finish(Buffer.concat(chunks).toString('utf8'))
    })
  })
  if (text === null) return null
  return parseAuthListStrict(text)
}

/** Map one auth-listing method onto the picker's auth-kind vocabulary. */
function authKindFor(provider: string, method: OpencodeAuthMethod): ProviderAuthKind | null {
  if (method === 'key') return 'api-key'
  if (method === 'external') return 'external'
  // An OAuth connection is a ChatGPT subscription only for OpenAI, whose
  // OAuth methods are the ChatGPT sign-ins; other providers' OAuth
  // logins are not labelled as one.
  if (method === 'oauth') return provider === 'openai' ? 'chatgpt-subscription' : null
  return null
}

/**
 * The ChatGPT subscription state of one device from its auth listing:
 * whether an OpenAI OAuth (ChatGPT) sign-in exists, whether it is the
 * active OpenAI login, whether the device also holds an API-key login
 * for OpenAI, and what kind the active OpenAI login actually is — the
 * dormant-state copy names that kind, and an `external` active login
 * is not an API key (review round 3, Q-S5).
 */
export function chatGptSubscriptionStatus(
  integrations: OpencodeAuthIntegration[],
): ChatGptSubscriptionStatus {
  const openai = integrations.find((integration) => integration.id === 'openai')
  if (!openai) return { connected: false, active: false, deviceApiKey: false, activeKind: null }
  const first = openai.methods[0]
  return {
    connected: openai.methods.includes('oauth'),
    active: first === 'oauth',
    deviceApiKey: openai.methods.includes('key'),
    activeKind: first ? authKindFor('openai', first) : null,
  }
}

/**
 * Reconcile a subscription status with the provider rows a response
 * actually displays (that is, after the local-provider merge):
 * `active` claims the plan's models are the ones in use, which is
 * only true when the displayed `openai` row is the subscription's own
 * annotated row. A configured endpoint reusing the `openai` id
 * replaces that row in the merge, and the status must not keep
 * claiming plan usage above the endpoint's API-billed models (review
 * round 3, Q-S4). `connected` and `activeKind` still describe the
 * device truthfully — the sign-in exists and may be the device's
 * active login; it is just not what the displayed rows run on.
 */
export function chatGptStatusForProviders(
  status: ChatGptSubscriptionStatus,
  providers: DeviceProvider[],
): ChatGptSubscriptionStatus {
  if (!status.active) return status
  const openai = providers.find((provider) => provider.id === 'openai')
  if (openai?.auth?.active === 'chatgpt-subscription') return status
  return { ...status, active: false }
}

/**
 * Annotate a discovery list with the device's detected auth state.
 *
 * Only the `openai` provider is annotated (the one provider whose OAuth
 * login is a ChatGPT subscription). When the subscription is the active
 * login, the provider's display name says so — `OpenAI (ChatGPT
 * subscription)` — so every surface that renders the name (the model
 * picker, the Providers tab) labels the models as plan usage instead of
 * leaving them indistinguishable from API-key models. When an API-key
 * login is active instead, the name is left alone and the dormant
 * sign-in is carried in `auth` for the UI to surface explicitly: the
 * two kinds are never silently conflated.
 */
export function applyDeviceAuth(
  providers: DeviceProvider[],
  integrations: OpencodeAuthIntegration[],
): DeviceProvider[] {
  const openai = integrations.find((integration) => integration.id === 'openai')
  if (!openai || openai.methods.length === 0) return providers
  const kinds: ProviderAuthKind[] = []
  for (const method of openai.methods) {
    const kind = authKindFor('openai', method)
    if (kind !== null && !kinds.includes(kind)) kinds.push(kind)
  }
  if (kinds.length === 0) return providers
  const first = openai.methods[0]
  const active = first ? authKindFor('openai', first) : null
  return providers.map((provider) => {
    if (provider.id !== 'openai') return provider
    return {
      ...provider,
      ...(active === 'chatgpt-subscription' && !provider.name.includes('ChatGPT')
        ? { name: `${provider.name} (ChatGPT subscription)` }
        : {}),
      auth: { kinds, active },
    }
  })
}

/** Count distinct `google-ai-plan/*` models advertised across discovery rows. */
export function countGoogleAiPlanModels(providers: DeviceProvider[]): number {
  const seen = new Set<string>()
  for (const provider of providers) {
    for (const model of provider.models) {
      if (isGoogleAiPlanModelId(model.id)) seen.add(model.id)
    }
  }
  return seen.size
}

/**
 * Structural Google AI Ultra (OpenCode) sign-in status for one device.
 *
 * Returns `{ signedIn: true, models }` when either the local OpenCode auth
 * listing has a `google-ai-plan` OAuth connection OR discovery advertised any
 * `google-ai-plan/*` models (which also works for remote devices). Returns
 * `{ signedIn: false, models: 0 }` when the local auth listing was read and
 * has no sign-in. Returns `undefined` when the hub could not check (remote
 * device with no plan models, or local auth listing unavailable).
 */
export function googleAiPlanStatus(
  integrations: OpencodeAuthIntegration[] | null,
  providers: DeviceProvider[],
): GoogleAiPlanStatus | undefined {
  const models = countGoogleAiPlanModels(providers)
  const entry = integrations?.find((integration) => integration.id === GOOGLE_AI_PLAN_PROVIDER_ID)
  const authSignedIn = Boolean(entry?.methods.includes('oauth'))
  if (authSignedIn || models > 0) return { signedIn: true, models }
  if (integrations !== null) return { signedIn: false, models: 0 }
  return undefined
}

/** Ensure any `google-ai-plan` provider row displays as "Google AI Ultra". */
export function labelGoogleAiPlanProviders(providers: DeviceProvider[]): DeviceProvider[] {
  return providers.map((provider) =>
    provider.id === GOOGLE_AI_PLAN_PROVIDER_ID && provider.name !== GOOGLE_AI_PLAN_DISPLAY_NAME
      ? { ...provider, name: GOOGLE_AI_PLAN_DISPLAY_NAME }
      : provider,
  )
}

/** Label `google-ai-plan` providers and attach structural `googleAiPlan` status. */
export function withGoogleAiPlan<T extends { providers: DeviceProvider[] }>(
  body: T,
  integrations: OpencodeAuthIntegration[] | null = null,
): T & { googleAiPlan?: GoogleAiPlanStatus } {
  const providers = labelGoogleAiPlanProviders(body.providers)
  const googleAiPlan = googleAiPlanStatus(integrations, providers)
  return { ...body, providers, ...(googleAiPlan ? { googleAiPlan } : {}) }
}
