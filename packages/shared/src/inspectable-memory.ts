/**
 * Inspectable rolling memory (Slice 39).
 *
 * Pure and shared so both the hub and UI enforce the exact same invariants:
 * - Rolling summary edits append immutable versions, never mutating history.
 * - Subsequent edits preserve the summary's source message range.
 * - A frozen summary refuses edits unless explicitly unfrozen (`unfreeze: true`).
 * - Retrieval overrides guarantee excluded chunks never reach prompt output,
 *   pinned chunks stay first, and user corrections replace original text.
 * - Optional per-user scope checks fail closed on cross-user or unscoped access.
 */

export interface RollingSummaryVersion {
  readonly version: number
  readonly content: string
  readonly sourceFromMessageId: string
  readonly sourceToMessageId: string
  readonly frozen: boolean
  readonly editedByUser: boolean
  readonly createdAt: string
}

export interface ApplySummaryEditOptions {
  /** Must be true to edit a currently frozen summary. */
  unfreeze?: boolean
  /** Explicitly set the frozen state on the newly appended version. */
  frozen?: boolean
  /** Whether this edit was authored by the user (default: true). */
  editedByUser?: boolean
  /** Optional ISO-8601 timestamp override for deterministic callers/tests. */
  createdAt?: string
  /** Source range start when creating the first version (preserved on later edits). */
  sourceFromMessageId?: string
  /** Source range end when creating the first version (preserved on later edits). */
  sourceToMessageId?: string
  /** Optional owning user id for per-user scope enforcement. */
  ownerUserId?: string
  /** Optional acting user id for per-user scope enforcement. */
  actorUserId?: string
}

export interface MemoryRetrievalChunk {
  id: string
  content: string
  score: number
  source: string
  pinned?: boolean
  excluded?: boolean
  correction?: string | null
  ownerUserId?: string
}

export interface PromptMemoryChunk {
  readonly id: string
  /** Effective text sent to the prompt (`correction` when set, otherwise `content`). */
  readonly text: string
  readonly originalContent: string
  readonly score: number
  readonly source: string
  readonly pinned: boolean
  readonly corrected: boolean
  readonly ownerUserId?: string
}

export interface ApplyRetrievalOverridesOptions {
  /** When set, only chunks whose `ownerUserId` strictly matches may pass. */
  actorUserId?: string
  /** Throw `MemoryScopeError` instead of dropping out-of-scope chunks. */
  strictScope?: boolean
}

export interface RetrievalOverridesResult {
  readonly chunks: readonly PromptMemoryChunk[]
  readonly promptText: string
  readonly excludedIds: readonly string[]
  readonly scopeDroppedIds: readonly string[]
  readonly correctedIds: readonly string[]
}

export class RollingSummaryFrozenError extends Error {
  readonly code = 'SUMMARY_FROZEN'

  constructor(message = 'Rolling summary is frozen; unfreeze it before editing.') {
    super(message)
    this.name = 'RollingSummaryFrozenError'
  }
}

export class MemoryScopeError extends Error {
  readonly code = 'MEMORY_SCOPE_FORBIDDEN'

  constructor(message = 'Actor is not authorized for this user memory scope.') {
    super(message)
    this.name = 'MemoryScopeError'
  }
}

/**
 * Fail-closed per-user scope check. Throws `MemoryScopeError` unless both ids
 * are non-empty strings and match strictly.
 */
export function assertMemoryScope(ownerUserId: string | undefined, actorUserId: string | undefined): void {
  if (
    typeof ownerUserId !== 'string' ||
    ownerUserId.length === 0 ||
    typeof actorUserId !== 'string' ||
    actorUserId.length === 0 ||
    ownerUserId !== actorUserId
  ) {
    throw new MemoryScopeError()
  }
}

/**
 * Appends a new immutable `RollingSummaryVersion` without mutating `versions`.
 *
 * - Enforces per-user scope when `ownerUserId` or `actorUserId` is supplied.
 * - Refuses edits when the latest version is `frozen` unless `options.unfreeze === true`.
 * - Preserves `sourceFromMessageId` / `sourceToMessageId` from the existing history.
 */
export function applySummaryEdit(
  versions: readonly RollingSummaryVersion[],
  newContent: string,
  options: ApplySummaryEditOptions = {},
): readonly RollingSummaryVersion[] {
  if (options.ownerUserId !== undefined || options.actorUserId !== undefined) {
    assertMemoryScope(options.ownerUserId, options.actorUserId)
  }

  const latest = versions.length > 0 ? versions[versions.length - 1] : undefined
  if (latest?.frozen && options.unfreeze !== true) {
    throw new RollingSummaryFrozenError()
  }

  const sourceFromMessageId = latest ? latest.sourceFromMessageId : (options.sourceFromMessageId ?? '')
  const sourceToMessageId = latest ? latest.sourceToMessageId : (options.sourceToMessageId ?? '')
  const nextVersion: RollingSummaryVersion = Object.freeze({
    version: latest ? latest.version + 1 : 1,
    content: newContent,
    sourceFromMessageId,
    sourceToMessageId,
    frozen: options.frozen ?? false,
    editedByUser: options.editedByUser ?? true,
    createdAt: options.createdAt ?? new Date().toISOString(),
  })

  const copiedHistory = versions.map((v) => Object.freeze({ ...v }))
  return Object.freeze([...copiedHistory, nextVersion])
}

/**
 * Applies per-user scope filtering and pin/exclude/correction overrides to
 * retrieved memory chunks before prompt assembly.
 *
 * Guarantees:
 * - Excluded chunks never appear in `chunks` or `promptText`.
 * - Out-of-scope (cross-user or unscoped) chunks never pass when `actorUserId` is set.
 * - Pinned chunks always sort ahead of unpinned chunks (then by score desc, id asc).
 * - When `correction` is a non-empty string, it replaces `content` in prompt output.
 */
export function applyRetrievalOverrides(
  chunks: readonly MemoryRetrievalChunk[],
  options: ApplyRetrievalOverridesOptions = {},
): RetrievalOverridesResult {
  const excludedIds: string[] = []
  const scopeDroppedIds: string[] = []
  const correctedIds: string[] = []
  const accepted: PromptMemoryChunk[] = []
  const enforceScope = options.actorUserId !== undefined

  for (const chunk of chunks) {
    if (enforceScope) {
      if (typeof chunk.ownerUserId !== 'string' || chunk.ownerUserId.length === 0 || chunk.ownerUserId !== options.actorUserId) {
        if (options.strictScope) {
          throw new MemoryScopeError(`Chunk "${chunk.id}" is outside the actor's memory scope.`)
        }
        scopeDroppedIds.push(chunk.id)
        continue
      }
    }

    if (chunk.excluded === true) {
      excludedIds.push(chunk.id)
      continue
    }

    const hasCorrection = typeof chunk.correction === 'string' && chunk.correction.trim().length > 0
    if (hasCorrection) {
      correctedIds.push(chunk.id)
    }

    const entry: PromptMemoryChunk = {
      id: chunk.id,
      text: hasCorrection ? (chunk.correction as string) : chunk.content,
      originalContent: chunk.content,
      score: chunk.score,
      source: chunk.source,
      pinned: chunk.pinned === true,
      corrected: hasCorrection,
      ...(chunk.ownerUserId !== undefined ? { ownerUserId: chunk.ownerUserId } : {}),
    }
    accepted.push(Object.freeze(entry))
  }

  accepted.sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (b.score !== a.score) return b.score - a.score
    return a.id.localeCompare(b.id)
  })

  const promptText = accepted
    .map((chunk) => {
      const tags: string[] = []
      if (chunk.pinned) tags.push('pinned')
      if (chunk.corrected) tags.push('corrected')
      const suffix = tags.length > 0 ? ` (${tags.join(', ')})` : ''
      return `[${chunk.source}${suffix}]\n${chunk.text}`
    })
    .join('\n\n')

  return Object.freeze({
    chunks: Object.freeze(accepted),
    promptText,
    excludedIds: Object.freeze(excludedIds),
    scopeDroppedIds: Object.freeze(scopeDroppedIds),
    correctedIds: Object.freeze(correctedIds),
  })
}
