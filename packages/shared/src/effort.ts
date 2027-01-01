/**
 * Thinking / reasoning effort: one ordered scale for every harness.
 *
 * Harnesses and models each accept a different slice of the same ladder
 * (OpenAI reasoning models: none…xhigh or max; Claude Code: low…max;
 * Gemini CLI and local servers: fewer, or none at all). The hub stores
 * and sends one canonical level from this scale, and whoever applies it
 * maps it to the closest value the agent actually offers, so a level
 * picked for one model never breaks a turn on another.
 *
 * Pure and dependency-free on purpose: the server, the web composer and
 * the tests all read the same truth table from here.
 */

/** Every level the hub understands, weakest first. */
export const EFFORT_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/** One canonical thinking / reasoning effort level. */
export type EffortLevel = (typeof EFFORT_LEVELS)[number]

/**
 * Per-message thinking / reasoning effort selector for chat prompts.
 * Widened from the original `low | medium | high`; those three values,
 * already stored in the database and in browsers, still parse unchanged.
 */
export type PromptEffort = EffortLevel

/** Accepted `effort` values on prompt routes (every canonical level). */
export const PROMPT_EFFORTS: readonly PromptEffort[] = EFFORT_LEVELS

export function isPromptEffort(value: unknown): value is PromptEffort {
  return typeof value === 'string' && (EFFORT_LEVELS as readonly string[]).includes(value)
}

export const isEffortLevel = isPromptEffort

export interface EffortLevelMeta {
  /** Button label. */
  label: string
  /** One line on when to pick it. */
  description: string
}

export const EFFORT_LEVEL_META: Readonly<Record<EffortLevel, EffortLevelMeta>> = {
  none: { label: 'None', description: 'No extended thinking; fastest replies.' },
  minimal: { label: 'Minimal', description: 'A quick glance; simple edits and lookups.' },
  low: { label: 'Low', description: 'Light reasoning for small, well-scoped tasks.' },
  medium: { label: 'Medium', description: 'Everyday work: balanced speed and depth.' },
  high: { label: 'High', description: 'Features and debugging that need careful steps.' },
  xhigh: { label: 'Extra high', description: 'Large refactors and long multi-file changes.' },
  max: { label: 'Max', description: 'Stubborn bugs; the most thinking, slowest and costliest.' },
}

/**
 * Prompt guidance per level, sent inside the per-turn directives block so
 * agents without an effort selector still get the intent.
 */
export const EFFORT_PROMPT_GUIDANCE: Readonly<Record<EffortLevel, string>> = {
  none: 'Reasoning effort: none — answer immediately and directly, without deliberating.',
  minimal:
    'Reasoning effort: minimal — respond quickly with only the reasoning the task strictly needs.',
  low: 'Reasoning effort: low — respond directly and efficiently without lengthy deliberation or unnecessary detours.',
  medium:
    'Reasoning effort: medium — use balanced reasoning, verify key steps, and provide a clear answer.',
  high: 'Reasoning effort: high — think deeply and methodically, consider edge cases and trade-offs, and double-check your work before answering.',
  xhigh:
    'Reasoning effort: extra high — plan thoroughly, work through large multi-step changes carefully, and verify each part before answering.',
  max: 'Reasoning effort: max — use the deepest reasoning available, explore alternative hypotheses, and rigorously verify the result before answering.',
}

/** Position on the scale; higher means more thinking. */
export function effortRank(level: EffortLevel): number {
  return EFFORT_LEVELS.indexOf(level)
}

/** Spellings agents and servers use for the canonical levels. */
const EFFORT_ALIASES: Readonly<Record<string, EffortLevel>> = {
  none: 'none',
  off: 'none',
  disabled: 'none',
  nothink: 'none',
  minimal: 'minimal',
  minimum: 'minimal',
  min: 'minimal',
  low: 'low',
  light: 'low',
  medium: 'medium',
  med: 'medium',
  moderate: 'medium',
  balanced: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  extrahigh: 'xhigh',
  veryhigh: 'xhigh',
  max: 'max',
  maximum: 'max',
}

/**
 * The canonical level a raw value or label names (`"Extra high"`,
 * `"x-high"`, `"XHIGH"`, `"off"`), or null when it names none of them.
 */
export function normalizeEffortLevel(raw: unknown): EffortLevel | null {
  if (typeof raw !== 'string' || raw.length > 64) return null
  const key = raw.trim().toLowerCase().replace(/[\s_\-.]+/g, '')
  return EFFORT_ALIASES[key] ?? null
}

/** Canonical levels out of raw values, deduplicated and in scale order. */
export function normalizeEffortLevels(raw: readonly unknown[] | undefined | null): EffortLevel[] {
  if (!raw) return []
  const found = new Set<EffortLevel>()
  for (const value of raw) {
    const level = normalizeEffortLevel(value)
    if (level) found.add(level)
  }
  return EFFORT_LEVELS.filter((level) => found.has(level))
}

/**
 * What each harness offers when neither the agent nor the model named
 * its levels. Conservative on purpose: a level listed here must be one
 * the harness accepts for its common models.
 */
export const HARNESS_EFFORT_FALLBACK: Readonly<Record<string, readonly EffortLevel[]>> = {
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  codex: ['low', 'medium', 'high', 'xhigh'],
  gemini: ['low', 'medium', 'high'],
  opencode: ['low', 'medium', 'high'],
  mock: ['low', 'medium', 'high'],
}

const GENERIC_FALLBACK: readonly EffortLevel[] = ['low', 'medium', 'high']

/** The level a harness starts on before anyone picks one. */
export const HARNESS_EFFORT_DEFAULT: Readonly<Record<string, EffortLevel>> = {
  claude: 'medium',
  codex: 'medium',
  gemini: 'medium',
  opencode: 'medium',
  mock: 'medium',
}

export function defaultEffortFor(harness: string | null | undefined): EffortLevel {
  return (harness && HARNESS_EFFORT_DEFAULT[harness]) || 'medium'
}

/** Where a supported-levels answer came from, most trustworthy first. */
export type EffortLevelsSource = 'agent' | 'model' | 'harness'

export interface SupportedEffortInput {
  harness?: string | null
  /** The chosen model's facts (`ProviderModel`-shaped); only `reasoning` is read. */
  model?: { reasoning?: { effortLevels?: readonly string[] } } | null
  /** Raw values (or labels) the agent's live ACP effort selector offers. */
  advertised?: readonly string[] | null
}

export interface SupportedEffort {
  levels: EffortLevel[]
  source: EffortLevelsSource
}

/**
 * The levels one harness + model accepts, in scale order: the agent's
 * live selector when it offers one, then the levels the model's server
 * stated, then the harness fallback. Never empty.
 */
export function resolveSupportedEffort(input: SupportedEffortInput): SupportedEffort {
  const advertised = normalizeEffortLevels(input.advertised)
  if (advertised.length > 0) return { levels: advertised, source: 'agent' }
  const stated = normalizeEffortLevels(input.model?.reasoning?.effortLevels)
  if (stated.length > 0) return { levels: stated, source: 'model' }
  const fallback = (input.harness && HARNESS_EFFORT_FALLBACK[input.harness]) || GENERIC_FALLBACK
  return { levels: [...fallback], source: 'harness' }
}

export function supportedEffortLevels(input: SupportedEffortInput): EffortLevel[] {
  return resolveSupportedEffort(input).levels
}

/**
 * The supported level closest to `requested` by rank; a tie goes to the
 * lower (cheaper) level. Null only when `supported` is empty.
 */
export function nearestSupportedEffort(
  requested: EffortLevel,
  supported: readonly EffortLevel[],
): EffortLevel | null {
  if (supported.includes(requested)) return requested
  const want = effortRank(requested)
  let best: EffortLevel | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  for (const level of EFFORT_LEVELS) {
    if (!supported.includes(level)) continue
    const distance = Math.abs(effortRank(level) - want)
    // Scale order is ascending, so the first at a distance is the lower one.
    if (distance < bestDistance) {
      best = level
      bestDistance = distance
    }
  }
  return best
}

/** A raw agent select value paired with the level it names. */
export interface AdvertisedEffortValue {
  value: string
  name?: string | null
}

/**
 * Pick the agent's own value for the level nearest to `requested`. Each
 * advertised entry is read by its value first and its label second, so
 * `{ value: "x_high", name: "Extra high" }` counts as `xhigh`. Null when
 * no entry names a known level.
 */
export function pickAdvertisedEffort(
  requested: EffortLevel,
  advertised: readonly AdvertisedEffortValue[],
): { value: string; level: EffortLevel } | null {
  const byLevel = new Map<EffortLevel, string>()
  for (const entry of advertised) {
    const level = normalizeEffortLevel(entry.value) ?? normalizeEffortLevel(entry.name)
    if (level && !byLevel.has(level)) byLevel.set(level, entry.value)
  }
  const level = nearestSupportedEffort(requested, [...byLevel.keys()])
  if (!level) return null
  return { value: byLevel.get(level) as string, level }
}

export interface ComposerEffortState {
  supported: EffortLevel[]
  effective: EffortLevel
  fallbackFrom: EffortLevel | null
  fallbackNote: string | null
}

/**
 * Resolve which reasoning effort levels a harness + model supports, and what
 * the effective level is when the user's persisted choice isn't offered.
 */
export function resolveComposerEffortState(
  input: SupportedEffortInput & { requested: EffortLevel },
): ComposerEffortState {
  const supported = supportedEffortLevels(input)
  const effective =
    nearestSupportedEffort(input.requested, supported) ??
    supported[0] ??
    defaultEffortFor(input.harness)
  if (effective !== input.requested) {
    const effLabel = EFFORT_LEVEL_META[effective].label
    const reqLabel = EFFORT_LEVEL_META[input.requested].label
    return {
      supported,
      effective,
      fallbackFrom: input.requested,
      fallbackNote: `Using ${effLabel} (closest to ${reqLabel} for this model).`,
    }
  }
  return { supported, effective, fallbackFrom: null, fallbackNote: null }
}
