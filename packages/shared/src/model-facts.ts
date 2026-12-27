/**
 * Honest model facts and the context-meter rules that read them.
 *
 * The one convention behind everything in this file: absence means
 * unknown. A probe keeps a fact only when the server stated it in a
 * field the hub understands, and the UI never fills a gap with a guess,
 * a default, or a number borrowed from a neighbouring field. That
 * sounds obvious until a server offers three context numbers at once —
 * one it allocated, one it could allocate, and one the weights were
 * trained for — which is why the three live in separate fields below
 * and only `served` may ever become a limit or a meter denominator.
 *
 * The helpers are pure and live in shared on purpose: the web app has
 * no test runner, so the server tests import these functions and pin
 * the wording and the warning truth table here, where both sides can
 * see them.
 */

/**
 * The context numbers a server stated for one model, each in tokens
 * and each absent when the server didn't state it.
 *
 * - `served` is the window the model is actually loaded at right now.
 *   It's the only one of the three that describes what a request
 *   gets, so it's the only one that may reach a harness as a
 *   compaction limit or stand under a context meter.
 * - `ceiling` is the most the server says it could load the model at.
 *   Useful for "roughly what could this do", useless as a limit.
 * - `native` is what the weights were trained for. Servers routinely
 *   run far below it, and occasionally above it, so it isn't a
 *   promise in either direction — except that a run bigger than every
 *   bound a server stated certainly won't fit as-is, which is all the
 *   switch warning asks of it.
 */
export interface ModelContextFacts {
  served?: number
  ceiling?: number
  native?: number
}

/** Reasoning support a server stated; `effortLevels` absent means it didn't name any. */
export interface ModelReasoningFacts {
  effortLevels?: string[]
}

/** One model a device's agent can run, with the facts its server stated. */
export interface ProviderModel {
  /** ACP model value (`<provider>/<model>`). */
  id: string
  /** Display name (`Provider / Model`). */
  name: string
  /** Context numbers, absent entirely when discovery learned none. */
  context?: ModelContextFacts
  /**
   * Whether the server has the model in memory. Absent means the hub
   * couldn't tell — a failed probe of the loaded list is not the same
   * answer as an empty one, and the two must not render alike.
   */
  loaded?: boolean
  /** Vision input, only when the server said so either way. */
  vision?: boolean
  /** Present only when the server stated reasoning support. */
  reasoning?: ModelReasoningFacts
  /** Quantization as the server spells it, sanitised and length-capped. */
  quantization?: string
}

/**
 * What the last recorded run in a conversation reported about its
 * context (`GET /api/conversations/:id/context`).
 *
 * This describes a run, not a conversation. Every run starts a fresh
 * agent session and the hub doesn't replay the transcript into it, so
 * there's no such thing as how full the conversation is — there's
 * only how big the last run got, which is still the number that tells
 * you whether a smaller model could carry work like it.
 *
 * Every field is nullable because unknown is a real answer: no run
 * has been recorded yet, the agent reported tokens but no context, or
 * it reported a context without the window it was measured against.
 */
export interface ConversationContext {
  /** Context tokens at the agent's last report; null when unreported. */
  used: number | null
  /** Window the agent measured against, when it reported one. */
  size: number | null
  /** Model that run used, when the hub recorded one. */
  model: string | null
  /** When that run's usage landed (ISO-8601); null when there's no row. */
  recordedAt: string | null
}

/** What OpenCode 2.4.5 reports for a model whose size nobody told it. */
const OPENCODE_FALLBACK_CONTEXT = 200_000

/** Cloud providers whose model sizes OpenCode knows from its own catalog. */
const CATALOG_PROVIDERS: ReadonlySet<string> = new Set([
  'alibaba',
  'amazon-bedrock',
  'anthropic',
  'azure',
  'baseten',
  'cerebras',
  'cloudflare-ai-gateway',
  'cloudflare-workers-ai',
  'cohere',
  'deepinfra',
  'deepseek',
  'fireworks-ai',
  'github-copilot',
  'github-models',
  'gitlab',
  'google',
  'google-vertex',
  'google-vertex-anthropic',
  'groq',
  'huggingface',
  'kimi-for-coding',
  'meta',
  'minimax',
  'mistral',
  'moonshotai',
  'nvidia',
  'openai',
  'opencode',
  'opencode-go',
  'openrouter',
  'perplexity',
  'togetherai',
  'venice',
  'vercel',
  'xai',
  'zai',
  'zhipuai',
])

/**
 * The window size an agent reported, or null when it is only OpenCode's
 * stand-in. OpenCode says exactly 200,000 for every model it has no size
 * for, so that number counts only for a provider in its catalog.
 */
export function reportedContextSize(size: number | null, model: string | null): number | null {
  if (size !== OPENCODE_FALLBACK_CONTEXT || model === null) return size
  return CATALOG_PROVIDERS.has(model.split('/')[0] ?? '') ? size : null
}

/**
 * The level at which OpenCode 2.4.5 compacts by itself with its default
 * settings: it keeps 15% of the window free, and at least 16,000 tokens
 * once the window has room for that.
 */
export function autoCompactionTokens(size: number): number {
  return size - Math.max(Math.floor(size * 0.15), size >= 32_000 ? 16_000 : 0)
}

/** Compact display form for a context window: 32768 → "32k", 1048576 → "1M". */
export function formatContextLength(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return ''
  if (tokens >= 1_048_576) {
    const millions = tokens / 1_048_576
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`
  }
  if (tokens < 1024) return `${Math.round(tokens)}`
  if (tokens % 1024 === 0) return `${tokens / 1024}k`
  if (tokens % 1000 === 0) return `${tokens / 1000}k`
  return `${Math.round(tokens / 1000)}k`
}

/**
 * The short suffix a native `<option>` can carry: one context number,
 * labelled with which number it is, plus the loaded state when the
 * context number doesn't already imply it. A dropdown row has no room
 * for the full story, and a bare "256k ctx" was the original bug — it
 * looked like a promise whatever field it came from.
 */
export function modelOptionSuffix(model: ProviderModel): string {
  const context = model.context
  const parts: string[] = []
  if (context?.served) parts.push(`${formatContextLength(context.served)} loaded`)
  else if (context?.ceiling) parts.push(`${formatContextLength(context.ceiling)} max`)
  else if (context?.native) parts.push(`${formatContextLength(context.native)} native`)
  if (!context?.served && model.loaded === false) parts.push('not loaded')
  else if (!context?.served && model.loaded === true) parts.push('loaded')
  return parts.length > 0 ? ` · ${parts.join(' · ')}` : ''
}

/**
 * Every fact the server stated, in one line, for the detail line under
 * a chosen model and the Settings list. Empty when the server stated
 * nothing — callers show their own "the server didn't say" wording
 * rather than rendering a blank that looks like a loading state.
 */
export function modelFactsLine(model: ProviderModel): string {
  const parts: string[] = []
  const context = model.context
  if (context?.served) parts.push(`${formatContextLength(context.served)} context loaded`)
  if (context?.ceiling) parts.push(`${formatContextLength(context.ceiling)} max`)
  if (context?.native) parts.push(`${formatContextLength(context.native)} native`)
  if (model.loaded === true && !context?.served) parts.push('loaded')
  if (model.loaded === false) parts.push('not loaded')
  if (model.vision === true) parts.push('vision')
  if (model.reasoning) {
    const levels = model.reasoning.effortLevels
    parts.push(levels && levels.length > 0 ? `reasoning (${levels.join('/')})` : 'reasoning')
  }
  if (model.quantization) parts.push(model.quantization)
  return parts.join(' · ')
}

/** What the context meter should say, decided before any rendering. */
export interface ContextMeterReading {
  /** The whole line, ready to render. */
  text: string
  /** Share of the window the last run used; null when there's no denominator. */
  percent: number | null
  /** Tokens the reading is about; null before any run reported them. */
  used: number | null
  /** The window it is measured against; null when nobody stated one. */
  size: number | null
  /** The window the agent itself worked with, which decides when it compacts. */
  agentSize: number | null
  /** True when the recorded run used a different model than the one now chosen. */
  stale: boolean
  /** Which run this is about, and with which model when that differs. */
  source: string
}

/**
 * Read the last run's context against the best denominator anyone
 * actually stated: the window the agent itself measured against
 * first, then the window a probe found the run's model loaded at, and
 * otherwise no denominator at all. A numerator alone is still worth
 * showing; a percentage invented from a ceiling or a training window
 * isn't, because it would move when nobody changed anything real.
 *
 * `served` has to belong to the model the recorded run used, not the
 * one currently chosen — the caller looks it up that way. When those
 * models differ the reading says so, since a meter that quietly
 * re-labels last week's run as this model's is worse than no meter.
 */
function defaultFormatTimestamp(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const yyyy = date.getUTCFullYear()
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(date.getUTCDate()).padStart(2, '0')
  const hh = String(date.getUTCHours()).padStart(2, '0')
  const min = String(date.getUTCMinutes()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd} ${hh}:${min} UTC`
}

export function contextMeterReading(input: {
  last: ConversationContext | null
  /** Probed served window of the recorded run's model, when known. */
  served?: number
  /** Model now chosen for the conversation; null means device default. */
  currentModel?: string | null
  /** `This run` while readings are live; the recorded reading is the last reported run. */
  subject?: string
  /** Optional formatter for `last.recordedAt` (defaults to UTC `YYYY-MM-DD HH:MM UTC`). */
  formatTimestamp?: (iso: string) => string
}): ContextMeterReading {
  const { last } = input
  const formatTs = input.formatTimestamp ?? defaultFormatTimestamp
  const recordedLabel = last?.recordedAt ? formatTs(last.recordedAt) : null
  if (!last || last.used === null || last.used <= 0) {
    return {
      text:
        recordedLabel !== null
          ? `Last reported run (${recordedLabel}) context unknown — the agent didn't report it`
          : 'No run context yet — it appears after a run reports it',
      percent: null,
      used: null,
      size: null,
      agentSize: null,
      stale: false,
      source: '',
    }
  }
  const stale = last.model !== null && (input.currentModel ?? null) !== last.model
  const denominator = last.size ?? input.served
  const used = formatContextLength(last.used)
  let percent: number | null = null
  const subject = input.subject ?? 'Last reported run'
  let text = `${subject} used ${used} context (the model's full size is unknown)`
  if (denominator && denominator > 0) {
    percent = Math.round((last.used / denominator) * 100)
    text = `${subject} ${used} of ${formatContextLength(denominator)} context (${percent}%)`
  }
  let source = ''
  if (recordedLabel !== null) source += ` · ${recordedLabel}`
  if (stale) source += ` · from ${last.model}, not the model now chosen`
  return {
    text: text + source,
    percent,
    used: last.used,
    size: denominator || null,
    agentSize: last.size || null,
    stale,
    source: subject + source,
  }
}

/** A switch that's worth a question before it happens. Never a refusal. */
export interface ModelSwitchWarning {
  /** `served` when the target is loaded too small; `upper-bound` when even its stated bounds are too small. */
  kind: 'served' | 'upper-bound'
  used: number
  limit: number
  /** The sentence the dialog shows, in full. */
  message: string
}

/**
 * Would a run the size of the last one fit the model being switched
 * to? The warning fires only on certainty, because a dialog that
 * cries wolf on unknowns teaches people to click through the real
 * one:
 *
 * - The last run's context has to be known. No number, no warning.
 * - A target loaded at a known window smaller than that run warns,
 *   since the server has already allocated less than the work needed.
 * - A target with no served window warns only when the run exceeds a
 *   stated ceiling — the most the server says it will allocate. A
 *   native training window is NOT a hard bound (servers can run above
 *   or below it), so a model that only reports `native` never warns.
 * - A target that stated neither `served` nor `ceiling` never warns.
 *
 * The wording carries the fresh-session fact because that's the
 * misunderstanding the dialog exists inside of: switching models
 * doesn't truncate a transcript the hub never replays, it only
 * changes how much room the next run gets.
 */
export function modelSwitchWarning(
  lastUsed: number | null | undefined,
  target: ProviderModel | null | undefined,
): ModelSwitchWarning | null {
  if (!lastUsed || lastUsed <= 0 || !target?.context) return null
  const { served, ceiling } = target.context
  const tail =
    'Each run starts a fresh agent session and the hub doesn\'t replay this conversation into it, ' +
    'so switching won\'t truncate the transcript — it only changes how much room the next run gets, ' +
    'and the agent may compact sooner or the server may refuse a run that size.'
  if (served) {
    if (lastUsed <= served) return null
    return {
      kind: 'served',
      used: lastUsed,
      limit: served,
      message:
        `The last reported run used ${formatContextLength(lastUsed)} of context, and ${target.name} is ` +
        `loaded at ${formatContextLength(served)}. A run that size wouldn't fit as-is. ${tail}`,
    }
  }
  if (!ceiling) return null
  if (lastUsed <= ceiling) return null
  return {
    kind: 'upper-bound',
    used: lastUsed,
    limit: ceiling,
    message:
      `The last reported run used ${formatContextLength(lastUsed)} of context, which is past the ${formatContextLength(ceiling)} ` +
      `ceiling the server stated for ${target.name}. ` +
      `However it loads that model, a run that size won't fit as-is. ${tail}`,
  }
}
