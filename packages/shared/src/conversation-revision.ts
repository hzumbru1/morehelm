/**
 * Pure conversation revision helpers (Slice 38).
 *
 * Provides deterministic, side-effect-free primitives for:
 * - Building a revision tree with parent links, alternative replies, branch ids,
 *   and hidden-from-context flags.
 * - Filtering messages for UI display vs. model context, ensuring hidden messages
 *   stay visible to the creator (with a marker), are excluded from model context,
 *   and are completely stripped from view-only sharee views.
 * - Explicitly deciding `fork` vs. `keep` when editing an earlier message
 *   instead of silently rewriting history.
 * - Producing distinct descriptors for `continue` vs. `regenerate` actions.
 */

export type RevisionRole = 'user' | 'assistant' | 'system'

export interface RevisionNodeInput {
  id: string
  parentId: string | null
  role: RevisionRole
  content: string
  createdAt: string
  /** Optional explicit branch identifier; derived deterministically when absent. */
  branchId?: string
  /** When true, excluded from model context and stripped from view-only sharees. */
  hiddenFromContext?: boolean
}

export interface RevisionTreeNode extends RevisionNodeInput {
  branchId: string
  hiddenFromContext: boolean
  depth: number
  /** Ids of direct child replies (including alternative siblings). */
  childIds: string[]
  /** Zero-based position among siblings sharing the same `parentId`. */
  alternativeIndex: number
  /** Total number of siblings sharing the same `parentId`. */
  alternativeCount: number
  /** True when more than one node shares this node's `parentId`. */
  isAlternativeReply: boolean
  /** True when this node has no valid parent in the supplied set. */
  isRoot: boolean
}

export interface RevisionTree {
  roots: string[]
  nodesById: Record<string, RevisionTreeNode>
  /** Ordered list of all nodes (parents before children, chronological siblings). */
  ordered: RevisionTreeNode[]
  /** Node ids grouped by their `branchId` in traversal order. */
  branches: Record<string, string[]>
  /** Map from parent id (or `root`) to sibling ids in chronological order. */
  alternativesByParent: Record<string, string[]>
}

const ROOT_KEY = 'root'

function compareNodes(a: RevisionNodeInput, b: RevisionNodeInput): number {
  const byTime = a.createdAt.localeCompare(b.createdAt)
  if (byTime !== 0) return byTime
  return a.id.localeCompare(b.id)
}

/**
 * Build a revision tree representing parent links, alternative replies,
 * branch ids, and hidden-from-context flags.
 *
 * Orphan nodes (whose `parentId` is not present in `nodes`) are treated as
 * roots so no history is silently dropped.
 */
export function buildRevisionTree(nodes: readonly RevisionNodeInput[]): RevisionTree {
  const inputById = new Map<string, RevisionNodeInput>()
  for (const node of nodes) {
    inputById.set(node.id, node)
  }

  const childrenByParent = new Map<string, RevisionNodeInput[]>()
  const addChild = (key: string, node: RevisionNodeInput): void => {
    const bucket = childrenByParent.get(key)
    if (bucket) bucket.push(node)
    else childrenByParent.set(key, [node])
  }

  for (const node of nodes) {
    const validParent =
      node.parentId !== null &&
      node.parentId !== node.id &&
      inputById.has(node.parentId)
    addChild(validParent ? (node.parentId as string) : ROOT_KEY, node)
  }

  for (const bucket of childrenByParent.values()) {
    bucket.sort(compareNodes)
  }

  const nodesById: Record<string, RevisionTreeNode> = {}
  const ordered: RevisionTreeNode[] = []
  const branches: Record<string, string[]> = {}
  const alternativesByParent: Record<string, string[]> = {}
  const visited = new Set<string>()

  const rootChildren = childrenByParent.get(ROOT_KEY) ?? []
  const roots = rootChildren.map((n) => n.id)
  if (roots.length > 0) {
    alternativesByParent[ROOT_KEY] = [...roots]
  }

  const visit = (
    input: RevisionNodeInput,
    parentBranchId: string | null,
    depth: number,
    alternativeIndex: number,
    alternativeCount: number,
    isRoot: boolean,
  ): void => {
    if (visited.has(input.id)) return
    visited.add(input.id)

    const children = childrenByParent.get(input.id) ?? []
    const childIds = children.map((c) => c.id)
    if (childIds.length > 0) {
      alternativesByParent[input.id] = [...childIds]
    }

    let branchId: string
    if (input.branchId && input.branchId.trim().length > 0) {
      branchId = input.branchId
    } else if (isRoot) {
      branchId = alternativeIndex === 0 ? 'main' : `branch-${input.id}`
    } else if (alternativeIndex === 0 && parentBranchId) {
      branchId = parentBranchId
    } else {
      branchId = `branch-${input.id}`
    }

    const treeNode: RevisionTreeNode = {
      ...input,
      branchId,
      hiddenFromContext: input.hiddenFromContext === true,
      depth,
      childIds,
      alternativeIndex,
      alternativeCount,
      isAlternativeReply: alternativeCount > 1,
      isRoot,
    }

    nodesById[treeNode.id] = treeNode
    ordered.push(treeNode)
    const branchList = branches[branchId]
    if (branchList) branchList.push(treeNode.id)
    else branches[branchId] = [treeNode.id]

    for (let i = 0; i < children.length; i += 1) {
      visit(children[i]!, branchId, depth + 1, i, children.length, false)
    }
  }

  for (let i = 0; i < rootChildren.length; i += 1) {
    visit(rootChildren[i]!, null, 0, i, rootChildren.length, true)
  }

  return {
    roots,
    nodesById,
    ordered,
    branches,
    alternativesByParent,
  }
}

export interface VisibilityOptions {
  /** True only for the conversation creator; false for view-only sharees. */
  viewerIsCreator: boolean
}

export interface UiVisibleMessage extends RevisionNodeInput {
  hiddenFromContext: boolean
  /** Present on hidden messages shown to the creator in the UI. */
  uiMarker?: 'hidden-from-context'
}

export interface ModelVisibilityResult {
  /** Messages sent to the model (always excludes `hiddenFromContext` nodes). */
  modelContext: RevisionNodeInput[]
  /**
   * Messages safe to return to the viewer's UI:
   * - Creator: includes hidden messages annotated with `uiMarker: 'hidden-from-context'`.
   * - View-only sharee: hidden messages are completely stripped (never leaked).
   */
  visibleInUi: UiVisibleMessage[]
  /**
   * Ids of hidden messages omitted from model context (only populated for the
   * creator so sharees do not even learn hidden message ids).
   */
  excludedFromModelIds: string[]
  /** True if the viewer may revise, fork, edit, continue, or regenerate. */
  canRevise: boolean
}

/**
 * Filter conversation nodes for model context and UI visibility.
 *
 * Security invariant: when `viewerIsCreator` is false (view-only sharee),
 * hidden-from-context messages are completely stripped from `modelContext`,
 * `visibleInUi`, and `excludedFromModelIds`.
 */
export function filterVisibleToModel(
  nodes: readonly RevisionNodeInput[],
  options: VisibilityOptions,
): ModelVisibilityResult {
  const { viewerIsCreator } = options
  const modelContext: RevisionNodeInput[] = []
  const visibleInUi: UiVisibleMessage[] = []
  const excludedFromModelIds: string[] = []

  for (const node of nodes) {
    const isHidden = node.hiddenFromContext === true
    if (isHidden) {
      if (viewerIsCreator) {
        visibleInUi.push({
          ...node,
          hiddenFromContext: true,
          uiMarker: 'hidden-from-context',
        })
        excludedFromModelIds.push(node.id)
      }
      // Always excluded from model context, and stripped from sharee UI.
      continue
    }

    modelContext.push({ ...node, hiddenFromContext: false })
    visibleInUi.push({ ...node, hiddenFromContext: false })
  }

  return {
    modelContext,
    visibleInUi,
    excludedFromModelIds,
    canRevise: viewerIsCreator,
  }
}

export type EditRevisionMode = 'fork' | 'keep'

export interface PreparedEditRevision {
  mode: EditRevisionMode
  sourceMessageId: string
  /** Parent for the revised message node. */
  newParentId: string | null
  /** Original message is never silently overwritten or deleted. */
  preservesOriginalMessage: true
  /** Whether a new branch should be created for the edited message. */
  createsBranch: boolean
  /** Whether the original message remains in the new edit's active context path. */
  keepsOriginalInContext: boolean
  /** Whether the original message should be marked hidden from future model context. */
  hidesOriginalFromContext: boolean
  /** Whether the edit triggers a new conversation/branch id rather than continuing inline. */
  requiresNewBranchId: boolean
  /** Exact edited content to attach when creating the revision node. */
  nextContent: string
  /** Human-readable explanation suitable for confirmation UI. */
  summary: string
}

export interface PrepareEditOptions {
  /** Replacement content for the edit; defaults to the original message content. */
  nextContent?: string
  /** Guard: view-only sharees are never permitted to revise. Defaults to true. */
  viewerIsCreator?: boolean
}

/**
 * Explicitly prepare an edit of an existing message as either `fork` or `keep`
 * so history is never silently rewritten.
 */
export function prepareEditRevision(
  message: RevisionNodeInput,
  mode: EditRevisionMode,
  options: PrepareEditOptions = {},
): PreparedEditRevision {
  if (options.viewerIsCreator === false) {
    throw new Error('View-only sharees cannot revise conversation messages.')
  }

  const nextContent = options.nextContent ?? message.content

  if (mode === 'fork') {
    return {
      mode: 'fork',
      sourceMessageId: message.id,
      newParentId: message.parentId,
      preservesOriginalMessage: true,
      createsBranch: true,
      keepsOriginalInContext: false,
      hidesOriginalFromContext: false,
      requiresNewBranchId: true,
      nextContent,
      summary:
        'Fork creates a new sibling branch from the same parent while keeping the original message and its replies intact.',
    }
  }

  if (mode === 'keep') {
    return {
      mode: 'keep',
      sourceMessageId: message.id,
      newParentId: message.id,
      preservesOriginalMessage: true,
      createsBranch: false,
      keepsOriginalInContext: true,
      hidesOriginalFromContext: false,
      requiresNewBranchId: false,
      nextContent,
      summary:
        'Keep preserves the original message in history and appends the edit as a follow-up revision node.',
    }
  }

  const exhaustive: never = mode
  throw new Error(`Unsupported edit revision mode: ${String(exhaustive)}`)
}

export type RevisionActionKind = 'continue' | 'regenerate'

export interface RevisionActionDescriptor {
  kind: RevisionActionKind
  targetMessageId: string
  /** Parent id the new assistant message will attach to. */
  parentId: string | null
  /** True for `continue` (appends onto target output), false for `regenerate`. */
  appendsToTarget: boolean
  /** True for `regenerate` (creates an alternative sibling reply), false for `continue`. */
  createsAlternativeSibling: boolean
  /** True when the original target message remains unchanged in the tree. */
  preservesTargetMessage: true
  /** Whether the target's prior content stays included in the model prompt. */
  includesTargetInPrompt: boolean
  label: string
  description: string
}

export interface DescribeActionOptions {
  /** Guard: view-only sharees are never permitted to trigger revisions. Defaults to true. */
  viewerIsCreator?: boolean
}

/**
 * Return distinct action descriptors for `continue` vs. `regenerate` on a
 * target message.
 */
export function describeRevisionAction(
  kind: RevisionActionKind,
  targetMessage: Pick<RevisionNodeInput, 'id' | 'parentId'>,
  options: DescribeActionOptions = {},
): RevisionActionDescriptor {
  if (options.viewerIsCreator === false) {
    throw new Error('View-only sharees cannot perform revision actions.')
  }

  if (kind === 'continue') {
    return {
      kind: 'continue',
      targetMessageId: targetMessage.id,
      parentId: targetMessage.id,
      appendsToTarget: true,
      createsAlternativeSibling: false,
      preservesTargetMessage: true,
      includesTargetInPrompt: true,
      label: 'Continue',
      description:
        'Extend the existing reply from where it stopped, keeping the target message in model context.',
    }
  }

  if (kind === 'regenerate') {
    return {
      kind: 'regenerate',
      targetMessageId: targetMessage.id,
      parentId: targetMessage.parentId,
      appendsToTarget: false,
      createsAlternativeSibling: true,
      preservesTargetMessage: true,
      includesTargetInPrompt: false,
      label: 'Regenerate',
      description:
        'Create a new alternative reply under the same parent without modifying or feeding back the previous reply.',
    }
  }

  const exhaustive: never = kind
  throw new Error(`Unsupported revision action: ${String(exhaustive)}`)
}
