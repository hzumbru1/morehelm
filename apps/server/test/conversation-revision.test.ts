/**
 * Conversation revision helper tests (Slice 38).
 */
import { describe, expect, it } from 'vitest'
import {
  buildRevisionTree,
  describeRevisionAction,
  filterVisibleToModel,
  prepareEditRevision,
  type RevisionNodeInput,
} from '@overseeker/shared'

const SAMPLE_NODES: RevisionNodeInput[] = [
  {
    id: 'm1',
    parentId: null,
    role: 'user',
    content: 'Explain quantum computing simply.',
    createdAt: '2026-12-19T10:00:00.000Z',
  },
  {
    id: 'm2a',
    parentId: 'm1',
    role: 'assistant',
    content: 'First answer about qubits.',
    createdAt: '2026-12-19T10:01:00.000Z',
  },
  {
    id: 'm2b',
    parentId: 'm1',
    role: 'assistant',
    content: 'Alternative simpler answer about coins.',
    createdAt: '2026-12-19T10:02:00.000Z',
  },
  {
    id: 'm3',
    parentId: 'm2a',
    role: 'user',
    content: 'Private follow-up note with secret detail.',
    createdAt: '2026-12-19T10:03:00.000Z',
    hiddenFromContext: true,
  },
  {
    id: 'm4',
    parentId: 'm2b',
    role: 'user',
    content: 'Great, give me an analogy.',
    createdAt: '2026-12-19T10:04:00.000Z',
  },
]

describe('buildRevisionTree (Slice 38)', () => {
  it('links parents, tracks alternative reply siblings, assigns branch IDs, and preserves hidden flags', () => {
    const tree = buildRevisionTree(SAMPLE_NODES)

    expect(tree.roots).toEqual(['m1'])
    expect(tree.alternativesByParent['m1']).toEqual(['m2a', 'm2b'])

    const m1 = tree.nodesById['m1']!
    expect(m1.isRoot).toBe(true)
    expect(m1.branchId).toBe('main')
    expect(m1.childIds).toEqual(['m2a', 'm2b'])
    expect(m1.depth).toBe(0)

    const m2a = tree.nodesById['m2a']!
    expect(m2a.branchId).toBe('main')
    expect(m2a.alternativeIndex).toBe(0)
    expect(m2a.alternativeCount).toBe(2)
    expect(m2a.isAlternativeReply).toBe(true)

    const m2b = tree.nodesById['m2b']!
    expect(m2b.branchId).toBe('branch-m2b')
    expect(m2b.alternativeIndex).toBe(1)
    expect(m2b.alternativeCount).toBe(2)
    expect(m2b.isAlternativeReply).toBe(true)

    const m3 = tree.nodesById['m3']!
    expect(m3.hiddenFromContext).toBe(true)
    expect(m3.branchId).toBe('main')
    expect(m3.depth).toBe(2)

    const m4 = tree.nodesById['m4']!
    expect(m4.hiddenFromContext).toBe(false)
    expect(m4.branchId).toBe('branch-m2b')

    expect(tree.branches['main']).toEqual(['m1', 'm2a', 'm3'])
    expect(tree.branches['branch-m2b']).toEqual(['m2b', 'm4'])
    expect(tree.ordered.map((n) => n.id)).toEqual(['m1', 'm2a', 'm3', 'm2b', 'm4'])
  })

  it('treats orphan nodes as roots and honors explicit branch IDs', () => {
    const tree = buildRevisionTree([
      {
        id: 'orphan-1',
        parentId: 'missing-parent',
        role: 'assistant',
        content: 'Recovered branch message',
        createdAt: '2026-12-19T11:00:00.000Z',
        branchId: 'custom-branch',
      },
    ])

    expect(tree.roots).toEqual(['orphan-1'])
    expect(tree.nodesById['orphan-1']?.isRoot).toBe(true)
    expect(tree.nodesById['orphan-1']?.branchId).toBe('custom-branch')
    expect(tree.branches['custom-branch']).toEqual(['orphan-1'])
  })
})

describe('filterVisibleToModel (Slice 38)', () => {
  it('keeps hidden messages visible to the creator with a UI marker while excluding them from model context', () => {
    const result = filterVisibleToModel(SAMPLE_NODES, { viewerIsCreator: true })

    expect(result.canRevise).toBe(true)
    expect(result.excludedFromModelIds).toEqual(['m3'])
    expect(result.modelContext.some((m) => m.id === 'm3')).toBe(false)
    expect(result.modelContext.map((m) => m.id)).toEqual(['m1', 'm2a', 'm2b', 'm4'])

    const creatorHidden = result.visibleInUi.find((m) => m.id === 'm3')
    expect(creatorHidden).toBeDefined()
    expect(creatorHidden?.hiddenFromContext).toBe(true)
    expect(creatorHidden?.uiMarker).toBe('hidden-from-context')
    expect(creatorHidden?.content).toBe('Private follow-up note with secret detail.')
  })

  it('completely strips hidden-message contents and ids from view-only sharee context', () => {
    const result = filterVisibleToModel(SAMPLE_NODES, { viewerIsCreator: false })

    expect(result.canRevise).toBe(false)
    expect(result.excludedFromModelIds).toEqual([])
    expect(result.modelContext.some((m) => m.id === 'm3')).toBe(false)
    expect(result.visibleInUi.some((m) => m.id === 'm3')).toBe(false)
    expect(JSON.stringify(result)).not.toContain('Private follow-up note with secret detail.')
    expect(JSON.stringify(result)).not.toContain('"m3"')
  })
})

describe('prepareEditRevision (Slice 38)', () => {
  const original = SAMPLE_NODES[0]!

  it('creates an explicit fork plan without mutating the original message', () => {
    const snapshot = { ...original }
    const plan = prepareEditRevision(original, 'fork', {
      nextContent: 'Explain quantum computing with a cooking analogy.',
      viewerIsCreator: true,
    })

    expect(plan.mode).toBe('fork')
    expect(plan.sourceMessageId).toBe('m1')
    expect(plan.newParentId).toBeNull()
    expect(plan.preservesOriginalMessage).toBe(true)
    expect(plan.createsBranch).toBe(true)
    expect(plan.requiresNewBranchId).toBe(true)
    expect(plan.keepsOriginalInContext).toBe(false)
    expect(plan.nextContent).toBe('Explain quantum computing with a cooking analogy.')
    expect(original).toEqual(snapshot)
  })

  it('creates an explicit keep plan that preserves history and links to the original message', () => {
    const plan = prepareEditRevision(original, 'keep', {
      nextContent: 'Clarification: keep it under three sentences.',
    })

    expect(plan.mode).toBe('keep')
    expect(plan.sourceMessageId).toBe('m1')
    expect(plan.newParentId).toBe('m1')
    expect(plan.preservesOriginalMessage).toBe(true)
    expect(plan.createsBranch).toBe(false)
    expect(plan.requiresNewBranchId).toBe(false)
    expect(plan.keepsOriginalInContext).toBe(true)
    expect(plan.nextContent).toBe('Clarification: keep it under three sentences.')
  })

  it('refuses edits from a view-only sharee', () => {
    expect(() =>
      prepareEditRevision(original, 'fork', {
        nextContent: 'Unauthorized edit',
        viewerIsCreator: false,
      }),
    ).toThrow(/view-only sharee/i)

    expect(() =>
      prepareEditRevision(original, 'keep', {
        nextContent: 'Unauthorized edit',
        viewerIsCreator: false,
      }),
    ).toThrow(/view-only sharee/i)
  })
})

describe('describeRevisionAction (Slice 38)', () => {
  const target = { id: 'm2a', parentId: 'm1' }

  it('returns distinct descriptors for continue vs regenerate', () => {
    const cont = describeRevisionAction('continue', target)
    const regen = describeRevisionAction('regenerate', target)

    expect(cont.kind).toBe('continue')
    expect(regen.kind).toBe('regenerate')
    expect(cont.parentId).toBe('m2a')
    expect(regen.parentId).toBe('m1')
    expect(cont.appendsToTarget).toBe(true)
    expect(regen.appendsToTarget).toBe(false)
    expect(cont.createsAlternativeSibling).toBe(false)
    expect(regen.createsAlternativeSibling).toBe(true)
    expect(cont.includesTargetInPrompt).toBe(true)
    expect(regen.includesTargetInPrompt).toBe(false)
    expect(cont.preservesTargetMessage).toBe(true)
    expect(regen.preservesTargetMessage).toBe(true)
    expect(cont.label).not.toBe(regen.label)
  })

  it('refuses continue and regenerate actions from a view-only sharee', () => {
    expect(() =>
      describeRevisionAction('continue', target, { viewerIsCreator: false }),
    ).toThrow(/view-only sharee/i)

    expect(() =>
      describeRevisionAction('regenerate', target, { viewerIsCreator: false }),
    ).toThrow(/view-only sharee/i)
  })
})
