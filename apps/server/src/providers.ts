/**
 * Provider/model references and provider credentials (Settings → Providers).
 *
 * A model is named exactly as OpenCode's ACP agent advertises it: the model
 * config-option value `<provider>/<model>` (e.g.
 * `anthropic/claude-sonnet-4-5`, matching OpenCode's `src/acp/config-option.ts`
 * `advertisedModel`). That value is what the
 * conversation stores and what `session/set_config_option` receives, so no
 * translation layer sits between the picker and the agent.
 *
 * Provider credentials are API keys sealed on the hub the same way the OIDC
 * client secret is: AES-256-GCM under `INSTANCE_SECRET_KEY` (see
 * `settings.ts`), write-only, never returned, logged or audited. They are
 * only ever decrypted in memory: to be injected into a *local* agent child
 * (see `loadProviderCredentialEnv`), or to be delivered to a remote device's
 * OpenCode config through the device files API (see
 * `src/device/credentials.ts` — Open Terminal's agent session create takes
 * no `env` field, so the config file is the only hub-to-device channel).
 * A remote device without a delivered key runs its agent with the
 * credentials its own user configured with `opencode auth login`
 * (see `docs/providers-models.md`).
 */
import type { Db } from './db.js'
import {
  decryptInstanceSecret,
  encryptInstanceSecret,
  InstanceSecretKeyMissingError,
  resolveInstanceSecretKey,
  SECRET_CIPHERTEXT_VERSION,
  SECRET_CIPHERTEXT_VERSION_AAD,
  sealedSecretVersion,
} from './settings.js'

/** Longest accepted `<provider>/<model>` reference. */
export const MAX_MODEL_REF_LENGTH = 192
/** Longest accepted provider id. */
export const MAX_PROVIDER_ID_LENGTH = 64
/** Longest accepted provider credential (API keys are far shorter). */
export const MAX_CREDENTIAL_SECRET_LENGTH = 4096
/** Longest accepted environment variable name. */
export const MAX_ENV_VAR_LENGTH = 64

/** 503 message for a provider-credential write without a usable instance key. */
export const PROVIDER_CREDENTIAL_KEY_MISSING_MESSAGE =
  'INSTANCE_SECRET_KEY is not configured (32 bytes as hex or base64), so the provider credential cannot be stored; set it and retry'

/** A parsed `<provider>/<model>` reference. */
export interface ModelRef {
  provider: string
  model: string
}

/**
 * Parse and validate a `<provider>/<model>` reference.
 *
 * Returns null for anything that is not a non-empty `provider/model` pair
 * without whitespace or control characters. The provider id is the lowercase
 * id OpenCode uses (`anthropic`, `openai`, …); the model id is used verbatim
 * because providers spell their models freely (`claude-sonnet-4-5`,
 * `gpt-5.2`, …) — including slashes of its own, so local models whose keys
 * contain one (`lmstudio/qwen/qwen4-35b-a3b`) parse with the provider taken
 * from the *first* slash. The whole value is the ACP model value, so the
 * canonical string is returned unchanged.
 */
export function parseModelRef(value: unknown): ModelRef | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_MODEL_REF_LENGTH) return null
  const slash = trimmed.indexOf('/')
  if (slash <= 0 || slash === trimmed.length - 1) return null
  // Split on the first slash only: the model id may contain slashes of its
  // own (LM Studio model keys do: `lmstudio/qwen/qwen4-35b-a3b`).
  const provider = trimmed.slice(0, slash)
  const model = trimmed.slice(slash + 1)
  if (!isProviderId(provider) || !isModelId(model)) return null
  return { provider, model }
}

/** Provider id shape: lowercase letters, digits, dashes, starting alnum. */
export function isProviderId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_PROVIDER_ID_LENGTH &&
    /^[a-z0-9][a-z0-9-]*$/.test(value)
  )
}

function isModelId(value: string): boolean {
  // No whitespace or control characters; anything else is the provider's spelling.
  return value.length > 0 && !/[\s\x00-\x1f\x7f]/.test(value)
}

/** Environment variable name shape (`ANTHROPIC_API_KEY`). */
export function isEnvVarName(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_ENV_VAR_LENGTH &&
    /^[A-Z][A-Z0-9_]*$/.test(value)
  )
}

/**
 * Environment variable OpenCode reads a provider's API key from, matching
 * upstream OpenCode's provider definitions
 * (`packages/ai/src/providers/<provider>.ts`, `Provider.apiKey(...)`).
 *
 * Providers with several accepted names use the first one OpenCode tries.
 * Unknown providers fall back to the `<PROVIDER>_API_KEY` convention, which
 * holds for every verified single-var provider; a caller that knows better
 * passes an explicit `envVar` instead.
 */
const PROVIDER_ENV_VARS: Readonly<Record<string, string>> = {
  alibaba: 'DASHSCOPE_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  assemblyai: 'ASSEMBLYAI_API_KEY',
  azure: 'AZURE_OPENAI_API_KEY',
  baseten: 'BASETEN_API_KEY',
  bedrock: 'AWS_BEARER_TOKEN_BEDROCK',
  byteplus: 'BYTEPLUS_API_KEY',
  cartesia: 'CARTESIA_API_KEY',
  cerebras: 'CEREBRAS_API_KEY',
  cohere: 'COHERE_API_KEY',
  deepgram: 'DEEPGRAM_API_KEY',
  deepinfra: 'DEEPINFRA_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  elevenlabs: 'ELEVENLABS_API_KEY',
  fireworks: 'FIREWORKS_API_KEY',
  google: 'GOOGLE_GENERATIVE_AI_API_KEY',
  groq: 'GROQ_API_KEY',
  huggingface: 'HF_TOKEN',
  meta: 'META_API_KEY',
  minimax: 'MINIMAX_API_KEY',
  mistral: 'MISTRAL_API_KEY',
  moonshot: 'MOONSHOT_API_KEY',
  nvidia: 'NVIDIA_API_KEY',
  openai: 'OPENAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  perplexity: 'PERPLEXITY_API_KEY',
  togetherai: 'TOGETHER_API_KEY',
  venice: 'VENICE_API_KEY',
  vercel: 'AI_GATEWAY_API_KEY',
  vertex: 'GOOGLE_VERTEX_API_KEY',
  volcengine: 'ARK_API_KEY',
  xai: 'XAI_API_KEY',
  zai: 'ZAI_API_KEY',
}

export function defaultEnvVarForProvider(provider: string): string {
  const known = PROVIDER_ENV_VARS[provider]
  if (known) return known
  return `${provider.toUpperCase().replace(/-/g, '_')}_API_KEY`
}

/** A stored provider credential row (ciphertext included; never returned). */
export interface ProviderCredentialRow {
  org_id: string
  provider: string
  env_var: string
  secret_ciphertext: string
  created_at: string
  updated_at: string
}

/** The row identity a provider credential is bound to when sealed (C10). */
export interface ProviderCredentialIdentity {
  orgId: string
  provider: string
  envVar: string
}

/**
 * The GCM additional authenticated data binding a provider credential to
 * its row: org + provider + env var, JSON-encoded so no field value can
 * blur into another. A ciphertext sealed with this AAD opens only for the
 * row it was sealed for — transplanting it into another provider's row
 * (or another org's) fails authentication instead of silently decrypting
 * to the wrong credential.
 */
export function providerCredentialAad(identity: ProviderCredentialIdentity): string {
  return `provider-credential:${JSON.stringify([identity.orgId, identity.provider, identity.envVar])}`
}

function identityOfRow(row: ProviderCredentialRow): ProviderCredentialIdentity {
  return { orgId: row.org_id, provider: row.provider, envVar: row.env_var }
}

/**
 * Seal a provider credential. Throws a 503 when `INSTANCE_SECRET_KEY` is
 * unusable.
 *
 * With an `identity`, the ciphertext is AAD-bound to that provider row
 * (the `v2` format); without one it is sealed unbound (the legacy `v1`
 * format), which is kept for the local-provider API keys that share this
 * helper under their own table's rules.
 */
export function sealProviderCredential(
  secret: string,
  identity?: ProviderCredentialIdentity,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const key = resolveInstanceSecretKey(env)
  if (!key) throw new InstanceSecretKeyMissingError(PROVIDER_CREDENTIAL_KEY_MISSING_MESSAGE)
  return encryptInstanceSecret(secret, key, identity ? providerCredentialAad(identity) : undefined)
}

/**
 * Open a stored provider credential.
 *
 * Returns null instead of throwing when the key is missing/invalid or the
 * ciphertext cannot be authenticated (rotated key, tampered row), so callers
 * can proceed without the credential instead of failing the run. The
 * plaintext is only held for the duration of one child spawn.
 *
 * A bound (`v2`) ciphertext opens only when `identity` names the row it
 * was sealed for; an unbound legacy (`v1`) ciphertext opens as before, so
 * credentials stored before the binding existed keep working (and are
 * upgraded on load — see {@link loadProviderCredentialEnv}).
 */
export function openProviderCredential(
  ciphertext: string,
  identity?: ProviderCredentialIdentity,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const key = resolveInstanceSecretKey(env)
  if (!key) return null
  try {
    if (sealedSecretVersion(ciphertext) === SECRET_CIPHERTEXT_VERSION_AAD) {
      if (!identity) return null
      return decryptInstanceSecret(ciphertext, key, providerCredentialAad(identity))
    }
    return decryptInstanceSecret(ciphertext, key)
  } catch {
    return null
  }
}

/**
 * Decrypt every stored provider credential of one org into the environment
 * map a local agent child needs (`{ ANTHROPIC_API_KEY: '…' }`).
 *
 * Undecryptable rows are skipped with a warning that names only the provider,
 * never the secret: the run then relies on whatever the hub host already
 * configured (`opencode auth login`), exactly as before this slice.
 */
export async function loadProviderCredentialEnv(
  db: Db,
  orgId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Record<string, string>> {
  const rows = await db.all<ProviderCredentialRow>(
    `SELECT org_id, provider, env_var, secret_ciphertext, created_at, updated_at
       FROM provider_credentials
      WHERE org_id = $1`,
    [orgId],
  )
  const result: Record<string, string> = {}
  for (const row of rows) {
    const secret = openProviderCredential(row.secret_ciphertext, identityOfRow(row), env)
    if (secret === null) {
      console.warn(
        `[providers] stored credential for provider "${row.provider}" cannot be decrypted; skipping it`,
      )
      continue
    }
    if (secret.length === 0) continue
    result[row.env_var] = secret
    if (sealedSecretVersion(row.secret_ciphertext) === SECRET_CIPHERTEXT_VERSION) {
      // Lazy binding upgrade (C10): a pre-binding ciphertext is re-sealed
      // bound to its row the first time it is successfully opened, so the
      // window in which it could be transplanted into another row closes
      // as credentials are used. Best-effort: a failed rewrite leaves the
      // legacy value opening exactly as before.
      try {
        const upgraded = sealProviderCredential(secret, identityOfRow(row), env)
        await db.run(
          `UPDATE provider_credentials SET secret_ciphertext = $1
            WHERE org_id = $2 AND provider = $3`,
          [upgraded, row.org_id, row.provider],
        )
      } catch {
        /* best-effort upgrade; the legacy ciphertext still opens */
      }
    }
  }
  return result
}
