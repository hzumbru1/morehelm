/**
 * Actionable plain-English error classifier for chat, model, and device failures.
 *
 * Kept free of React/DOM imports so both the web app and `node --test` can
 * execute it directly. Always preserves the raw upstream message inside
 * `technicalDetails` for a collapsible disclosure rather than dumping raw stack
 * traces or cryptic JSON-RPC strings onto the user.
 */

export type ErrorRecoveryActionKind =
  | 'retry'
  | 'open_subscriptions'
  | 'open_devices'
  | 'open_models'
  | 'use_screenshots'
  | 'open_remote_access'

export interface ErrorRecoveryAction {
  kind: ErrorRecoveryActionKind
  label: string
}

export interface ErrorRecoveryContext {
  deviceName?: string
  harness?: string
  model?: string
  /** Whether the signed-in user can open Settings -> Providers & models (default true). */
  canManageProviders?: boolean
  /** Whether the signed-in user can open Settings -> Remote access (default true). */
  canManageRemoteAccess?: boolean
}

export interface ActionableError {
  tone: 'danger' | 'warn'
  title: string
  detail: string
  primaryAction?: ErrorRecoveryAction
  secondaryAction?: ErrorRecoveryAction
  technicalDetails: string
}

/** Optional cross-component settings deep-link event for Wave 2 shell navigation. */
export const OPEN_SETTINGS_TAB_EVENT = 'morehelm:open-settings'

export type SettingsNavigationTarget = 'subscriptions' | 'models' | 'devices' | 'remote-access'

export function dispatchSettingsNavigation(
  tab: SettingsNavigationTarget,
  target: EventTarget | undefined = typeof window !== 'undefined' ? window : undefined,
): void {
  if (!target) return
  target.dispatchEvent(new CustomEvent<{ tab: SettingsNavigationTarget }>(OPEN_SETTINGS_TAB_EVENT, { detail: { tab } }))
}

const BARE_INTERNAL_ERROR_RE =
  /^(?:error:\s)?(?:json-?rpc error(?:\s\(-?\d+\))?:\s)?internal[_ ]error\.?$/i

const CLI_AUTH_ERROR_RE =
  /(?:not (?:signed|logged) in|oauth token expired|token expired|session expired|authentication[_ ]error|invalid[_ ]api[_ ]key|invalid credentials|credentials? invalid|unauthorized|\b401\b|claude login|codex login|please log ?in|subscription expired)/i

const UNLOADED_MODEL_RE =
  /(?:model_not_loaded|model is not loaded|model not loaded|no models? (?:are )?loaded|ejected|unloaded from memory|model was ejected)/i

const LOCAL_PROVIDER_NAME_RE = /\b(?:unsloth|ollama|lm ?studio|llama\.cpp|vllm)\b/i
const LOCAL_PROVIDER_STATUS_RE = /\b(?:502|400|bad gateway|not loaded|not found|ejected|failed|error)\b/i

const PUBLIC_URL_MENTION_RE = /\bPUBLIC_URL\b|\bpublic url\b/i
const LOOPBACK_HOST_RE = /\b(?:localhost|127\.0\.0\.1|loopback)\b|::1/i
const REMOTE_HUB_UNREACHABLE_RE = /\bcannot be reached\b|\bremote devices? cannot reach\b|\bonly this computer can open\b/i

const DEVICE_UNREACHABLE_RE =
  /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENOTFOUND|ETIMEDOUT|UND_ERR_SOCKET|open-terminal is unreachable|fetch failed|connection refused|socket hang up|connection was lost|device is (?:offline|unreachable)/i

const DESKTOP_CAPTURE_DIRECT_RE =
  /screen recording|session 0|background services? cannot capture|desktop capture/i
const LIVE_DESKTOP_MENTION_RE = /\blive desktop\b/i
const DESKTOP_TIMEOUT_HINT_RE = /\btimed out\b|\btaking too long\b/i

function normalizeWhitespace(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

function isPublicUrlLoopbackError(normalized: string): boolean {
  if (!LOOPBACK_HOST_RE.test(normalized)) return false
  return PUBLIC_URL_MENTION_RE.test(normalized) || REMOTE_HUB_UNREACHABLE_RE.test(normalized)
}

function isDesktopCaptureError(normalized: string): boolean {
  if (DESKTOP_CAPTURE_DIRECT_RE.test(normalized)) return true
  return LIVE_DESKTOP_MENTION_RE.test(normalized) && DESKTOP_TIMEOUT_HINT_RE.test(normalized)
}

function resolveSubscriptionAgentLabel(raw: string, harness?: string): string {
  const normalizedHarness = harness?.trim().toLowerCase()
  if (normalizedHarness === 'claude') return 'Claude'
  if (normalizedHarness === 'codex') return 'Codex'
  if (normalizedHarness === 'gemini') return 'Gemini'
  const mentionsClaude = /\bclaude\b/i.test(raw)
  const mentionsCodex = /\bcodex\b/i.test(raw)
  const mentionsGemini = /\bgemini\b/i.test(raw)
  const count = Number(mentionsClaude) + Number(mentionsCodex) + Number(mentionsGemini)
  if (count === 1) {
    if (mentionsClaude) return 'Claude'
    if (mentionsCodex) return 'Codex'
    return 'Gemini'
  }
  return 'Claude (or Codex/Gemini)'
}

function isLocalModelContext(raw: string, model?: string): boolean {
  if (LOCAL_PROVIDER_NAME_RE.test(raw)) return true
  if (model && /^(?:local|ollama|lmstudio|lm-studio|unsloth|vllm)[:/]/i.test(model.trim())) {
    return true
  }
  return /\blocal\s+(?:model|provider|endpoint)\b/i.test(raw)
}

function summarizePlainDetail(raw: string): string {
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !/^at\s+\S+\s+\(/.test(line))
  if (!firstLine) return 'Retry the request or expand Technical details below.'
  // Avoid surfacing stack traces or raw JSON blobs as the primary body copy.
  if (firstLine.startsWith('{') || firstLine.startsWith('[') || /\bat\s+\S+\(/.test(firstLine)) {
    return 'Retry the request or expand Technical details below for the full upstream message.'
  }
  const clipped = firstLine.length > 180 ? `${firstLine.slice(0, 177)}…` : firstLine
  return clipped
}

/**
 * Translate a raw agent, provider, or transport error string into calm
 * plain-English recovery guidance with concrete next-step actions.
 */
export function classifyActionableError(
  rawError: string,
  ctx: ErrorRecoveryContext = {},
): ActionableError {
  const trimmed = rawError.trim()
  const normalized = normalizeWhitespace(trimmed)
  const deviceLabel = ctx.deviceName?.trim() || 'this computer'
  const canManageProviders = ctx.canManageProviders !== false
  const canManageRemoteAccess = ctx.canManageRemoteAccess !== false

  // 1. PUBLIC_URL / loopback misconfiguration
  if (isPublicUrlLoopbackError(normalized)) {
    return {
      tone: 'warn',
      title: 'Remote hub address cannot be reached by other computers.',
      detail: canManageRemoteAccess
        ? 'Your hub URL currently points to localhost/loopback. Configure a reachable address or Tailscale URL in Remote Access, then retry.'
        : 'Your hub URL currently points to localhost/loopback. Ask a server admin to configure a reachable address or Tailscale URL in Remote Access, then retry.',
      primaryAction: canManageRemoteAccess
        ? { kind: 'open_remote_access', label: 'Open Remote Access' }
        : { kind: 'retry', label: 'Retry' },
      ...(canManageRemoteAccess ? { secondaryAction: { kind: 'retry' as const, label: 'Retry' } } : {}),
      technicalDetails: trimmed,
    }
  }

  // 2. Unsloth / Ollama / LM Studio unloaded or ejected local model
  if (
    UNLOADED_MODEL_RE.test(normalized) ||
    (isLocalModelContext(normalized, ctx.model) && LOCAL_PROVIDER_STATUS_RE.test(normalized))
  ) {
    return {
      tone: 'warn',
      title: "This local model isn't loaded right now.",
      detail: canManageProviders
        ? `Load the model in Ollama, LM Studio, or Unsloth on ${deviceLabel}, or switch to another available model before retrying.`
        : `Load the model in Ollama, LM Studio, or Unsloth on ${deviceLabel}, switch to another available model, or ask a workspace admin to check Providers & models.`,
      primaryAction: { kind: 'retry', label: 'Retry' },
      ...(canManageProviders ? { secondaryAction: { kind: 'open_models' as const, label: 'Check Models' } } : {}),
      technicalDetails: trimmed,
    }
  }

  // 3. Desktop capture / Windows Session 0 / macOS Screen Recording
  if (isDesktopCaptureError(normalized)) {
    return {
      tone: 'warn',
      title: 'Live desktop capture is unavailable right now.',
      detail:
        'Background services on Windows or missing Screen Recording permission can block live video. Switch to Screenshots instead.',
      primaryAction: { kind: 'use_screenshots', label: 'Use Screenshots instead' },
      secondaryAction: { kind: 'retry', label: 'Retry' },
      technicalDetails: trimmed,
    }
  }

  // 4. Bare "Internal error" or Claude / Codex / Gemini CLI auth failure / expired login
  const isOwnerHarness =
    ctx.harness === 'claude' || ctx.harness === 'codex' || ctx.harness === 'gemini'
  if (
    BARE_INTERNAL_ERROR_RE.test(normalized) ||
    CLI_AUTH_ERROR_RE.test(normalized) ||
    (isOwnerHarness && /\binternal[_ ]error\b/i.test(normalized))
  ) {
    const agentLabel = resolveSubscriptionAgentLabel(normalized, ctx.harness)
    return {
      tone: 'danger',
      title: `${agentLabel} returned an error or isn't signed in on ${deviceLabel}.`,
      detail: canManageProviders
        ? 'Check your CLI subscription sign-in on this computer in Subscriptions, then retry your message.'
        : 'Check your CLI subscription sign-in on this computer, or ask a workspace admin to check Providers & models, then retry your message.',
      primaryAction: canManageProviders
        ? { kind: 'open_subscriptions', label: 'Open Subscriptions' }
        : { kind: 'retry', label: 'Retry' },
      ...(canManageProviders ? { secondaryAction: { kind: 'retry' as const, label: 'Retry' } } : {}),
      technicalDetails: trimmed,
    }
  }

  // 5. Remote computer unreachable / connection dropped
  if (DEVICE_UNREACHABLE_RE.test(normalized)) {
    const subject = ctx.deviceName?.trim() || 'This computer'
    return {
      tone: 'warn',
      title: `${subject} can't be reached right now.`,
      detail: `Check that ${subject} is awake, connected to the network, and running MoreHelm, then retry.`,
      primaryAction: { kind: 'retry', label: 'Retry' },
      secondaryAction: { kind: 'open_devices', label: 'Check Computer' },
      technicalDetails: trimmed,
    }
  }

  // 6. Calm fallback preserving full upstream error in Technical details
  return {
    tone: 'danger',
    title: 'This request could not be completed.',
    detail: summarizePlainDetail(trimmed),
    primaryAction: { kind: 'retry', label: 'Retry' },
    technicalDetails: trimmed,
  }
}
