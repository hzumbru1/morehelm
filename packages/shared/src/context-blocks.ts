/**
 * Named context blocks, prompt assembly, snapshot diffing, and steering note
 * helpers (Slices 35 & 36).
 *
 * Pure and shared so both the server (real prompt assembly + hub persistence)
 * and the web app (inspector UI) speak the exact same block shape.
 *
 * Token counts here are explicitly labelled `'estimate'` (chars / 4 rounded
 * up) — never presented as exact tokenizer counts.
 */

export type ContextBlockKind =
  | 'instructions'
  | 'skills'
  | 'knowledge'
  | 'sources'
  | 'memory'
  | 'history'
  | 'tools'
  | 'guidance'
  | 'message'
  | 'steering'

export type ContextBlockPlacement = 'system' | 'preamble' | 'body' | 'end'

export type ContextBlockStatus = 'included' | 'truncated' | 'dropped'

export type ContextTokenSource = 'estimate' | 'reported'

export interface ContextBlockInput {
  id: string
  label: string
  kind: ContextBlockKind
  placement: ContextBlockPlacement
  order: number
  /** The exact text that will enter the prompt when included. */
  content: string
  /** If true, never dropped by the overall prompt budget. */
  required?: boolean
  /** Optional per-block token budget (e.g. steering note cap). */
  budgetTokens?: number | null
  /** Optional metadata note (e.g. attachment count, MCP server names — NO secrets). */
  meta?: string
}

export interface ContextBlockEntry {
  id: string
  label: string
  kind: ContextBlockKind
  placement: ContextBlockPlacement
  order: number
  status: ContextBlockStatus
  reason?: string
  chars: number
  estimatedTokens: number
  originalEstimatedTokens: number
  tokenSource: ContextTokenSource
  budgetTokens?: number
  meta?: string
}

export interface ContextSnapshot {
  id: string
  conversationId: string
  runId: string | null
  model: string | null
  promptBudgetTokens: number | null
  totalEstimatedTokens: number
  blocks: ContextBlockEntry[]
  dropped: ContextBlockEntry[]
  createdAt: string
}

export interface ContextBlockDiffItem {
  id: string
  label: string
  change: 'added' | 'removed' | 'changed'
  previousStatus?: ContextBlockStatus
  currentStatus?: ContextBlockStatus
  previousTokens: number
  currentTokens: number
  deltaTokens: number
}

export interface ContextSnapshotDiff {
  previousSnapshotId: string
  currentSnapshotId: string
  totalDeltaTokens: number
  items: ContextBlockDiffItem[]
}

export interface AssemblePromptOptions {
  /** Optional overall estimated-token budget for the assembled prompt. */
  promptBudgetTokens?: number | null
}

export interface AssembledPromptResult {
  /** The exact text sent to the agent harness. */
  promptText: string
  /** Every block considered (included, truncated, and dropped) in canonical order. */
  blocks: ContextBlockEntry[]
  /** Subset of blocks that were dropped or truncated. */
  dropped: ContextBlockEntry[]
  /** Sum of estimatedTokens across included/truncated blocks. */
  totalEstimatedTokens: number
  promptBudgetTokens: number | null
}

export const STEERING_NOTE_MAX_CHARS = 2_000
export const STEERING_NOTE_DEFAULT_BUDGET_TOKENS = 500
export const STEERING_NOTE_MIN_BUDGET_TOKENS = 50
export const STEERING_NOTE_MAX_BUDGET_TOKENS = 2_000

const PLACEMENT_ORDER: Record<ContextBlockPlacement, number> = {
  system: 0,
  preamble: 1,
  body: 2,
  end: 3,
}

/** Honest heuristic token estimator (~4 chars per token). */
export function estimateTokens(text: string): number {
  if (!text) return 0
  return Math.ceil(text.length / 4)
}

function truncateToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0) return ''
  const maxChars = maxTokens * 4
  if (text.length <= maxChars) return text
  return text.slice(0, Math.max(0, maxChars))
}

/**
 * Single source of truth for assembling a prompt and recording what went in,
 * what was truncated, and what was dropped (zero drift between prompt & inspector).
 */
export function assemblePromptContext(
  rawInputs: readonly ContextBlockInput[],
  options: AssemblePromptOptions = {},
): AssembledPromptResult {
  const promptBudget =
    typeof options.promptBudgetTokens === 'number' &&
    Number.isFinite(options.promptBudgetTokens) &&
    options.promptBudgetTokens > 0
      ? Math.floor(options.promptBudgetTokens)
      : null

  const sorted = [...rawInputs]
    .filter((input) => input.content.length > 0 || (input.meta && input.meta.length > 0))
    .sort((a, b) => {
      const pDiff = PLACEMENT_ORDER[a.placement] - PLACEMENT_ORDER[b.placement]
      if (pDiff !== 0) return pDiff
      return a.order - b.order
    })

  let usedTokens = 0
  const blocks: ContextBlockEntry[] = []
  const includedTexts: string[] = []

  // First pass: apply per-block budgets and record required blocks.
  const prepared: {
    input: ContextBlockInput
    text: string
    originalTokens: number
    tokens: number
    truncatedByBlockBudget: boolean
    droppedByBlockBudget: boolean
  }[] = sorted.map((input) => {
    const originalTokens = estimateTokens(input.content)
    if (
      typeof input.budgetTokens === 'number' &&
      Number.isFinite(input.budgetTokens) &&
      input.budgetTokens >= 0 &&
      originalTokens > input.budgetTokens
    ) {
      if (input.budgetTokens === 0) {
        return {
          input,
          text: '',
          originalTokens,
          tokens: 0,
          truncatedByBlockBudget: false,
          droppedByBlockBudget: true,
        }
      }
      const text = truncateToTokens(input.content, Math.floor(input.budgetTokens))
      return {
        input,
        text,
        originalTokens,
        tokens: estimateTokens(text),
        truncatedByBlockBudget: true,
        droppedByBlockBudget: false,
      }
    }
    return {
      input,
      text: input.content,
      originalTokens,
      tokens: originalTokens,
      truncatedByBlockBudget: false,
      droppedByBlockBudget: false,
    }
  })

  // Reserve required blocks first so optional blocks cannot crowd them out.
  let requiredTokens = 0
  for (const item of prepared) {
    if (item.input.required && item.text.length > 0) {
      requiredTokens += item.tokens
    }
  }
  const optionalBudgetRemainingInit =
    promptBudget === null ? Number.POSITIVE_INFINITY : Math.max(0, promptBudget - requiredTokens)
  let optionalBudgetRemaining = optionalBudgetRemainingInit

  for (const item of prepared) {
    const { input } = item
    const isMetaOnly = input.content.length === 0 && Boolean(input.meta)
    if (isMetaOnly) {
      blocks.push({
        id: input.id,
        label: input.label,
        kind: input.kind,
        placement: input.placement,
        order: input.order,
        status: 'included',
        chars: 0,
        estimatedTokens: 0,
        originalEstimatedTokens: 0,
        tokenSource: 'estimate',
        ...(input.meta ? { meta: input.meta } : {}),
      })
      continue
    }

    if (item.droppedByBlockBudget) {
      blocks.push({
        id: input.id,
        label: input.label,
        kind: input.kind,
        placement: input.placement,
        order: input.order,
        status: 'dropped',
        reason: `exceeded block budget (${input.budgetTokens ?? 0} est. tokens)`,
        chars: 0,
        estimatedTokens: 0,
        originalEstimatedTokens: item.originalTokens,
        tokenSource: 'estimate',
        ...(typeof input.budgetTokens === 'number' ? { budgetTokens: input.budgetTokens } : {}),
        ...(input.meta ? { meta: input.meta } : {}),
      })
      continue
    }

    if (input.required) {
      includedTexts.push(item.text)
      usedTokens += item.tokens
      blocks.push({
        id: input.id,
        label: input.label,
        kind: input.kind,
        placement: input.placement,
        order: input.order,
        status: item.truncatedByBlockBudget ? 'truncated' : 'included',
        ...(item.truncatedByBlockBudget
          ? { reason: `trimmed to block budget (${input.budgetTokens} est. tokens)` }
          : {}),
        chars: item.text.length,
        estimatedTokens: item.tokens,
        originalEstimatedTokens: item.originalTokens,
        tokenSource: 'estimate',
        ...(typeof input.budgetTokens === 'number' ? { budgetTokens: input.budgetTokens } : {}),
        ...(input.meta ? { meta: input.meta } : {}),
      })
      continue
    }

    if (item.tokens <= optionalBudgetRemaining) {
      includedTexts.push(item.text)
      usedTokens += item.tokens
      optionalBudgetRemaining -= item.tokens
      blocks.push({
        id: input.id,
        label: input.label,
        kind: input.kind,
        placement: input.placement,
        order: input.order,
        status: item.truncatedByBlockBudget ? 'truncated' : 'included',
        ...(item.truncatedByBlockBudget
          ? { reason: `trimmed to block budget (${input.budgetTokens} est. tokens)` }
          : {}),
        chars: item.text.length,
        estimatedTokens: item.tokens,
        originalEstimatedTokens: item.originalTokens,
        tokenSource: 'estimate',
        ...(typeof input.budgetTokens === 'number' ? { budgetTokens: input.budgetTokens } : {}),
        ...(input.meta ? { meta: input.meta } : {}),
      })
    } else {
      blocks.push({
        id: input.id,
        label: input.label,
        kind: input.kind,
        placement: input.placement,
        order: input.order,
        status: 'dropped',
        reason: `exceeded prompt budget (${promptBudget} est. tokens)`,
        chars: 0,
        estimatedTokens: 0,
        originalEstimatedTokens: item.originalTokens,
        tokenSource: 'estimate',
        ...(typeof input.budgetTokens === 'number' ? { budgetTokens: input.budgetTokens } : {}),
        ...(input.meta ? { meta: input.meta } : {}),
      })
    }
  }

  const dropped = blocks.filter((b) => b.status === 'dropped' || b.status === 'truncated')
  return {
    promptText: includedTexts.join('\n\n'),
    blocks,
    dropped,
    totalEstimatedTokens: usedTokens,
    promptBudgetTokens: promptBudget,
  }
}

/** One line of "what uses the context": an estimate, except where noted. */
export interface ContextBreakdownItem {
  label: string
  tokens: number
}

const BREAKDOWN_GROUPS: readonly { label: string; kinds: readonly ContextBlockKind[] }[] = [
  { label: 'Instructions', kinds: ['instructions', 'guidance', 'steering'] },
  { label: 'Memory', kinds: ['memory'] },
  { label: 'Skills', kinds: ['skills'] },
  { label: 'Project files', kinds: ['knowledge', 'sources'] },
  { label: 'Conversation', kinds: ['message', 'history'] },
  { label: 'Tools', kinds: ['tools'] },
]

/**
 * Group the blocks of the last prompt by what they are for. `rest` is what
 * the agent reported beyond them (its own instructions, tool definitions,
 * earlier messages, files it opened); null when there is no such report, or
 * when the estimates already add up to more than it.
 */
export function contextBreakdown(
  blocks: readonly ContextBlockEntry[],
  used: number | null,
): { items: ContextBreakdownItem[]; rest: number | null } {
  const items = BREAKDOWN_GROUPS.map(({ label, kinds }) => ({
    label,
    tokens: blocks
      .filter((block) =>
        // Earlier turns of a branched chat travel as a source block.
        block.id === 'branch-history' ? label === 'Conversation' : kinds.includes(block.kind),
      )
      .reduce((sum, block) => sum + block.estimatedTokens, 0),
  })).filter((item) => item.tokens > 0)
  const known = items.reduce((sum, item) => sum + item.tokens, 0)
  return { items, rest: used !== null && used > known ? used - known : null }
}

/** Diff two context snapshots block by block. */
export function diffContextSnapshots(
  previous: ContextSnapshot,
  current: ContextSnapshot,
): ContextSnapshotDiff {
  const prevMap = new Map(previous.blocks.map((b) => [b.id, b]))
  const currMap = new Map(current.blocks.map((b) => [b.id, b]))
  const ids = new Set<string>([...prevMap.keys(), ...currMap.keys()])
  const items: ContextBlockDiffItem[] = []

  for (const id of ids) {
    const prev = prevMap.get(id)
    const curr = currMap.get(id)
    if (!prev && curr) {
      items.push({
        id,
        label: curr.label,
        change: 'added',
        currentStatus: curr.status,
        previousTokens: 0,
        currentTokens: curr.estimatedTokens,
        deltaTokens: curr.estimatedTokens,
      })
    } else if (prev && !curr) {
      items.push({
        id,
        label: prev.label,
        change: 'removed',
        previousStatus: prev.status,
        previousTokens: prev.estimatedTokens,
        currentTokens: 0,
        deltaTokens: -prev.estimatedTokens,
      })
    } else if (prev && curr) {
      if (prev.status !== curr.status || prev.estimatedTokens !== curr.estimatedTokens) {
        items.push({
          id,
          label: curr.label,
          change: 'changed',
          previousStatus: prev.status,
          currentStatus: curr.status,
          previousTokens: prev.estimatedTokens,
          currentTokens: curr.estimatedTokens,
          deltaTokens: curr.estimatedTokens - prev.estimatedTokens,
        })
      }
    }
  }

  return {
    previousSnapshotId: previous.id,
    currentSnapshotId: current.id,
    totalDeltaTokens: current.totalEstimatedTokens - previous.totalEstimatedTokens,
    items,
  }
}
