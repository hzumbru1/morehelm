/**
 * Per-chat tool search and context budgeting (Slice 31).
 *
 * Pure and shared so both the hub and UI use the exact same rules:
 * - Disabled tools and write-gated tools (when `readOnly` / Plan mode) NEVER
 *   appear in search results.
 * - A single tool exceeding half of `servedWindowTokens` is refused by name
 *   in `oversized`.
 * - Previously used tools stay pinned so prompt caching holds.
 * - Token counts are honest heuristic estimates (`chars / 4`).
 */
import { estimateTokens } from './context-blocks.js'

export interface SearchableTool {
  name: string
  source: string
  access: 'read' | 'write'
  description?: string
  enabled?: boolean
  /** Optional raw schema size override in chars (defaults to name + description). */
  schemaChars?: number
}

export interface BudgetedToolMatch extends SearchableTool {
  score: number
  pinned: boolean
  estimatedTokens: number
}

export interface ToolSearchOptions {
  /** Enforces read-only mode (e.g. Plan mode): write tools never leak in. */
  readOnly?: boolean
  /** Real served context window (only `served`, never training/ceiling). */
  servedWindowTokens?: number | null
  /** Override max est. tokens allocated to tool definitions. */
  budgetTokens?: number | null
  /** Tools used in earlier turns of this conversation (kept loaded for caching). */
  previouslyUsedNames?: readonly string[]
  /** Max matched tools to return (default 16). */
  limit?: number
}

export interface ToolSearchResult {
  query: string
  searchActive: boolean
  readOnly: boolean
  totalAvailable: number
  budgetTokens: number
  usedEstimatedTokens: number
  matched: BudgetedToolMatch[]
  droppedByBudget: string[]
  oversized: string[]
}

const DEFAULT_FALLBACK_BUDGET_TOKENS = 2_000
const DEFAULT_WINDOW_SHARE = 0.15

function toolEstimatedTokens(tool: SearchableTool): number {
  const chars =
    typeof tool.schemaChars === 'number' && Number.isFinite(tool.schemaChars) && tool.schemaChars > 0
      ? tool.schemaChars
      : tool.name.length + (tool.description?.length ?? 0) + tool.source.length + 32
  return Math.max(1, estimateTokens('x'.repeat(chars)))
}

export function searchAndBudgetTools(
  rawTools: readonly SearchableTool[],
  query: string,
  options: ToolSearchOptions = {},
): ToolSearchResult {
  const readOnly = Boolean(options.readOnly)
  const limit =
    typeof options.limit === 'number' && Number.isInteger(options.limit) && options.limit > 0
      ? Math.min(options.limit, 100)
      : 16
  const servedWindow =
    typeof options.servedWindowTokens === 'number' &&
    Number.isFinite(options.servedWindowTokens) &&
    options.servedWindowTokens > 0
      ? Math.floor(options.servedWindowTokens)
      : null
  const budgetTokens =
    typeof options.budgetTokens === 'number' &&
    Number.isFinite(options.budgetTokens) &&
    options.budgetTokens > 0
      ? Math.floor(options.budgetTokens)
      : servedWindow !== null
        ? Math.max(200, Math.floor(servedWindow * DEFAULT_WINDOW_SHARE))
        : DEFAULT_FALLBACK_BUDGET_TOKENS
  const maxSingleToolTokens = servedWindow !== null ? Math.floor(servedWindow / 2) : null
  const pinnedSet = new Set((options.previouslyUsedNames ?? []).map((n) => n.trim().toLowerCase()))

  // Step 1: Hard filter disabled tools and write tools when readOnly is set.
  const eligible = rawTools.filter((tool) => {
    if (tool.enabled === false) return false
    if (readOnly && tool.access !== 'read') return false
    return true
  })

  // Step 2: Refuse oversized single tools by name.
  const oversized: string[] = []
  const sized: Array<{ tool: SearchableTool; tokens: number }> = []
  let totalFullTokens = 0
  for (const tool of eligible) {
    const tokens = toolEstimatedTokens(tool)
    if (maxSingleToolTokens !== null && tokens > maxSingleToolTokens) {
      oversized.push(tool.name)
      continue
    }
    totalFullTokens += tokens
    sized.push({ tool, tokens })
  }

  const searchActive = totalFullTokens > budgetTokens
  const normalizedQuery = query.trim().toLowerCase()
  const terms = normalizedQuery.split(/\s+/).filter(Boolean)

  // Step 3: Score & rank.
  const ranked: BudgetedToolMatch[] = []
  for (const { tool, tokens } of sized) {
    const nameLower = tool.name.toLowerCase()
    const descLower = (tool.description ?? '').toLowerCase()
    const srcLower = tool.source.toLowerCase()
    const pinned = pinnedSet.has(nameLower)

    let score = pinned ? 100 : 0
    if (terms.length > 0) {
      let matchedAny = false
      for (const term of terms) {
        if (nameLower === term) {
          score += 40
          matchedAny = true
        } else if (nameLower.includes(term)) {
          score += 20
          matchedAny = true
        } else if (descLower.includes(term)) {
          score += 10
          matchedAny = true
        } else if (srcLower.includes(term)) {
          score += 5
          matchedAny = true
        }
      }
      if (!matchedAny && !pinned) continue
    }
    ranked.push({
      ...tool,
      score,
      pinned,
      estimatedTokens: tokens,
    })
  }

  ranked.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (b.score !== a.score) return b.score - a.score
    return a.name.localeCompare(b.name)
  })

  // Step 4: Pack within budget.
  const matched: BudgetedToolMatch[] = []
  const droppedByBudget: string[] = []
  let usedEstimatedTokens = 0

  for (const candidate of ranked) {
    if (matched.length >= limit) {
      droppedByBudget.push(candidate.name)
      continue
    }
    if (usedEstimatedTokens + candidate.estimatedTokens > budgetTokens) {
      droppedByBudget.push(candidate.name)
      continue
    }
    usedEstimatedTokens += candidate.estimatedTokens
    matched.push(candidate)
  }

  return {
    query: query.trim(),
    searchActive,
    readOnly,
    totalAvailable: eligible.length,
    budgetTokens,
    usedEstimatedTokens,
    matched,
    droppedByBudget,
    oversized,
  }
}
