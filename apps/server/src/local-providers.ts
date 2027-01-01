/**
 * Local providers in the picker: Ollama / LM Studio / vLLM / other local
 * OpenAI-compatible endpoints as first-class provider options per device.
 *
 * Contract: docs/providers-models.md "Local providers".
 *
 * How a local endpoint reaches the agent (verified live against OpenCode
 * v2.4.5 — see the doc):
 *
 * - Built-in kinds (`ollama`, `lmstudio`, `vllm`) are discovered by OpenCode
 *   itself: Ollama at `http://127.0.0.1:11434` (`/api/tags` + `/api/show`,
 *   only models whose metadata reports the `completion` capability),
 *   LM Studio at `http://127.0.0.1:1234` (`/api/v1/models` — note: the
 *   OpenAI-compatible `/v1/models` lists only *loaded* models, while
 *   `/api/v1/models` lists downloaded ones), vLLM at
 *   `http://127.0.0.1:8000` (`/health` then `/v1/models`, only
 *   `owned_by === "vllm"`). A custom base URL is configured per provider in
 *   the device's OpenCode config as `providers.<id>.settings.baseURL`
 *   (include `/v1`; OpenCode derives the native discovery paths from it).
 * - A custom OpenAI-compatible endpoint has no built-in discovery: it is a
 *   `providers.<id>` entry with the `@opencode/ai/providers/openai-compatible`
 *   package, a `baseURL`, and its models listed explicitly in `models`.
 * - A *local* run (agent spawned on the hub) receives the device's local
 *   endpoints through the `OPENCODE_CONFIG_CONTENT` environment variable —
 *   a throwaway config document layered over the user's real config (the
 *   user's providers and keys still load underneath), so a non-default
 *   endpoint works without touching the hub host's `opencode.json`. The
 *   `OLLAMA_HOST` variable is *not* honoured by OpenCode v2, and
 *   `OPENCODE_CONFIG` / `--config` do not exist for `opencode acp` in v2.4.5.
 * - A *remote* device gets the same entry delivered into its own
 *   `opencode.json` (`src/device/local-providers.ts`), like provider
 *   credentials and MCP servers before it.
 *
 * An endpoint may require an API key (a `Bearer` key for auth-protected
 * OpenAI-compatible endpoints; the built-in servers are keyless by default). The key
 * is optional per endpoint, stored sealed exactly like a provider
 * credential (AES-256-GCM under `INSTANCE_SECRET_KEY`, write-only), and
 * travels three places, always in memory only: the hub's discovery probe
 * sends it as `Authorization: Bearer …`; a local run carries it inside
 * the injected config entry as `settings.apiKey` (verified live against
 * OpenCode v2.4.5 — the `options.apiKey` field is *not* honoured for the
 * openai-compatible provider, and a keyless entry fails the turn with
 * "provider authentication required"); a delivered entry carries it the
 * same way in the device config.
 *
 * Discovery on a local device is probed by the hub directly over HTTP
 * (`probeLocalEndpoint`, mirroring OpenCode's own discovery rules above),
 * so an unreachable endpoint is a clear per-provider error in the picker
 * instead of a silent absence. On a remote device the hub cannot reach the
 * device's loopback, so discovery there is whatever the device's own
 * OpenCode reports after delivery.
 *
 * Model facts follow one rule everywhere here: keep what the server
 * stated, label which number is which, and leave a fact absent rather
 * than guessing it. The loaded/served window, the ceiling and the
 * training window are separate fields, and only a served window may
 * become a limit or a meter denominator. A local run
 * probes its custom endpoints just before spawning, so OpenCode compacts
 * against the window the server is actually serving rather than a guess;
 * a delivered remote entry carries no window at all, because the hub
 * can't reach that loopback and a probed number frozen into a device
 * file would go stale (see `localProviderConfigEntry`).
 *
 * Model values are the ACP values the agent advertises (`ollama/qwen3:8b`,
 * `lmstudio/qwen/qwen4-35b-a3b` — LM Studio model keys contain a slash, so
 * `parseModelRef` splits on the *first* slash). No translation layer sits
 * between the picker and `session/set_config_option`.
 */
import { trimEndChars } from '@morehelm/shared'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type {
  ModelContextFacts,
  ModelServerScanSource,
  ProviderModel,
  UnslothStudioCapabilities,
} from '@morehelm/shared'
import type { Db } from './db.js'
import { openProviderCredential, sealProviderCredential } from './providers.js'
import {
  SsrfBlockedError,
  SsrfRedirectError,
  ssrfSafeFetch,
  validateOutboundUrl,
  type DnsLookupFn,
} from './ssrf.js'

/** Local provider kinds: built-in discoveries, Unsloth Studio, and custom. */
export const LOCAL_PROVIDER_KINDS = ['ollama', 'lmstudio', 'vllm', 'unsloth', 'custom'] as const
export type LocalProviderKind = (typeof LOCAL_PROVIDER_KINDS)[number]

/** Built-in kinds (OpenCode discovers their models itself). */
export const BUILTIN_LOCAL_PROVIDER_KINDS: readonly LocalProviderKind[] = [
  'ollama',
  'lmstudio',
  'vllm',
]

/** Default loopback endpoint per known kind (what OpenCode or the hub probes). */
export const DEFAULT_LOCAL_PROVIDER_BASE_URLS: Readonly<Record<string, string>> = {
  ollama: 'http://127.0.0.1:11434',
  lmstudio: 'http://127.0.0.1:1234',
  vllm: 'http://127.0.0.1:8000',
  unsloth: 'http://127.0.0.1:8888',
}

export function isLocalProviderKind(value: unknown): value is LocalProviderKind {
  return (
    typeof value === 'string' &&
    (LOCAL_PROVIDER_KINDS as readonly string[]).includes(value)
  )
}

export function defaultBaseUrlForKind(kind: LocalProviderKind): string | null {
  return DEFAULT_LOCAL_PROVIDER_BASE_URLS[kind] ?? null
}

export function localProviderDisplayName(kind: LocalProviderKind, provider: string): string {
  switch (kind) {
    case 'ollama':
      return 'Ollama'
    case 'lmstudio':
      return 'LM Studio'
    case 'vllm':
      return 'vLLM'
    case 'unsloth':
      return 'Unsloth Studio'
    case 'custom':
      return provider
  }
}

/** Longest accepted local-provider model id. */
export const MAX_LOCAL_PROVIDER_MODEL_LENGTH = 128
/** Longest model id accepted from a probed local endpoint. */
export const MAX_PROBED_MODEL_ID_LENGTH = 200
/** Most models one custom endpoint may list. */
export const MAX_LOCAL_PROVIDER_MODELS = 200
/** Longest accepted local endpoint URL. */
export const MAX_LOCAL_PROVIDER_BASE_URL_LENGTH = 512

/** Unicode bidirectional control characters stripped from untrusted model IDs and facts. */
const BIDI_CONTROL_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g

/**
 * Sanitize a model id read from a probed local endpoint: strip Unicode bidi
 * control characters, reject ASCII control characters, empty strings, and
 * anything longer than `maxLength`.
 */
export function sanitizeProbedModelId(
  raw: unknown,
  maxLength: number = MAX_PROBED_MODEL_ID_LENGTH,
): string | null {
  if (typeof raw !== 'string') return null
  const stripped = raw.replace(BIDI_CONTROL_RE, '')
  if (stripped.length === 0 || stripped.length > maxLength || /[\x00-\x1f\x7f]/.test(stripped)) {
    return null
  }
  return stripped
}

/**
 * Normalize a local endpoint base URL, or null when it is not one.
 *
 * Accepts `http(s)` URLs with a host and no credentials; a trailing slash
 * is dropped. The path is kept as entered (`/v1` included or not) — the
 * discovery and config builders derive the right form from it.
 */
export function normalizeLocalProviderBaseUrl(
  raw: unknown,
  options: { allowQuery?: boolean } = {},
): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_LOCAL_PROVIDER_BASE_URL_LENGTH) return null
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username.length > 0 || url.password.length > 0) return null
  if (url.hostname.length === 0) return null
  // Always reject fragments (including a bare trailing `#` which WHATWG URL strips from `url.hash`).
  if (url.hash.length > 0 || trimmed.includes('#')) return null
  // Reject query strings (including bare trailing `?`) unless explicitly opted in (Activepieces mcpUrl).
  if (!options.allowQuery && (url.search.length > 0 || trimmed.includes('?'))) return null
  return trimEndChars(url.toString(), '/')
}

/**
 * Origin of an endpoint: the base URL with any trailing `/v1` or `/api`
 * segments stripped (Ollama's native paths and vLLM's `/health` hang off it).
 */
export function localProviderOrigin(baseUrl: string): string {
  let origin = trimEndChars(baseUrl, '/')
  for (;;) {
    if (origin.endsWith('/v1')) origin = origin.slice(0, -3)
    else if (origin.endsWith('/api')) origin = origin.slice(0, -4)
    else break
    origin = trimEndChars(origin, '/')
  }
  return origin
}

/**
 * OpenAI-compatible base URL for an endpoint: the base URL with a `/v1`
 * suffix (what `providers.<id>.settings.baseURL` and `/v1/models` need).
 */
export function localProviderOpenAiBaseUrl(baseUrl: string): string {
  const origin = localProviderOrigin(baseUrl)
  return `${origin}/v1`
}

/**
 * Validate a custom endpoint's model list: an array of model ids, one per
 * line in the form. Returns the de-duplicated list, or null when invalid.
 */
export function parseLocalProviderModels(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  if (value.length > MAX_LOCAL_PROVIDER_MODELS) return null
  const seen = new Set<string>()
  const models: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') return null
    const id = entry.replace(BIDI_CONTROL_RE, '').trim()
    if (id.length === 0 || id.length > MAX_LOCAL_PROVIDER_MODEL_LENGTH) return null
    if (/[\s\x00-\x1f\x7f]/.test(id)) return null
    if (!seen.has(id)) {
      seen.add(id)
      models.push(id)
    }
  }
  return models
}

/** How long one endpoint request may take (local endpoints answer in ms). */
export const LOCAL_PROVIDER_PROBE_TIMEOUT_MS = 6_000

/** Hard cap on one probe response; a model list is kilobytes, not megabytes. */
export const MAX_LOCAL_PROVIDER_PROBE_BYTES = 4 * 1024 * 1024

/**
 * One pinned probe request. Redirects, oversized bodies, and dead
 * endpoints arrive as the `LocalEndpoint*` errors below, so the
 * per-kind probes only deal with shapes.
 */
type ProbeFetch = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<Response>

export interface ProbeLocalEndpointOptions {
  /** Override the probe timeout. */
  timeoutMs?: number
  /**
   * DNS resolver, injected in tests. There's deliberately no fetch
   * override: every probe request goes through the IP-pinned
   * `ssrfSafeFetch`, and a seam that swapped the transport would be a
   * seam that skipped the pinning.
   */
  lookup?: DnsLookupFn
  /**
   * The endpoint's API key, when it requires one. Sent as
   * `Authorization: Bearer …` on every probe request; without it an
   * auth-requiring endpoint answers 401 and the probe reports HTTP 401.
   */
  apiKey?: string
  /**
   * Also ask a custom endpoint for its `/props`, to learn vision and
   * reasoning effort for the model it has loaded. Discovery opts in;
   * the pre-run probe deliberately doesn't, because a run waiting on
   * an answer shouldn't spend a second request on picker detail.
   */
  includeModelProps?: boolean
}

export interface ProbeLocalEndpointResult {
  models: ProviderModel[]
  /**
   * The context window a server reported in a field that means
   * loaded/served, per model id (`<provider>/<model>`, the same id the
   * rows carry). It's the same number as each row's `context.served`,
   * kept as a map because the pre-run config builder wants exactly
   * this and nothing else: a row also carries a ceiling and a
   * training window when the server stated them, and a number the hub
   * can recognise as either is fine to show but
   * must not become a limit a harness compacts against. Only what is in
   * this map may reach OpenCode as `limit.context`. The hub can't do
   * better than trust the field, though: an OpenRouter-style proxy uses
   * `context_length` for a maximum, and a custom endpoint pointing at
   * one would get that maximum as its limit.
   */
  servedContextLengths: ReadonlyMap<string, number>
  /** Optional capabilities reported by an Unsloth Studio endpoint. */
  capabilities?: UnslothStudioCapabilities
}

/**
 * Probe one local endpoint the way OpenCode itself discovers it, and return
 * the models it offers as picker rows (`<provider>/<model>`).
 *
 * Throws a short human-readable error when the endpoint cannot be reached
 * or answers unexpectedly; an endpoint that answers with no usable models
 * returns an empty list (an empty state, not a crash). A single model whose
 * detail lookup fails is dropped, never the whole list.
 */
export async function probeLocalEndpoint(
  kind: LocalProviderKind,
  provider: string,
  baseUrl: string,
  options: ProbeLocalEndpointOptions = {},
): Promise<ProbeLocalEndpointResult> {
  const timeoutMs = options.timeoutMs ?? LOCAL_PROVIDER_PROBE_TIMEOUT_MS
  const display = localProviderDisplayName(kind, provider)
  const unreachable = (): Error =>
    new Error(`local endpoint unreachable at ${baseUrl} — is ${display} running there?`)
  // Local endpoints legitimately target loopback/LAN, but must never
  // probe cloud instance metadata endpoints (AWS/GCP/Azure/Alibaba
  // IMDS). The name is resolved exactly once, here, and a resolution
  // failure fails closed (#75): the old shape tolerated the DNS error
  // and then let ordinary fetch resolve the name again on its own, so
  // a name that flipped to a metadata address between validation and
  // probe was probed at the new address, Bearer key included.
  let validated
  try {
    validated = await validateOutboundUrl(baseUrl, {
      allowPrivate: true,
      requireHttps: false,
      maxLength: MAX_LOCAL_PROVIDER_BASE_URL_LENGTH,
      label: 'local provider baseUrl',
      resolveDns: true,
      failOnDnsError: true,
      lookup: options.lookup,
    })
  } catch (err) {
    if (err instanceof SsrfBlockedError && err.code === 'dns_failure') throw unreachable()
    throw err
  }
  const fetchImpl: ProbeFetch = async (url, init = {}) => {
    // Derived discovery paths hang off the entered origin by
    // construction; assert it anyway, because the pinned addresses
    // below are only meaningful for that one host.
    if (new URL(url).origin !== validated.url.origin) {
      throw new SsrfBlockedError('local provider probe left the entered origin')
    }
    try {
      return await ssrfSafeFetch(url, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        timeoutMs,
        allowPrivate: true,
        requireHttps: false,
        label: 'local provider baseUrl',
        // The one validated answer, handed back verbatim: the request
        // re-checks those addresses but never asks DNS again, and the
        // socket pins to them (falling back across them only when a
        // connection never happened, which is what keeps a
        // localhost endpoint that listens on IPv4 only reachable).
        lookup: async () => validated.addresses,
        maxResponseBytes: MAX_LOCAL_PROVIDER_PROBE_BYTES,
      })
    } catch (err) {
      if (err instanceof SsrfRedirectError) {
        throw new LocalEndpointRedirectError(err.status, err.location)
      }
      if (err instanceof SsrfBlockedError) throw err
      const carried = (err as { statusCode?: unknown } | null)?.statusCode
      if (typeof carried === 'number') {
        // Oversized body: the status still says what happened.
        if (carried >= 200 && carried < 300) {
          throw new LocalEndpointBadResponseError('response body is too large')
        }
        throw new LocalEndpointHttpError(carried)
      }
      throw new LocalEndpointUnreachableError('endpoint did not answer')
    }
  }
  const authHeaders: Record<string, string> | undefined =
    options.apiKey !== undefined && options.apiKey.length > 0
      ? { authorization: `Bearer ${options.apiKey}` }
      : undefined
  try {
    switch (kind) {
      case 'ollama':
        return await probeOllama(baseUrl, provider, timeoutMs, fetchImpl, authHeaders)
      case 'lmstudio':
        return await probeLmStudio(baseUrl, provider, timeoutMs, fetchImpl, authHeaders)
      case 'vllm':
        return await probeVllm(baseUrl, provider, timeoutMs, fetchImpl, authHeaders)
      case 'unsloth':
        return await probeUnslothStudio(baseUrl, provider, timeoutMs, fetchImpl, authHeaders)
      case 'custom':
        return await probeOpenAiCompatible(baseUrl, provider, timeoutMs, fetchImpl, authHeaders, options.includeModelProps)
    }
  } catch (err) {
    if (err instanceof LocalEndpointUnreachableError) throw unreachable()
    if (err instanceof LocalEndpointRedirectError) {
      throw new Error(
        `local endpoint at ${baseUrl} answered with a redirect (HTTP ${err.status})` +
          (err.location ? ` to ${err.location}` : '') +
          '; redirects are not followed — enter the address it redirects to',
      )
    }
    if (err instanceof LocalEndpointHttpError) {
      throw new Error(`local endpoint at ${baseUrl} answered HTTP ${err.status}`)
    }
    if (err instanceof LocalEndpointBadResponseError) {
      throw new Error(`local endpoint at ${baseUrl} answered unexpectedly`)
    }
    throw err
  }
}

/** The endpoint did not answer at all (connection refused, DNS, timeout). */
class LocalEndpointUnreachableError extends Error {}
/** The endpoint answered with a non-2xx status. */
class LocalEndpointHttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
  }
}
/** The endpoint answered with a redirect, which probes never follow. */
class LocalEndpointRedirectError extends Error {
  constructor(
    readonly status: number,
    readonly location: string | null,
  ) {
    super(`HTTP ${status} redirect`)
  }
}
/** The endpoint answered 2xx with a body that is not the expected shape. */
class LocalEndpointBadResponseError extends Error {}

async function fetchJson(
  fetchImpl: ProbeFetch,
  url: string,
  _timeoutMs: number,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
  headers?: Record<string, string>,
): Promise<unknown> {
  // Redirects are refused inside the pinned fetch, never followed:
  // the admin entered one origin, and a silent hop would make the hub
  // fetch (and report models from) an origin nobody entered --
  // including, in principle, a LAN service that redirects at a cloud
  // metadata address. The 3xx surfaces as its own outcome so the
  // admin can enter the target directly if it's the real endpoint.
  const response = await fetchImpl(url, {
    method: init?.method,
    body: init?.body,
    headers: { ...init?.headers, ...headers },
  })
  if (!response.ok) throw new LocalEndpointHttpError(response.status)
  try {
    return (await response.json()) as unknown
  } catch {
    throw new LocalEndpointBadResponseError('response is not JSON')
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Largest context window the hub will believe. Real served windows top
 * out around ten million tokens, so this leaves an order of magnitude of
 * headroom while keeping nonsense out of OpenCode's config: an unsafe
 * integer is exactly what a schema `Int` rejects, and the spike behind
 * `limit.context` showed OpenCode drops the whole provider over a limit
 * it dislikes. A value above the bound is rejected rather than clamped,
 * because clamping would invent a window the server never claimed.
 */
export const MAX_LOCAL_PROVIDER_CONTEXT_LENGTH = 100_000_000

/** A usable context window, or undefined when the value isn't one. */
function contextLengthValue(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const floored = Math.floor(value)
  // The bound checks the floored value, not the raw one: `0.9` is
  // positive but floors to 0, and a 0 that isn't undefined would shadow
  // a good field beside it, block the display fallback, and put "0 ctx"
  // in the picker.
  return floored >= 1 && floored <= MAX_LOCAL_PROVIDER_CONTEXT_LENGTH ? floored : undefined
}

/** First usable context window among the named fields of a record. */
function contextIntField(
  record: Record<string, unknown>,
  fields: string[],
): number | undefined {
  for (const field of fields) {
    const value = contextLengthValue(record[field])
    if (value !== undefined) return value
  }
  return undefined
}

/**
 * A server-stated string the hub is willing to repeat, or undefined.
 *
 * Model metadata is untrusted input that lands in pickers, settings
 * lists and dialogs, so control characters come out and anything past
 * the cap is rejected whole rather than truncated — a truncated
 * quantization is a different quantization, and the hub shouldn't
 * invent one. The caps are generous for real values (`UD-Q4_K_XL`,
 * `Q4_K - Medium`) and far too small for a payload trying to smuggle
 * a paragraph into the UI.
 */
function cleanFactString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, '').replace(BIDI_CONTROL_RE, '').trim()
  return cleaned.length > 0 && cleaned.length <= maxLength ? cleaned : undefined
}

/** Longest quantization spelling the hub will repeat. */
const MAX_QUANTIZATION_LENGTH = 80
/** Most reasoning effort levels one model may claim. */
const MAX_EFFORT_LEVELS = 8

/**
 * Reasoning effort levels, when a server named usable ones. The
 * pattern is deliberately tight — real levels look like `low`,
 * `xhigh` or `max`, and a "level" carrying spaces, markup or control
 * characters is a server the hub shouldn't quote. Duplicates fold,
 * and the list caps at eight.
 */
function effortLevelsFact(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const levels: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || !/^[a-z][a-z0-9_-]{0,19}$/.test(entry)) continue
    if (!levels.includes(entry)) levels.push(entry)
    if (levels.length >= MAX_EFFORT_LEVELS) break
  }
  return levels.length > 0 ? levels : undefined
}

/** A boolean a server actually stated, or undefined for anything else. */
function booleanFact(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

/**
 * Assemble context facts, dropping a ceiling that contradicts the
 * served window.
 *
 * That drop is the Studio trap, generalised. A live Studio model
 * loaded at 549,120 reported `max_context_length: 8192` beside it —
 * a per-request default cap wearing a ceiling's name. Showing "536k
 * loaded · 8k max" would be nonsense a user has to decode, and
 * keeping the 8k anywhere invites the next builder to budget against
 * it. A ceiling at or above the served window is believable and
 * stays; one below it has already been disproved by the allocation
 * sitting next to it. The native window gets no such check, because
 * servers really do run past the training window.
 */
function contextFacts(facts: ModelContextFacts): ModelContextFacts | undefined {
  const out: ModelContextFacts = {}
  if (facts.served !== undefined) out.served = facts.served
  if (
    facts.ceiling !== undefined &&
    (facts.served === undefined || facts.ceiling >= facts.served)
  ) {
    out.ceiling = facts.ceiling
  }
  if (facts.native !== undefined) out.native = facts.native
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * The context window an OpenAI-shaped `/v1/models` entry is actually
 * being *served* at, when the server says. Field order is the whole
 * point, because one entry routinely carries several plausible numbers
 * and only one of them is the window a request gets:
 *
 * 1. `meta.n_ctx` — llama.cpp's engine truth. llama.cpp reports the
 *    allocated KV cache size in `n_ctx` alongside `n_ctx_train` (what
 *    the weights were trained for).
 * 2. `context_length` — Unsloth Studio's loaded window, and the field
 *    local OpenAI-compatible servers generally use for the same thing.
 *    An OpenRouter-style proxy means a maximum by it instead; the hub
 *    can't tell the two apart from the payload, and for the local
 *    servers this feature exists for, trusting the field is right.
 *    Reading `context_length` before `max_context_length` avoids
 *    mistaking a smaller per-request default cap for the model's
 *    actual loaded context allocation.
 * 3. `max_model_len` — vLLM (and SGLang after it). Despite the "max",
 *    this is the served window: vLLM resolves `--max-model-len` against
 *    the model config at startup and reports the result, and it is the
 *    only context field a vLLM entry carries.
 *
 * Nothing else qualifies here. `native_context_length`,
 * `meta.n_ctx_train` and friends are training windows, and this
 * function doesn't read them in any position; they land in
 * `context.native` instead, where they're labelled as what they are.
 */
function openAiEntryServedContextLength(
  entry: Record<string, unknown>,
): number | undefined {
  const meta = isRecord(entry.meta) ? contextIntField(entry.meta, ['n_ctx']) : undefined
  if (meta !== undefined) return meta
  return contextIntField(entry, ['context_length', 'max_model_len'])
}

/**
 * Loaded models from Ollama's `/api/ps`: who's in memory, and the
 * `context_length` each was loaded at when the server is new enough
 * to say (0.7 and later; older servers answer without the field, and
 * presence in the list still proves the model is loaded).
 *
 * Null and empty are different answers here, and keeping them apart
 * is the point. An empty list from a server that answered means
 * nothing is loaded, so every model can honestly say so. A request
 * that failed, or a body that isn't the expected shape, means the hub
 * doesn't know — and rendering "not loaded" from a 404 would be a
 * guess wearing a fact's clothes. Either way discovery survives,
 * because a cosmetic gain must not break an endpoint whose
 * `/api/tags` answered fine.
 */
async function probeOllamaLoaded(
  origin: string,
  timeoutMs: number,
  fetchImpl: ProbeFetch,
  authHeaders?: Record<string, string>,
): Promise<Map<string, number | undefined> | null> {
  let body: unknown
  try {
    body = await fetchJson(fetchImpl, `${origin}/api/ps`, timeoutMs, undefined, authHeaders)
  } catch {
    return null
  }
  if (!isRecord(body) || !Array.isArray(body.models)) return null
  const loaded = new Map<string, number | undefined>()
  for (const entry of body.models) {
    if (!isRecord(entry)) continue
    const context = contextIntField(entry, ['context_length'])
    // `/api/ps` names a running model in both `name` and `model`, and
    // they agree in practice; key on either so a server that fills in
    // only one still matches the `/api/tags` row. A model listed
    // twice keeps the smaller window, like every other duplicate.
    for (const field of ['model', 'name']) {
      const id = sanitizeProbedModelId(entry[field])
      if (!id) continue
      const seen = loaded.get(id)
      loaded.set(
        id,
        seen === undefined ? context : context === undefined ? seen : Math.min(seen, context),
      )
    }
  }
  return loaded
}

/**
 * Loaded context from an LM Studio `/api/v1/models` entry: the smallest
 * `loaded_instances[].config.context_length`, when the model is loaded
 * at all. Smallest rather than first, because a model loaded twice at
 * different windows can serve a request from either instance, so only
 * the smaller window is guaranteed — this is also exactly what
 * OpenCode's own LM Studio discovery reports, and the hub's probe is
 * meant to mirror it.
 */
function lmStudioLoadedContextLength(
  entry: Record<string, unknown>,
): number | undefined {
  if (!Array.isArray(entry.loaded_instances)) return undefined
  let smallest: number | undefined = undefined
  for (const instance of entry.loaded_instances) {
    if (!isRecord(instance) || !isRecord(instance.config)) continue
    const contextLength = contextIntField(instance.config, ['context_length'])
    if (contextLength === undefined) continue
    if (smallest === undefined || contextLength < smallest) smallest = contextLength
  }
  return smallest
}

/**
 * The training window from an Ollama `/api/show` body. The
 * architecture names its own key (`general.architecture: "qwen3"` →
 * `qwen3.context_length`), so read that one; guessing at the first
 * `*.context_length` in the map would pick a vision tower's window
 * whenever a multimodal model happened to list it first. Without an
 * architecture, a single context key is still unambiguous, and
 * several are unknown rather than a coin flip.
 */
function ollamaShowNativeContext(show: Record<string, unknown>): number | undefined {
  if (!isRecord(show.model_info)) return undefined
  const architecture = cleanFactString(show.model_info['general.architecture'], 64)
  if (architecture) {
    return contextLengthValue(show.model_info[`${architecture}.context_length`])
  }
  const keys = Object.keys(show.model_info).filter((key) => key.endsWith('.context_length'))
  return keys.length === 1 ? contextLengthValue(show.model_info[keys[0]!]) : undefined
}

/**
 * Fold probed entries into one row per model id.
 *
 * A server can list the same id twice — a router in front of two
 * instances, a proxy merging catalogues — and letting the last entry
 * win would make the answer depend on list order. Context windows
 * take the smallest claim, for the same reason LM Studio's loaded
 * instances do: a request can land on either instance, so only the
 * smaller window is guaranteed, and the smaller ceiling is the one
 * that can't overpromise.
 *
 * Everything else has no safe direction, so a disagreement drops the
 * fact entirely. One entry saying a model is loaded while another
 * says it isn't, or two different quantizations for one id, means the
 * hub doesn't know — and absence is how this code says that. A fact
 * only one entry stated survives, since silence isn't a disagreement.
 * The first entry's name stands.
 */
function mergeProbedModels(candidates: ProviderModel[]): ProbeLocalEndpointResult {
  const byId = new Map<string, ProviderModel>()
  const dropped = new Map<string, Set<string>>()
  const smaller = (a: number | undefined, b: number | undefined): number | undefined =>
    a === undefined ? b : b === undefined ? a : Math.min(a, b)
  for (const candidate of candidates) {
    const seen = byId.get(candidate.id)
    if (seen === undefined) {
      byId.set(candidate.id, {
        ...candidate,
        ...(candidate.context ? { context: { ...candidate.context } } : {}),
      })
      continue
    }
    const gone = dropped.get(candidate.id) ?? new Set<string>()
    dropped.set(candidate.id, gone)
    const context: ModelContextFacts = { ...seen.context }
    context.served = smaller(context.served, candidate.context?.served)
    context.ceiling = smaller(context.ceiling, candidate.context?.ceiling)
    if (context.served === undefined) delete context.served
    if (context.ceiling === undefined) delete context.ceiling
    // A training window has no safe direction either: the smaller of
    // two claims isn't guaranteed, it's just smaller.
    if (
      context.native !== undefined &&
      candidate.context?.native !== undefined &&
      context.native !== candidate.context.native
    ) {
      delete context.native
      gone.add('native')
    } else if (context.native === undefined && !gone.has('native')) {
      context.native = candidate.context?.native
      if (context.native === undefined) delete context.native
    }
    seen.context = contextFacts(context)
    if (seen.context === undefined) delete seen.context
    for (const key of ['loaded', 'vision', 'reasoning', 'quantization'] as const) {
      if (gone.has(key)) continue
      const current = seen[key]
      const next = candidate[key]
      if (current === undefined) {
        if (next !== undefined) Object.assign(seen, { [key]: next })
      } else if (next !== undefined && JSON.stringify(current) !== JSON.stringify(next)) {
        delete seen[key]
        gone.add(key)
      }
    }
  }
  const servedContextLengths = new Map<string, number>()
  for (const model of byId.values()) {
    if (model.context?.served !== undefined) {
      servedContextLengths.set(model.id, model.context.served)
    }
  }
  return {
    models: [...byId.values()].sort((a, b) => a.id.localeCompare(b.id)),
    servedContextLengths,
  }
}

/** Ollama: `/api/tags`, then `/api/show` per model; only `completion` models.
 *
 * Context keeps its two numbers apart. A loaded model's `/api/ps`
 * window is `served`, because `/api/show`'s
 * `model_info.<arch>.context_length` is the training window and
 * Ollama usually runs far below it (its own default is a few thousand
 * tokens unless `num_ctx`/`OLLAMA_CONTEXT_LENGTH` says otherwise);
 * that training number rides along as `native`, labelled, instead of
 * impersonating a window. The `/api/ps` request runs after
 * `/api/tags` has answered and fails soft, so an older or odder
 * server loses the better number, not discovery — but a failed
 * `/api/ps` leaves `loaded` absent, while an empty one honestly says
 * nothing is loaded.
 *
 * Capabilities come from `/api/show`, whose list is exhaustive for
 * the model: `vision` present or not is an answer either way, and
 * `thinking` becomes reasoning support with no effort levels, because
 * Ollama doesn't name any.
 */
async function probeOllama(
  baseUrl: string,
  provider: string,
  timeoutMs: number,
  fetchImpl: ProbeFetch,
  authHeaders?: Record<string, string>,
): Promise<ProbeLocalEndpointResult> {
  const origin = localProviderOrigin(baseUrl)
  const tags = await fetchJson(fetchImpl, `${origin}/api/tags`, timeoutMs, undefined, authHeaders)
  if (!isRecord(tags) || !Array.isArray(tags.models)) {
    throw new LocalEndpointBadResponseError('missing models list')
  }
  const loaded = await probeOllamaLoaded(origin, timeoutMs, fetchImpl, authHeaders)
  const models: ProviderModel[] = []
  const seen = new Set<string>()
  for (const entry of tags.models) {
    if (seen.size >= 100) break // POST per model: hostile tags list isn't a request amplifier
    if (!isRecord(entry)) continue
    const model = sanitizeProbedModelId(entry.model)
    if (!model || seen.has(model)) continue
    const name = cleanFactString(entry.name, 160) ?? model
    seen.add(model)
    // A model whose detail lookup fails is dropped, not fatal — mirroring
    // OpenCode's own per-model `orElseSucceed(() => undefined)`.
    let show: Record<string, unknown> | null = null
    try {
      const body = await fetchJson(
        fetchImpl,
        `${origin}/api/show`,
        timeoutMs,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model }),
        },
        authHeaders,
      )
      if (isRecord(body)) show = body
    } catch {
      continue
    }
    const capabilities = Array.isArray(show?.capabilities) ? show.capabilities : null
    if (!capabilities || !capabilities.includes('completion')) continue
    const details = isRecord(show?.details) ? show.details : isRecord(entry.details) ? entry.details : {}
    const context = contextFacts({
      served: loaded?.get(model),
      native: show ? ollamaShowNativeContext(show) : undefined,
    })
    const quantization = cleanFactString(details.quantization_level, MAX_QUANTIZATION_LENGTH)
    models.push({
      id: `${provider}/${model}`,
      name: `${localProviderDisplayName('ollama', provider)} / ${name}`,
      ...(context ? { context } : {}),
      ...(loaded !== null ? { loaded: loaded.has(model) } : {}),
      vision: capabilities.includes('vision'),
      ...(capabilities.includes('thinking') ? { reasoning: {} } : {}),
      ...(quantization ? { quantization } : {}),
    })
  }
  return mergeProbedModels(models)
}

/** LM Studio: `/api/v1/models` lists downloaded language models.
 *
 * No extra request is needed — the instances ride along in the list
 * the hub already reads. `loaded_instances` answers the loaded
 * question directly when it's an array, the smallest instance window
 * is `served`, and `max_context_length` is a ceiling and nothing
 * more, even though it's the only number an unloaded model offers.
 * Capabilities and quantization follow the same rule as everywhere
 * else: kept when stated in a shape the hub understands, absent
 * otherwise.
 */
async function probeLmStudio(
  baseUrl: string,
  provider: string,
  timeoutMs: number,
  fetchImpl: ProbeFetch,
  authHeaders?: Record<string, string>,
): Promise<ProbeLocalEndpointResult> {
  const origin = localProviderOrigin(baseUrl)
  const body = await fetchJson(fetchImpl, `${origin}/api/v1/models`, timeoutMs, undefined, authHeaders)
  if (!isRecord(body) || !Array.isArray(body.models)) {
    throw new LocalEndpointBadResponseError('missing models list')
  }
  const display = localProviderDisplayName('lmstudio', provider)
  const candidates: ProviderModel[] = []
  for (const entry of body.models) {
    if (!isRecord(entry)) continue
    const type = typeof entry.type === 'string' ? entry.type : ''
    if (type !== 'llm' && type !== 'decision') continue
    const key = sanitizeProbedModelId(entry.key)
    if (!key) continue
    const name = cleanFactString(entry.display_name, 160) ?? key
    const capabilities = isRecord(entry.capabilities) ? entry.capabilities : {}
    const reasoning = isRecord(capabilities.reasoning)
      ? { effortLevels: effortLevelsFact(capabilities.reasoning.allowed_options) }
      : capabilities.reasoning === true
        ? {}
        : undefined
    if (reasoning && 'effortLevels' in reasoning && reasoning.effortLevels === undefined) {
      delete reasoning.effortLevels
    }
    const quantization = cleanFactString(
      isRecord(entry.quantization) ? entry.quantization.name : entry.quantization,
      MAX_QUANTIZATION_LENGTH,
    )
    const context = contextFacts({
      served: lmStudioLoadedContextLength(entry),
      ceiling: contextIntField(entry, ['max_context_length']),
    })
    const vision = booleanFact(capabilities.vision)
    candidates.push({
      id: `${provider}/${key}`,
      name: `${display} / ${name}`,
      ...(context ? { context } : {}),
      ...(Array.isArray(entry.loaded_instances)
        ? { loaded: entry.loaded_instances.length > 0 }
        : {}),
      ...(vision !== undefined ? { vision } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(quantization ? { quantization } : {}),
    })
  }
  return mergeProbedModels(candidates)
}

/**
 * vLLM: `/health`, then `/v1/models` (only `owned_by === "vllm"`).
 *
 * A vLLM list is a list of what's running, so every model on it is
 * loaded, and `max_model_len` is the window it's running at despite
 * the name. That's all vLLM volunteers. The probe doesn't go reading
 * neighbouring fields for vision or quantization, because a vLLM
 * entry carrying them is some wrapper's invention, and the hub has
 * no capture that says what they mean there.
 */
async function probeVllm(
  baseUrl: string,
  provider: string,
  timeoutMs: number,
  fetchImpl: ProbeFetch,
  authHeaders?: Record<string, string>,
): Promise<ProbeLocalEndpointResult> {
  const origin = localProviderOrigin(baseUrl)
  // `/health` answers plain text; only its status matters.
  const health = await fetchImpl(`${origin}/health`, { headers: authHeaders })
  if (!health.ok) throw new LocalEndpointHttpError(health.status)
  const body = await fetchJson(fetchImpl, `${origin}/v1/models`, timeoutMs, undefined, authHeaders)
  if (!isRecord(body) || !Array.isArray(body.data)) {
    throw new LocalEndpointBadResponseError('missing models list')
  }
  const display = localProviderDisplayName('vllm', provider)
  const candidates: ProviderModel[] = []
  for (const entry of body.data) {
    if (!isRecord(entry)) continue
    if (entry.owned_by !== 'vllm') continue
    const id = sanitizeProbedModelId(entry.id)
    if (!id) continue
    const context = contextFacts({ served: contextIntField(entry, ['max_model_len']) })
    candidates.push({
      id: `${provider}/${id}`,
      name: `${display} / ${id}`,
      ...(context ? { context } : {}),
      loaded: true,
    })
  }
  return mergeProbedModels(candidates)
}

/**
 * One custom OpenAI-shaped entry, read field by field.
 *
 * Custom endpoints are where servers volunteer the most and agree
 * the least, so every fact names its source. `loaded` takes the
 * boolean first and `status.value` second, and only the two values
 * that mean something — a model that's `loading` isn't loaded yet
 * and isn't idle either. An unloaded model gets no `served` window
 * whatever its entry claims, because nothing is allocated for it;
 * the number in that field can only be a default somebody intends
 * to load it at. Vision comes from `architecture.input_modalities`
 * when the server lists modalities at all, which llama.cpp does
 * (`["text","image","video"]` on the live B60).
 */
function customEntryModel(
  entry: Record<string, unknown>,
  provider: string,
  display: string,
): ProviderModel | null {
  const id = sanitizeProbedModelId(entry.id)
  if (!id) return null
  const status = isRecord(entry.status) ? entry.status.value : undefined
  const loaded =
    booleanFact(entry.loaded) ??
    (status === 'loaded' ? true : status === 'unloaded' ? false : undefined)
  const meta = isRecord(entry.meta) ? entry.meta : {}
  const context = contextFacts({
    served: loaded === false ? undefined : openAiEntryServedContextLength(entry),
    ceiling: contextIntField(entry, ['max_context_length']),
    native:
      contextIntField(entry, ['native_context_length']) ??
      contextIntField(meta, ['n_ctx_train']),
  })
  const modalities =
    isRecord(entry.architecture) && Array.isArray(entry.architecture.input_modalities)
      ? entry.architecture.input_modalities
      : null
  const quantization =
    cleanFactString(entry.quant, MAX_QUANTIZATION_LENGTH) ??
    cleanFactString(meta.ftype, MAX_QUANTIZATION_LENGTH)
  const name = cleanFactString(entry.display_name, 160) ?? id
  return {
    id: `${provider}/${id}`,
    name: `${display} / ${name}`,
    ...(context ? { context } : {}),
    ...(loaded !== undefined ? { loaded } : {}),
    ...(modalities
      ? { vision: modalities.includes('image') || modalities.includes('vision') }
      : {}),
    ...(quantization ? { quantization } : {}),
  }
}

/**
 * Enrich the one model a llama.cpp-shaped engine has loaded, from its
 * `/props`.
 *
 * This is a discovery-time luxury, never a pre-run one: the caller
 * opts in, the pre-run probe doesn't, and any failure — a 404 from a
 * server that isn't llama.cpp, a timeout, a shape the hub doesn't
 * recognise — leaves the models exactly as `/v1/models` described
 * them. The `model_alias` has to match a listed id exactly, because
 * `/props` describes whatever the engine holds, and a router that
 * swapped models between the two requests would otherwise get its
 * facts pinned to a neighbour.
 *
 * Only two facts may cross: vision, from `modalities`, and reasoning
 * effort, from `chat_template_caps`. The rest of `/props` is a chat
 * template, a filesystem path, sampler defaults and a media marker
 * — none of it is the hub's to forward, and an allowlist is how that
 * stays true when the payload grows a new field. Context doesn't
 * cross either; `/v1/models` already carries the engine's `n_ctx`,
 * and a second source for the same number only creates a disagreement
 * nobody can adjudicate.
 */
async function enrichFromProps(
  result: ProbeLocalEndpointResult,
  provider: string,
  origin: string,
  timeoutMs: number,
  fetchImpl: ProbeFetch,
  authHeaders?: Record<string, string>,
): Promise<ProbeLocalEndpointResult> {
  let body: unknown
  try {
    // Its own short deadline, inside the discovery budget: an engine
    // that hangs on /props should cost the picker its detail, not the
    // whole provider row the models request already earned.
    body = await withTimeout(
      fetchJson(fetchImpl, `${origin}/props`, timeoutMs, undefined, authHeaders),
      2_000,
      new Error('model props did not answer in time'),
    )
  } catch {
    return result
  }
  if (!isRecord(body)) return result
  const alias = sanitizeProbedModelId(body.model_alias)
  if (!alias) return result
  const target = result.models.find((model) => model.id === `${provider}/${alias}`)
  if (!target) return result
  // Conflicting `/props` facts are dropped rather than overwritten,
  // matching `mergeProbedModels`: agreement keeps the fact, silence
  // leaves the existing fact alone, and disagreement leaves it absent.
  const modalities = isRecord(body.modalities) ? body.modalities : {}
  const vision = booleanFact(modalities.vision)
  if (vision !== undefined) {
    if (target.vision === undefined) target.vision = vision
    else if (target.vision !== vision) delete target.vision
  }
  const caps = isRecord(body.chat_template_caps) ? body.chat_template_caps : {}
  const effortLevels = effortLevelsFact(caps.reasoning_effort_levels)
  const propsReasoning = effortLevels
    ? { effortLevels }
    : caps.supports_reasoning_effort === true
      ? {}
      : undefined
  if (propsReasoning !== undefined) {
    if (target.reasoning === undefined) target.reasoning = propsReasoning
    else if (JSON.stringify(target.reasoning) !== JSON.stringify(propsReasoning)) {
      delete target.reasoning
    }
  } else if (caps.supports_reasoning_effort === false && target.reasoning !== undefined) {
    delete target.reasoning
  }
  return result
}

/**
 * Fence against enabling server-side tool execution on a model server.
 *
 * Unsloth Studio (and similar model servers) can execute built-in shell,
 * Python, or web tools when a client sends `enable_tools`. MoreHelm must
 * never send `enable_tools` anywhere in an outbound model-server payload or
 * OpenCode provider config entry: tools run strictly on the user's device,
 * under device ownership, approvals, and audit logging.
 */
export function assertNoEnableTools(value: unknown, path = 'payload'): void {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoEnableTools(item, `${path}[${index}]`))
    return
  }
  if (!isRecord(value)) return
  for (const [key, entry] of Object.entries(value)) {
    if (key.toLowerCase().replace(/[_-]/g, '') === 'enabletools') {
      throw new Error(`refused ${path}.${key}: MoreHelm never enables tools on a model server`)
    }
    assertNoEnableTools(entry, `${path}.${key}`)
  }
}

function parseUnslothCapabilities(body: unknown): UnslothStudioCapabilities | undefined {
  if (!isRecord(body)) return undefined
  const out: UnslothStudioCapabilities = {}
  const version = cleanFactString(body.version, 64)
  if (version) out.version = version
  const caps = isRecord(body.capabilities) ? body.capabilities : body
  const chat = booleanFact(caps.chat)
  if (chat !== undefined) out.chat = chat
  const embeddings = booleanFact(caps.embeddings)
  if (embeddings !== undefined) out.embeddings = embeddings
  const transcription = booleanFact(caps.transcription) ?? booleanFact(caps.audio_transcription)
  if (transcription !== undefined) out.transcription = transcription
  const images = booleanFact(caps.images) ?? booleanFact(caps.image_generation)
  if (images !== undefined) out.images = images
  const serverTools = booleanFact(caps.tools) ?? booleanFact(caps.server_tools)
  if (serverTools !== undefined) out.serverToolsAdvertised = serverTools
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Probe an Unsloth Studio endpoint: live OpenAI-compatible `/v1/models`
 * (preserving namespaced model IDs such as `unsloth/gemma-3-27b-it-GGUF`
 * and forwarded IDs such as `ollama/qwen3:8b`), plus a soft-fail
 * `/api/capabilities` handshake. Never sends `enable_tools`.
 */
async function probeUnslothStudio(
  baseUrl: string,
  provider: string,
  timeoutMs: number,
  fetchImpl: ProbeFetch,
  authHeaders?: Record<string, string>,
): Promise<ProbeLocalEndpointResult> {
  const origin = localProviderOrigin(baseUrl)
  const body = await fetchJson(
    fetchImpl,
    `${localProviderOpenAiBaseUrl(baseUrl)}/models`,
    timeoutMs,
    undefined,
    authHeaders,
  )
  const result = readOpenAiModels(body, 'unsloth', provider)
  let capabilities = parseUnslothCapabilities(body)
  try {
    const capsBody = await withTimeout(
      fetchJson(fetchImpl, `${origin}/api/capabilities`, timeoutMs, undefined, authHeaders),
      2_000,
      new Error('studio capabilities did not answer in time'),
    )
    const parsed = parseUnslothCapabilities(capsBody)
    if (parsed) capabilities = { ...capabilities, ...parsed }
  } catch {
    // Soft-fail: /api/capabilities is optional and older Studio builds omit it.
  }
  return capabilities ? { ...result, capabilities } : result
}

/** Read a `/v1/models` answer, wherever it was fetched from. */
export function readOpenAiModels(
  body: unknown,
  kind: 'unsloth' | 'custom',
  provider: string,
): ProbeLocalEndpointResult {
  if (!isRecord(body) || !Array.isArray(body.data)) {
    throw new LocalEndpointBadResponseError('missing models list')
  }
  const display = localProviderDisplayName(kind, provider)
  return mergeProbedModels(
    body.data
      .filter(isRecord)
      .map((entry) => customEntryModel(entry, provider, display))
      .filter((model): model is ProviderModel => model !== null),
  )
}

/** Generic OpenAI-compatible endpoint: `/v1/models`, plus `/props` on request. */
async function probeOpenAiCompatible(
  baseUrl: string,
  provider: string,
  timeoutMs: number,
  fetchImpl: ProbeFetch,
  authHeaders?: Record<string, string>,
  includeModelProps = false,
): Promise<ProbeLocalEndpointResult> {
  const body = await fetchJson(
    fetchImpl,
    `${localProviderOpenAiBaseUrl(baseUrl)}/models`,
    timeoutMs,
    undefined,
    authHeaders,
  )
  const result = readOpenAiModels(body, 'custom', provider)
  return includeModelProps
    ? enrichFromProps(result, provider, localProviderOrigin(baseUrl), timeoutMs, fetchImpl, authHeaders)
    : result
}

/** One OpenCode `providers.<id>` entry, exactly as it goes into a config. */
export type LocalProviderConfigEntry = Record<string, unknown>

/**
 * Build the OpenCode config entry for one local endpoint.
 *
 * Built-in kinds only need their endpoint (`settings.baseURL`, with `/v1`);
 * OpenCode discovers their models itself. A custom endpoint needs the
 * OpenAI-compatible package and its models listed explicitly (OpenCode has
 * no discovery for it).
 *
 * When the endpoint requires an API key, the key rides inside the same
 * `settings` object as `settings.apiKey` — the one field OpenCode v2.4.5's
 * openai-compatible provider actually authenticates with (verified live
 * with a fake auth-requiring endpoint: `settings.apiKey` completes a turn,
 * while `options.apiKey` and a keyless entry both fail with "provider
 * authentication required"). The same entry shape is used for the injected
 * `OPENCODE_CONFIG_CONTENT` document and for delivery into a device's
 * `opencode.json`, so local and remote runs authenticate identically.
 *
 * `servedContextByModelId` carries the window a custom endpoint is
 * actually serving per bare model id (the keys of `models`, not picker
 * ids), and a model that has one gets `{limit: {context: N}}` instead
 * of `{}`. Without it OpenCode has to guess the window, and the harness
 * is what decides when to compact, how much history to send and when to
 * warn — a guess either compacts far too early or walks into a hard
 * refusal mid-task. The shape is OpenCode's own published schema
 * (`Config.ModelEncoded`: `limit: {context?, input?, output?}`, every
 * field an optional integer), and it was spiked against the installed
 * v2.4.5 before this was written: `{limit: {context: 549120}}` loads
 * and lists fine, while a bogus limit field drops the provider entirely,
 * so the validation is real and this passes it. Only `context` is ever
 * written — the hub knows nothing about an endpoint's output cap and
 * does not invent one. A model with no known served window keeps `{}`,
 * exactly as before.
 *
 * Remote delivery passes no window: the entry is a lasting file, and the
 * size can change with every reload of the model. The hub fills it in right
 * before a run instead (`refreshDeliveredContextSizes` in
 * `src/device/local-providers.ts`).
 */
export function localProviderConfigEntry(
  kind: LocalProviderKind,
  provider: string,
  baseUrl: string,
  models: string[],
  apiKey?: string,
  servedContextByModelId?: ReadonlyMap<string, number>,
): LocalProviderConfigEntry {
  const baseURL = localProviderOpenAiBaseUrl(baseUrl)
  const settings: Record<string, unknown> = { baseURL }
  if (apiKey !== undefined && apiKey.length > 0) settings['apiKey'] = apiKey
  if (kind === 'custom' || kind === 'unsloth') {
    const modelsMap: Record<string, Record<string, unknown>> = {}
    for (const id of models) {
      // Re-check the number here rather than trusting the caller: a
      // fractional, non-positive or absurd `limit.context` isn't a
      // cosmetic problem, it's a config OpenCode's validation rejects,
      // and a rejected entry takes the whole provider with it.
      const context = contextLengthValue(servedContextByModelId?.get(id))
      modelsMap[id] = context !== undefined ? { limit: { context } } : {}
    }
    const entry: LocalProviderConfigEntry = {
      name: kind === 'unsloth' ? localProviderDisplayName('unsloth', provider) : provider,
      package: '@opencode/ai/providers/openai-compatible',
      settings,
      models: modelsMap,
    }
    assertNoEnableTools(entry, `providers.${provider}`)
    return entry
  }
  const entry: LocalProviderConfigEntry = { settings }
  assertNoEnableTools(entry, `providers.${provider}`)
  return entry
}

/** Canonical JSON for one config entry (keys sorted, so the hash is stable). */
export function canonicalLocalProviderJson(entry: unknown): string {
  return JSON.stringify(canonicalize(entry))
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

/** A stored local-provider row (snake_case, as read from the database). */
export interface DeviceLocalProviderRow {
  org_id: string
  device_id: string
  provider: string
  kind: string
  base_url: string
  models_json: string | null
  /** Sealed API key (AES-256-GCM ciphertext); null when the endpoint is keyless. */
  api_key_ciphertext: string | null
  delivered_at: string | null
  delivered_sha256: string | null
  created_at: string
  updated_at: string
}

/**
 * Seal a local endpoint's API key. Uses the provider-credential sealing
 * (AES-256-GCM under `INSTANCE_SECRET_KEY`); throws a 503 when the
 * instance key is unusable, exactly like a credential write.
 */
export function sealLocalProviderApiKey(secret: string): string {
  return sealProviderCredential(secret)
}

/**
 * Open a stored local endpoint's API key, in memory only.
 *
 * Returns null when the endpoint has no key, and also when the stored
 * ciphertext cannot be decrypted (missing/rotated instance key): callers
 * then probe and run keyless, exactly as before this field existed, so a
 * keyless endpoint never breaks and an auth-requiring one fails with its
 * own clear 401/authentication error rather than a hub error.
 */
export function openLocalProviderApiKey(row: DeviceLocalProviderRow): string | null {
  if (row.api_key_ciphertext === null) return null
  const secret = openProviderCredential(row.api_key_ciphertext)
  return secret !== null && secret.length > 0 ? secret : null
}

/** Load one org's configured local endpoints for one device, in provider order. */
export async function loadDeviceLocalProviders(
  db: Db,
  orgId: string,
  deviceId: string,
): Promise<DeviceLocalProviderRow[]> {
  return db.all<DeviceLocalProviderRow>(
    `SELECT org_id, device_id, provider, kind, base_url, models_json,
            api_key_ciphertext, delivered_at, delivered_sha256, created_at, updated_at
       FROM device_local_providers
      WHERE org_id = $1 AND device_id = $2
      ORDER BY provider ASC`,
    [orgId, deviceId],
  )
}

/** Parse a stored custom model list (`models_json`); anything else is []. */
export function storedLocalProviderModels(row: DeviceLocalProviderRow): string[] {
  if (row.models_json === null) return []
  try {
    const parsed: unknown = JSON.parse(row.models_json)
    const models = parseLocalProviderModels(parsed)
    return models ?? []
  } catch {
    return []
  }
}

/**
 * Build the `OPENCODE_CONFIG_CONTENT` document for one device's configured
 * local endpoints — the throwaway config a local agent child receives so it
 * can see the endpoints (see the module header). Returns null when the
 * device has no local endpoints configured.
 *
 * `apiKeyForRow` resolves a row's plaintext API key (see
 * {@link openLocalProviderApiKey}); an endpoint with a key gets it inside
 * its entry as `settings.apiKey`. The document exists only in the agent
 * child's environment — it is never written to disk by the hub.
 */
export function buildLocalProviderConfigContent(
  rows: DeviceLocalProviderRow[],
  apiKeyForRow: (row: DeviceLocalProviderRow) => string | null = () => null,
  servedContextForRow: (
    row: DeviceLocalProviderRow,
  ) => ReadonlyMap<string, number> | undefined = () => undefined,
): string | null {
  if (rows.length === 0) return null
  const providers: Record<string, LocalProviderConfigEntry> = {}
  for (const row of rows) {
    if (!isLocalProviderKind(row.kind)) continue
    providers[row.provider] = localProviderConfigEntry(
      row.kind,
      row.provider,
      row.base_url,
      storedLocalProviderModels(row),
      apiKeyForRow(row) ?? undefined,
      servedContextForRow(row),
    )
  }
  if (Object.keys(providers).length === 0) return null
  return JSON.stringify({ providers })
}

/**
 * How long the pre-run context probe of one custom endpoint may take.
 *
 * Shorter than the discovery budget on purpose. Discovery probes an
 * endpoint because the user is looking at the picker and can wait; this
 * sits in front of a run, where the user is waiting for an answer. A
 * local endpoint answers `/v1/models` in milliseconds even while it's
 * generating, and one that's powered off, hanging, or hiding behind a
 * dead `.local` name shouldn't hold a run hostage just to learn a number
 * the run can proceed without.
 *
 * This is an overall deadline on the whole probe, not just the fetch
 * timeout. The fetch timeout alone didn't bound anything useful, because
 * DNS resolution inside `validateOutboundUrl` has no timeout of its own
 * and a slow resolver can sit there for tens of seconds before a socket
 * exists to time out. The deadline bounds how long the run waits; it
 * doesn't cancel the abandoned probe, whose own fetch timeout still
 * applies once it gets that far.
 */
export const LOCAL_PROVIDER_CONFIG_PROBE_TIMEOUT_MS = 3_000

/**
 * The `OPENCODE_CONFIG_CONTENT` document for a local run, with each
 * custom endpoint probed first so its models carry the window the
 * endpoint is serving *right now* (see {@link localProviderConfigEntry}).
 *
 * Custom endpoints only. Built-in kinds stay discovery-only: their entry
 * is just a base URL, OpenCode discovers their models itself, and it
 * reads LM Studio's loaded instances while it does — there is no model
 * map here for the hub to annotate, and inventing one would pin a model
 * list the user never asked to pin.
 *
 * Every configured custom endpoint gets probed, including ones this run
 * won't use: the document describes the device's endpoints, and this
 * function isn't told which model the run selected. Narrowing it would
 * mean threading the selected provider down from the chat route, and the
 * deadline above is what keeps the broad version cheap — the probes run
 * in parallel, so a shelf of powered-off endpoints costs one deadline,
 * not one each. Every probe fails soft. An
 * endpoint that's down, hanging past the deadline, answering 401, or
 * simply not reporting a served window contributes `{}` for its models,
 * exactly as it did before this existed; a probe failure must never fail
 * a run, and it must never turn into a guessed default either. The probe
 * is the ordinary {@link probeLocalEndpoint}, so it keeps the SSRF
 * pinning and sends the endpoint's stored key the same way discovery
 * does. Stored models the endpoint doesn't currently list keep `{}` —
 * the stored list stays the source of truth for *which* models a run
 * sees, and the probe only fills in what the server says about them.
 *
 * Nothing here is persisted. The document lives in the agent child's
 * environment for one run, which is what makes a live number safe: the
 * next run probes again, so reloading a model at a different context is
 * picked up instead of fought.
 */
export async function buildProbedLocalProviderConfigContent(
  rows: DeviceLocalProviderRow[],
  apiKeyForRow: (row: DeviceLocalProviderRow) => string | null = () => null,
  options: {
    /** Overall deadline per endpoint; overridden in tests. */
    timeoutMs?: number
    /** DNS resolver, injected in tests (see {@link ProbeLocalEndpointOptions}). */
    lookup?: DnsLookupFn
  } = {},
): Promise<string | null> {
  const timeoutMs = options.timeoutMs ?? LOCAL_PROVIDER_CONFIG_PROBE_TIMEOUT_MS
  const contexts = new Map<DeviceLocalProviderRow, Map<string, number>>()
  const liveModels = new Map<DeviceLocalProviderRow, string[]>()
  await Promise.all(
    rows.map(async (row) => {
      if (row.kind !== 'custom' && row.kind !== 'unsloth') return
      const stored = storedLocalProviderModels(row)
      if (row.kind === 'custom' && stored.length === 0) return
      let probed: ProbeLocalEndpointResult
      try {
        probed = await withTimeout(
          probeLocalEndpoint(row.kind, row.provider, row.base_url, {
            apiKey: apiKeyForRow(row) ?? undefined,
            timeoutMs,
            lookup: options.lookup,
          }),
          timeoutMs,
          new Error(`local endpoint probe did not finish within ${timeoutMs} ms`),
        )
      } catch {
        return
      }
      const prefix = `${row.provider}/`
      if (row.kind === 'unsloth') {
        const discoveredIds = probed.models
          .map((model) => (model.id.startsWith(prefix) ? model.id.slice(prefix.length) : model.id))
          .filter((id) => id.length > 0)
        if (discoveredIds.length > 0) liveModels.set(row, discoveredIds)
        const byModelId = new Map<string, number>()
        for (const id of discoveredIds) {
          const served = probed.servedContextLengths.get(`${row.provider}/${id}`)
          if (served !== undefined) byModelId.set(id, served)
        }
        if (byModelId.size > 0) contexts.set(row, byModelId)
        return
      }
      const byModelId = new Map<string, number>()
      for (const id of stored) {
        const served = probed.servedContextLengths.get(`${row.provider}/${id}`)
        if (served !== undefined) byModelId.set(id, served)
      }
      if (byModelId.size > 0) contexts.set(row, byModelId)
    }),
  )
  if (rows.length === 0) return null
  const providers: Record<string, LocalProviderConfigEntry> = {}
  for (const row of rows) {
    if (!isLocalProviderKind(row.kind)) continue
    providers[row.provider] = localProviderConfigEntry(
      row.kind,
      row.provider,
      row.base_url,
      liveModels.get(row) ?? storedLocalProviderModels(row),
      apiKeyForRow(row) ?? undefined,
      contexts.get(row),
    )
  }
  if (Object.keys(providers).length === 0) return null
  assertNoEnableTools(providers, 'providers')
  return JSON.stringify({ providers })
}

/** The context sizes a config document states, by model value (`<provider>/<model>`). */
export function contextSizesInConfig(content: string): Record<string, number> {
  const { providers } = JSON.parse(content) as {
    providers: Record<string, { models?: Record<string, { limit?: { context?: number } }> }>
  }
  const sizes: Record<string, number> = {}
  for (const [provider, entry] of Object.entries(providers)) {
    for (const [id, model] of Object.entries(entry.models ?? {})) {
      if (model.limit?.context !== undefined) sizes[`${provider}/${id}`] = model.limit.context
    }
  }
  return sizes
}

/**
 * Load the `OPENCODE_CONFIG_CONTENT` value for a local run on one device
 * (null when the device has no local endpoints). Callers merge it into the
 * agent child's `extraEnv`; it carries base URLs and model ids, the
 * served context window of each custom model the endpoint reported one
 * for, plus — for an endpoint that requires one — its API key inside that
 * endpoint's entry (decrypted in memory only, for the duration of the
 * spawn).
 */
export async function loadLocalProviderConfigContent(
  db: Db,
  orgId: string,
  deviceId: string,
): Promise<string | null> {
  const rows = await loadDeviceLocalProviders(db, orgId, deviceId)
  return buildProbedLocalProviderConfigContent(rows, openLocalProviderApiKey)
}

/**
 * Merge configured local endpoints into a discovery response.
 *
 * `providers` is what the agent itself reported (ACP probe on a local
 * device, `GET /agents` on a remote one). For every configured endpoint
 * the hub produces its own row, which *replaces* any agent-reported row
 * for the same provider id: the user explicitly configured that endpoint,
 * and a local run sees it through `OPENCODE_CONFIG_CONTENT` (or the
 * delivered device config), so the picker must show the configured
 * endpoint's models — or its failure — not whatever the agent's default
 * probing found.
 *
 * - Local device: built-in kinds are probed live (an unreachable endpoint
 *   becomes an `available: false` row with the reason); custom endpoints
 *   are reachability-probed the same way but display their *stored* model
 *   list, which is also what a run receives through the config content.
 * - Remote device: the hub cannot reach the device's loopback, so no
 *   probing happens. An endpoint the device already offers is left alone
 *   ("offers" = a discovery row with its id, or any discovered model id
 *   carrying its `provider/` prefix); one it does not offer becomes an
 *   `available: false` row saying whether it still needs delivering or
 *   the device offers nothing for it.
 */
import type { DeviceProvider } from '@morehelm/shared'

/** Overall budget for one endpoint probe inside a discovery response. */
export const LOCAL_PROVIDER_DISCOVERY_TIMEOUT_MS = 10_000

export async function mergeLocalProvidersIntoDiscovery(
  providers: DeviceProvider[],
  rows: DeviceLocalProviderRow[],
  local: boolean,
): Promise<DeviceProvider[]> {
  if (rows.length === 0) return providers
  const offeredIds = new Set(providers.map((provider) => provider.id))
  // Discovery rows are keyed by the reporting agent's id, but model ids
  // are prefixed with the *model's* provider: an Open Terminal discovery
  // answers with a single `opencode` row whose models look like
  // `ollama/qwen3:4b`. A configured provider counts as offered when any
  // discovered model id carries its `${provider}/` prefix, not only
  // when a row carries its id — otherwise the merge would emit a
  // synthetic "device offers no models for it" row for a provider whose
  // models are right there under the agent's row.
  const discoveredModelIds = providers.flatMap((provider) =>
    provider.models.map((model) => model.id),
  )
  const isOffered = (provider: string): boolean =>
    offeredIds.has(provider) ||
    discoveredModelIds.some((id) => id.startsWith(`${provider}/`))
  // On a remote device an endpoint the device already offers needs no row
  // of its own — the agent's row stands. On a local device the configured
  // endpoint is authoritative (a run sees it through the config content),
  // so its row replaces the agent's even when the agent's default probing
  // found the same provider id.
  const replaced = rows.filter((row) => local || !isOffered(row.provider))
  const replacedIds = new Set(replaced.map((row) => row.provider))
  const kept = providers.filter((provider) => !replacedIds.has(provider.id))
  const extra = await Promise.all(replaced.map((row) => discoveryRowFor(row, local)))
  return [...kept, ...extra]
}

async function discoveryRowFor(
  row: DeviceLocalProviderRow,
  local: boolean,
): Promise<DeviceProvider> {
  const kind = (isLocalProviderKind(row.kind) ? row.kind : 'custom') as LocalProviderKind
  const name = localProviderDisplayName(kind, row.provider)
  const stored = storedLocalProviderModels(row)
  const delivered = row.delivered_at !== null && row.delivered_sha256 !== null
  if (!local) {
    const models: ProviderModel[] =
      (kind === 'custom' || kind === 'unsloth') && delivered
        ? stored.map((id) => ({ id: `${row.provider}/${id}`, name: `${name} / ${id}` }))
        : []
    return {
      id: row.provider,
      name,
      available: false,
      error: delivered
        ? `${name} is configured for this device but the device offers no models for it — is ${name} running on the device?`
        : `${name} is configured for this device but not delivered to it yet — deliver it from Settings → Providers`,
      models,
    }
  }
  try {
    const probed = await withTimeout(
      probeLocalEndpoint(kind, row.provider, row.base_url, {
        apiKey: openLocalProviderApiKey(row) ?? undefined,
        // Discovery is the one place picker detail is worth a second
        // request; the pre-run probe never sets this.
        includeModelProps: true,
      }),
      LOCAL_PROVIDER_DISCOVERY_TIMEOUT_MS,
      new Error(
        `local endpoint unreachable at ${row.base_url} — is ${name} running there?`,
      ),
    )
    if (kind === 'custom') {
      // The stored list decides which models exist; the probe only
      // says what the server stated about the ones it still lists. A
      // stored model the endpoint no longer lists keeps its row with
      // no facts at all, because last week's window isn't a fact
      // about today's server.
      const probedById = new Map(probed.models.map((model) => [model.id, model]))
      return {
        id: row.provider,
        name,
        available: true,
        models: stored.map(
          (id) =>
            probedById.get(`${row.provider}/${id}`) ?? {
              id: `${row.provider}/${id}`,
              name: `${name} / ${id}`,
            },
        ),
      }
    }
    return { id: row.provider, name, available: true, models: probed.models }
  } catch (err) {
    return {
      id: row.provider,
      name,
      available: false,
      error: err instanceof Error ? err.message : 'local endpoint probe failed',
      models:
        kind === 'custom' || kind === 'unsloth'
          ? stored.map((id) => ({ id: `${row.provider}/${id}`, name: `${name} / ${id}` }))
          : [],
    }
  }
}

/** Fixed loopback target permitted for consented model-server discovery (Slice 43). */
export interface ModelServerScanTarget {
  kind: Exclude<LocalProviderKind, 'custom'>
  provider: Exclude<LocalProviderKind, 'custom'>
  label: string
  host: '127.0.0.1'
  port: number
  baseUrl: string
  paths: readonly string[]
}

/**
 * Single source of truth for consented loopback model-server scanning.
 * Never accepts caller-supplied hosts, ports, or paths.
 */
export const MODEL_SERVER_SCAN_ALLOWLIST: readonly ModelServerScanTarget[] = [
  {
    kind: 'ollama',
    provider: 'ollama',
    label: 'Ollama',
    host: '127.0.0.1',
    port: 11434,
    baseUrl: 'http://127.0.0.1:11434',
    paths: ['/api/tags', '/api/ps', '/api/show'],
  },
  {
    kind: 'lmstudio',
    provider: 'lmstudio',
    label: 'LM Studio',
    host: '127.0.0.1',
    port: 1234,
    baseUrl: 'http://127.0.0.1:1234',
    paths: ['/api/v1/models'],
  },
  {
    kind: 'vllm',
    provider: 'vllm',
    label: 'vLLM',
    host: '127.0.0.1',
    port: 8000,
    baseUrl: 'http://127.0.0.1:8000',
    paths: ['/health', '/v1/models'],
  },
  {
    kind: 'unsloth',
    provider: 'unsloth',
    label: 'Unsloth Studio',
    host: '127.0.0.1',
    port: 8888,
    baseUrl: 'http://127.0.0.1:8888',
    paths: ['/v1/models', '/api/capabilities'],
  },
] as const

export interface NetworkScanHost {
  host: string
  source: ModelServerScanSource
  hostLabel: string
}

export interface DiscoveredModelServerEntry {
  kind: LocalProviderKind
  provider: string
  label: string
  port: number
  baseUrl: string
  models: ProviderModel[]
  capabilities?: UnslothStudioCapabilities
  source?: ModelServerScanSource
  hostLabel?: string
}

const execFileAsync = promisify(execFile)

/**
 * Check that a host extracted from a paired device or Tailscale peer is a safe
 * scan candidate (never link-local / cloud IMDS or malformed authority text).
 */
export function isSafeNetworkScanHost(raw: string): boolean {
  const host = raw.trim().replace(/^\[|\]$/g, '').toLowerCase()
  if (!host || host.length > 253) return false
  if (/[\s/@?#\\]/.test(host)) return false
  if (host === '0.0.0.0' || host === '::') return false
  if (host.startsWith('169.254.') || host === '100.100.100.200') return false
  if (host.startsWith('fe80:') || host.startsWith('fd00:ec2:')) return false
  return true
}

function formatScanBaseUrl(host: string, port: number): string {
  const clean = host.trim().replace(/^\[|\]$/g, '')
  const authority = clean.includes(':') ? `[${clean}]` : clean
  return `http://${authority}:${port}`
}

/**
 * Discover online Tailscale peers (and self's Tailscale IPv4) via the local
 * read-only `tailscale status --json` CLI when present on the hub host.
 * Skipped in `NODE_ENV=test` so tests never touch host networking.
 */
export async function discoverTailscaleScanHosts(timeoutMs = 2_000): Promise<NetworkScanHost[]> {
  if (process.env.NODE_ENV === 'test') return []
  const candidates =
    process.platform === 'darwin'
      ? ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']
      : process.platform === 'win32'
        ? ['tailscale.exe', 'C:\\Program Files\\Tailscale\\tailscale.exe']
        : ['tailscale', '/usr/bin/tailscale', '/usr/local/bin/tailscale']

  for (const bin of candidates) {
    try {
      const { stdout } = await execFileAsync(bin, ['status', '--json'], {
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
      })
      const parsed = JSON.parse(stdout) as {
        Self?: { HostName?: string; TailscaleIPs?: unknown }
        Peer?: Record<string, { HostName?: string; Online?: boolean; TailscaleIPs?: unknown }>
      }
      const out: NetworkScanHost[] = []
      const seen = new Set<string>()
      const addHost = (ips: unknown, hostLabel: string): void => {
        if (!Array.isArray(ips)) return
        const ipv4 = ips.find(
          (ip): ip is string => typeof ip === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(ip),
        )
        if (!ipv4 || !isSafeNetworkScanHost(ipv4) || seen.has(ipv4)) return
        seen.add(ipv4)
        out.push({ host: ipv4, source: 'tailscale', hostLabel })
      }
      if (parsed.Self) {
        const selfName = parsed.Self.HostName?.trim() || 'this hub'
        addHost(parsed.Self.TailscaleIPs, `Tailscale: ${selfName}`)
      }
      for (const peer of Object.values(parsed.Peer ?? {})) {
        if (out.length >= 25) break
        if (!peer || peer.Online !== true) continue
        const peerName = peer.HostName?.trim() || 'peer'
        addHost(peer.TailscaleIPs, `Tailscale: ${peerName}`)
      }
      return out
    } catch {
      // Binary missing or Tailscale not logged in; try the next path.
    }
  }
  return []
}

/**
 * Probe the allowlisted model-server ports on hub loopback and any trusted
 * network hosts (paired Open Terminal devices and online Tailscale peers).
 * Returns servers that actually answered with valid model discovery data.
 * Never writes anything to the database.
 */
import { scanOpenAiCompatPort8080 } from './local-provider-compat.js'

export async function scanAllowlistedModelServers(
  kinds?: readonly Exclude<LocalProviderKind, 'custom'>[],
  timeoutMs = 2_500,
  probeFn: typeof probeLocalEndpoint = probeLocalEndpoint,
  extraHosts?: readonly NetworkScanHost[],
  options?: { includeHubLoopback?: boolean },
): Promise<{
  targetsChecked: Exclude<LocalProviderKind, 'custom'>[]
  hostsChecked: number
  servers: DiscoveredModelServerEntry[]
}> {
  const filterSet = kinds && kinds.length > 0 ? new Set(kinds) : null
  const targets = filterSet
    ? MODEL_SERVER_SCAN_ALLOWLIST.filter((target) => filterSet.has(target.kind))
    : MODEL_SERVER_SCAN_ALLOWLIST

  const includeHubLoopback = options?.includeHubLoopback !== false
  const hosts: NetworkScanHost[] = includeHubLoopback
    ? [{ host: '127.0.0.1', source: 'loopback', hostLabel: 'This hub' }]
    : []
  const seenHosts = new Set<string>(['127.0.0.1', 'localhost', '::1'])
  for (const candidate of extraHosts ?? []) {
    const norm = candidate.host.trim().replace(/^\[|\]$/g, '').toLowerCase()
    if (!norm || seenHosts.has(norm) || !isSafeNetworkScanHost(norm)) continue
    seenHosts.add(norm)
    hosts.push({
      host: norm,
      source: candidate.source,
      hostLabel: candidate.hostLabel,
    })
  }

  const jobs = hosts.flatMap((scanHost) =>
    targets.map((target) => ({
      scanHost,
      target,
      baseUrl: scanHost.source === 'loopback' ? target.baseUrl : formatScanBaseUrl(scanHost.host, target.port),
    })),
  )

  const settled = await Promise.all(
    jobs.map(async ({ scanHost, target, baseUrl }): Promise<DiscoveredModelServerEntry | null> => {
      try {
        const probed = await withTimeout(
          probeFn(target.kind, target.provider, baseUrl, {
            includeModelProps: true,
          }),
          timeoutMs,
          new Error(`${target.label} did not answer within ${timeoutMs}ms`),
        )
        const entry: DiscoveredModelServerEntry = {
          kind: target.kind,
          provider: target.provider,
          label: target.label,
          port: target.port,
          baseUrl,
          models: probed.models,
          source: scanHost.source,
          hostLabel: scanHost.hostLabel,
        }
        if (probed.capabilities) entry.capabilities = probed.capabilities
        return entry
      } catch {
        return null
      }
    }),
  )

  const openAiCompatFound =
    filterSet === null
      ? await scanOpenAiCompatPort8080(hosts, timeoutMs, probeFn, withTimeout, formatScanBaseUrl)
      : []

  return {
    targetsChecked: targets.map((t) => t.kind),
    hostsChecked: hosts.length,
    servers: [...settled.filter((item): item is DiscoveredModelServerEntry => item !== null), ...openAiCompatFound],
  }
}

export function withTimeout<T>(promise: Promise<T>, ms: number, error: Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(error), ms)
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err: unknown) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}
