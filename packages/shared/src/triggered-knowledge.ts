/**
 * Deterministic triggered project knowledge engine (Slice 37).
 *
 * Pure and shared so both server and web UI apply the exact same rules:
 * - Fully deterministic matching (NO probability, NO timed/sticky effects).
 * - Constant entries always fire at depth 0.
 * - Non-constant entries fire on primary keyword match combined with optional
 *   secondary `AND` (all secondary keys must match) or `NOT` (no secondary key
 *   may match) logic.
 * - Bounded recursive scanning (`maxDepth`, default 2): content from newly
 *   fired entries can trigger additional entries, respecting scope isolation:
 *     - `org` entries can only recursively trigger `org` entries (never
 *       private `project` or `chat` entries).
 *     - `project` entries can recursively trigger `project` or `org` entries
 *       (never `chat` entries).
 *     - `chat` entries can recursively trigger `chat`, `project`, or `org`
 *       entries.
 * - Fired entries are deterministically ordered by `order` ascending (tie-break
 *   by `id`).
 * - Token budgets (per-entry `entry.budgetTokens` and optional overall
 *   `totalBudgetTokens`) are strictly enforced using `estimateTokens`
 *   (`Math.ceil(chars / 4)`), and every fired or dropped entry is honestly
 *   reported in `droppedByBudget` and `trace`.
 */
import { estimateTokens } from './context-blocks.js'

export type KnowledgeScope = 'chat' | 'project' | 'org'

export type KnowledgeSecondaryMode = 'AND' | 'NOT'

export interface KnowledgeEntry {
  id: string
  title: string
  content: string
  scope: KnowledgeScope
  constant: boolean
  keys: string[]
  secondaryKeys?: string[]
  secondaryMode?: KnowledgeSecondaryMode
  order: number
  budgetTokens: number
}

export interface TriggeredKnowledgeOptions {
  /** Maximum recursive scan depth after depth 0 (default 2; 0 disables recursion). */
  maxDepth?: number
  /** Case-sensitive keyword matching (default false). */
  caseSensitive?: boolean
  /** Optional overall token budget across all included entries. */
  totalBudgetTokens?: number | null
  /** Optional alias for `totalBudgetTokens`. */
  budgetTokens?: number | null
  /** Optional allowlist of scopes eligible to be evaluated (default: all scopes). */
  allowedScopes?: readonly KnowledgeScope[]
}

export type KnowledgeTriggerReason = 'constant' | 'key' | 'recursive'

export type KnowledgeDropReason = 'entry_budget' | 'total_budget'

export interface DroppedKnowledgeEntry {
  id: string
  title: string
  scope: KnowledgeScope
  order: number
  depth: number
  reason: KnowledgeDropReason
  estimatedTokens: number
  budgetTokens: number
  matchedKeys: string[]
  triggeredBy?: string
}

export interface KnowledgeTraceEntry {
  id: string
  title: string
  scope: KnowledgeScope
  order: number
  depth: number
  status: 'included' | 'dropped_by_budget'
  reason: KnowledgeTriggerReason
  matchedKeys: string[]
  matchedSecondaryKeys: string[]
  estimatedTokens: number
  budgetTokens: number
  triggeredBy?: string
  dropReason?: KnowledgeDropReason
}

export interface TriggeredKnowledgeResult {
  included: KnowledgeEntry[]
  droppedByBudget: DroppedKnowledgeEntry[]
  trace: KnowledgeTraceEntry[]
  usedEstimatedTokens: number
  totalBudgetTokens: number | null
}

const DEFAULT_MAX_DEPTH = 2

/**
 * Scope isolation lattice for recursive scanning.
 * A broader scope MUST NEVER recursively trigger a narrower private scope:
 * - `org` entries can only trigger `org` entries.
 * - `project` entries can trigger `project` or `org` entries.
 * - `chat` entries can trigger `chat`, `project`, or `org` entries.
 */
const SCOPE_RANK: Record<KnowledgeScope, number> = {
  chat: 0,
  project: 1,
  org: 2,
}

function canSourceTriggerTarget(sourceScope: KnowledgeScope, targetScope: KnowledgeScope): boolean {
  return SCOPE_RANK[targetScope] >= SCOPE_RANK[sourceScope]
}

function normalizeText(value: string, caseSensitive: boolean): string {
  return caseSensitive ? value : value.toLowerCase()
}

function normalizeKeys(keys: readonly string[] | undefined, caseSensitive: boolean): Array<{ raw: string; norm: string }> {
  if (!keys || keys.length === 0) return []
  const out: Array<{ raw: string; norm: string }> = []
  const seen = new Set<string>()
  for (const key of keys) {
    const trimmed = key.trim()
    if (!trimmed) continue
    const norm = normalizeText(trimmed, caseSensitive)
    if (seen.has(norm)) continue
    seen.add(norm)
    out.push({ raw: trimmed, norm })
  }
  return out
}

interface MatchOutcome {
  matched: boolean
  matchedKeys: string[]
  matchedSecondaryKeys: string[]
}

function matchEntryAgainstText(
  entry: KnowledgeEntry,
  normalizedText: string,
  caseSensitive: boolean,
): MatchOutcome {
  const primary = normalizeKeys(entry.keys, caseSensitive)
  if (primary.length === 0) {
    return { matched: false, matchedKeys: [], matchedSecondaryKeys: [] }
  }

  const matchedKeys: string[] = []
  for (const key of primary) {
    if (normalizedText.includes(key.norm)) {
      matchedKeys.push(key.raw)
    }
  }
  if (matchedKeys.length === 0) {
    return { matched: false, matchedKeys: [], matchedSecondaryKeys: [] }
  }

  const secondary = normalizeKeys(entry.secondaryKeys, caseSensitive)
  if (secondary.length === 0) {
    return { matched: true, matchedKeys, matchedSecondaryKeys: [] }
  }

  const mode: KnowledgeSecondaryMode = entry.secondaryMode === 'NOT' ? 'NOT' : 'AND'
  const matchedSecondaryKeys: string[] = []
  for (const key of secondary) {
    if (normalizedText.includes(key.norm)) {
      matchedSecondaryKeys.push(key.raw)
    }
  }

  if (mode === 'NOT') {
    if (matchedSecondaryKeys.length > 0) {
      return { matched: false, matchedKeys, matchedSecondaryKeys }
    }
    return { matched: true, matchedKeys, matchedSecondaryKeys: [] }
  }

  // AND mode: every secondary key must match.
  if (matchedSecondaryKeys.length !== secondary.length) {
    return { matched: false, matchedKeys, matchedSecondaryKeys }
  }
  return { matched: true, matchedKeys, matchedSecondaryKeys }
}

function resolveMaxDepth(raw: number | undefined): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_MAX_DEPTH
  return Math.max(0, Math.floor(raw))
}

function resolveTotalBudget(options: TriggeredKnowledgeOptions): number | null {
  const raw = options.totalBudgetTokens ?? options.budgetTokens
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return null
  return Math.floor(raw)
}

interface FiredRecord {
  entry: KnowledgeEntry
  depth: number
  reason: KnowledgeTriggerReason
  matchedKeys: string[]
  matchedSecondaryKeys: string[]
  triggeredBy?: string
}

/**
 * Evaluate triggered knowledge entries against input text deterministically.
 */
export function evaluateTriggeredKnowledge(
  entries: readonly KnowledgeEntry[],
  text: string,
  options: TriggeredKnowledgeOptions = {},
): TriggeredKnowledgeResult {
  const caseSensitive = Boolean(options.caseSensitive)
  const maxDepth = resolveMaxDepth(options.maxDepth)
  const totalBudgetTokens = resolveTotalBudget(options)
  const allowedScopes = options.allowedScopes ? new Set<KnowledgeScope>(options.allowedScopes) : null

  const eligible = entries
    .filter((entry) => (allowedScopes ? allowedScopes.has(entry.scope) : true))
    .slice()
    .sort((a, b) => {
      if (a.order !== b.order) return a.order - b.order
      return a.id.localeCompare(b.id)
    })

  const firedById = new Map<string, FiredRecord>()
  const normalizedInput = normalizeText(text, caseSensitive)

  // Depth 0: constant entries always fire; non-constant entries match input text.
  const depthZeroFired: FiredRecord[] = []
  for (const entry of eligible) {
    if (firedById.has(entry.id)) continue
    if (entry.constant) {
      const record: FiredRecord = {
        entry,
        depth: 0,
        reason: 'constant',
        matchedKeys: [],
        matchedSecondaryKeys: [],
      }
      firedById.set(entry.id, record)
      depthZeroFired.push(record)
      continue
    }

    const outcome = matchEntryAgainstText(entry, normalizedInput, caseSensitive)
    if (outcome.matched) {
      const record: FiredRecord = {
        entry,
        depth: 0,
        reason: 'key',
        matchedKeys: outcome.matchedKeys,
        matchedSecondaryKeys: outcome.matchedSecondaryKeys,
      }
      firedById.set(entry.id, record)
      depthZeroFired.push(record)
    }
  }

  // Compute preliminary budget usage for depth-0 entries so recursion stops
  // immediately once the token budget is exhausted and dropped entries never
  // expand into deeper recursive triggers.
  let runningUsedTokens = 0
  const entryBudgetOf = (entry: KnowledgeEntry): number =>
    typeof entry.budgetTokens === 'number' && Number.isFinite(entry.budgetTokens)
      ? Math.max(0, Math.floor(entry.budgetTokens))
      : 0

  const initialFrontier: FiredRecord[] = []
  for (const record of depthZeroFired) {
    const est = estimateTokens(record.entry.content)
    const ownBudget = entryBudgetOf(record.entry)
    if (est > ownBudget) continue
    if (totalBudgetTokens !== null && runningUsedTokens + est > totalBudgetTokens) continue
    runningUsedTokens += est
    initialFrontier.push(record)
  }

  // Bounded recursive scanning (depths 1..maxDepth).
  // Scope isolation is strictly enforced per source -> target pair so a broader
  // scope (e.g. `org`) can NEVER recursively trigger a narrower private scope
  // (e.g. `project` or `chat`).
  // Token budgeting is enforced during recursion so we stop expanding once
  // `totalBudgetTokens` is exhausted.
  let frontier: FiredRecord[] = initialFrontier
  for (let depth = 1; depth <= maxDepth && frontier.length > 0; depth++) {
    if (totalBudgetTokens !== null && runningUsedTokens >= totalBudgetTokens) break
    const nextFrontier: FiredRecord[] = []

    // Pre-normalize source contents once per depth.
    const sources = frontier.map((rec) => ({
      id: rec.entry.id,
      scope: rec.entry.scope,
      normContent: normalizeText(rec.entry.content, caseSensitive),
    }))

    for (const entry of eligible) {
      if (firedById.has(entry.id) || entry.constant) continue

      // Check each permitted source in deterministic order (eligible order of frontier).
      for (const source of sources) {
        if (!canSourceTriggerTarget(source.scope, entry.scope)) continue
        const outcome = matchEntryAgainstText(entry, source.normContent, caseSensitive)
        if (outcome.matched) {
          const record: FiredRecord = {
            entry,
            depth,
            reason: 'recursive',
            matchedKeys: outcome.matchedKeys,
            matchedSecondaryKeys: outcome.matchedSecondaryKeys,
            triggeredBy: source.id,
          }
          firedById.set(entry.id, record)

          const est = estimateTokens(entry.content)
          const ownBudget = entryBudgetOf(entry)
          if (est <= ownBudget && (totalBudgetTokens === null || runningUsedTokens + est <= totalBudgetTokens)) {
            runningUsedTokens += est
            nextFrontier.push(record)
          }
          break
        }
      }
    }

    frontier = nextFrontier
  }

  // Order fired entries deterministically by `order` ascending, tie-break by `id`.
  const firedSorted = Array.from(firedById.values()).sort((a, b) => {
    if (a.entry.order !== b.entry.order) return a.entry.order - b.entry.order
    return a.entry.id.localeCompare(b.entry.id)
  })

  // Budget accounting: honest reporting of every included and dropped entry.
  const included: KnowledgeEntry[] = []
  const droppedByBudget: DroppedKnowledgeEntry[] = []
  const trace: KnowledgeTraceEntry[] = []
  let usedEstimatedTokens = 0

  for (const record of firedSorted) {
    const { entry } = record
    const estimatedTokens = estimateTokens(entry.content)
    const entryBudget =
      typeof entry.budgetTokens === 'number' && Number.isFinite(entry.budgetTokens)
        ? Math.max(0, Math.floor(entry.budgetTokens))
        : 0

    let dropReason: KnowledgeDropReason | undefined
    if (estimatedTokens > entryBudget) {
      dropReason = 'entry_budget'
    } else if (totalBudgetTokens !== null && usedEstimatedTokens + estimatedTokens > totalBudgetTokens) {
      dropReason = 'total_budget'
    }

    if (dropReason) {
      droppedByBudget.push({
        id: entry.id,
        title: entry.title,
        scope: entry.scope,
        order: entry.order,
        depth: record.depth,
        reason: dropReason,
        estimatedTokens,
        budgetTokens: entryBudget,
        matchedKeys: record.matchedKeys,
        ...(record.triggeredBy !== undefined ? { triggeredBy: record.triggeredBy } : {}),
      })
      trace.push({
        id: entry.id,
        title: entry.title,
        scope: entry.scope,
        order: entry.order,
        depth: record.depth,
        status: 'dropped_by_budget',
        reason: record.reason,
        matchedKeys: record.matchedKeys,
        matchedSecondaryKeys: record.matchedSecondaryKeys,
        estimatedTokens,
        budgetTokens: entryBudget,
        ...(record.triggeredBy !== undefined ? { triggeredBy: record.triggeredBy } : {}),
        dropReason,
      })
      continue
    }

    usedEstimatedTokens += estimatedTokens
    included.push(entry)
    trace.push({
      id: entry.id,
      title: entry.title,
      scope: entry.scope,
      order: entry.order,
      depth: record.depth,
      status: 'included',
      reason: record.reason,
      matchedKeys: record.matchedKeys,
      matchedSecondaryKeys: record.matchedSecondaryKeys,
      estimatedTokens,
      budgetTokens: entryBudget,
      ...(record.triggeredBy !== undefined ? { triggeredBy: record.triggeredBy } : {}),
    })
  }

  return {
    included,
    droppedByBudget,
    trace,
    usedEstimatedTokens,
    totalBudgetTokens,
  }
}
