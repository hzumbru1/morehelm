/**
 * Inspectable rolling memory tests (Slice 39).
 */
import { describe, expect, it } from 'vitest'
import {
  MemoryScopeError,
  RollingSummaryFrozenError,
  applyRetrievalOverrides,
  applySummaryEdit,
  assertMemoryScope,
  type MemoryRetrievalChunk,
  type RollingSummaryVersion,
} from '@overseeker/shared'

describe('applySummaryEdit (Slice 39)', () => {
  it('appends immutable versions without mutating prior history', () => {
    const initial: RollingSummaryVersion[] = [
      {
        version: 1,
        content: 'Initial summary covering auth setup.',
        sourceFromMessageId: 'msg-1',
        sourceToMessageId: 'msg-12',
        frozen: false,
        editedByUser: false,
        createdAt: '2026-12-01T10:00:00.000Z',
      },
    ]

    const updated = applySummaryEdit(initial, 'Edited summary with OIDC details.', {
      createdAt: '2026-12-01T10:05:00.000Z',
    })

    // Original array and version remain untouched.
    expect(initial).toHaveLength(1)
    expect(initial[0]?.content).toBe('Initial summary covering auth setup.')
    expect(initial[0]?.version).toBe(1)

    // New history preserves v1 and appends v2.
    expect(updated).toHaveLength(2)
    expect(updated[0]).toEqual(initial[0])
    expect(updated[1]).toEqual({
      version: 2,
      content: 'Edited summary with OIDC details.',
      sourceFromMessageId: 'msg-1',
      sourceToMessageId: 'msg-12',
      frozen: false,
      editedByUser: true,
      createdAt: '2026-12-01T10:05:00.000Z',
    })

    // Returned array and version entries are frozen against accidental mutation.
    expect(Object.isFrozen(updated)).toBe(true)
    expect(Object.isFrozen(updated[0])).toBe(true)
    expect(Object.isFrozen(updated[1])).toBe(true)
  })

  it('preserves sourceFromMessageId and sourceToMessageId across edits', () => {
    const v1 = applySummaryEdit([], 'Summary v1', {
      sourceFromMessageId: 'msg-100',
      sourceToMessageId: 'msg-140',
      editedByUser: false,
      createdAt: '2026-12-01T11:00:00.000Z',
    })

    const v2 = applySummaryEdit(v1, 'Summary v2', {
      sourceFromMessageId: 'msg-999',
      sourceToMessageId: 'msg-1000',
      createdAt: '2026-12-01T11:01:00.000Z',
    })

    expect(v2[1]?.sourceFromMessageId).toBe('msg-100')
    expect(v2[1]?.sourceToMessageId).toBe('msg-140')
    expect(v2[1]?.version).toBe(2)
  })

  it('refuses edits when frozen unless explicitly unfrozen', () => {
    const frozenHistory: RollingSummaryVersion[] = [
      {
        version: 1,
        content: 'Frozen baseline',
        sourceFromMessageId: 'msg-1',
        sourceToMessageId: 'msg-5',
        frozen: true,
        editedByUser: true,
        createdAt: '2026-12-01T12:00:00.000Z',
      },
    ]

    expect(() => applySummaryEdit(frozenHistory, 'Should fail')).toThrow(RollingSummaryFrozenError)
    expect(frozenHistory).toHaveLength(1)

    const unfrozen = applySummaryEdit(frozenHistory, 'Explicitly unfrozen edit', {
      unfreeze: true,
      createdAt: '2026-12-01T12:05:00.000Z',
    })
    expect(unfrozen).toHaveLength(2)
    expect(unfrozen[0]?.frozen).toBe(true)
    expect(unfrozen[1]?.frozen).toBe(false)
    expect(unfrozen[1]?.content).toBe('Explicitly unfrozen edit')

    const refrozen = applySummaryEdit(unfrozen, 'Re-frozen edit', {
      frozen: true,
      createdAt: '2026-12-01T12:10:00.000Z',
    })
    expect(refrozen[2]?.frozen).toBe(true)
    expect(() => applySummaryEdit(refrozen, 'Blocked again')).toThrow(RollingSummaryFrozenError)
  })

  it('enforces per-user scope checks on summary edits', () => {
    const history = applySummaryEdit([], 'Alice notes', {
      sourceFromMessageId: 'a-1',
      sourceToMessageId: 'a-2',
      ownerUserId: 'user-alice',
      actorUserId: 'user-alice',
      createdAt: '2026-12-01T13:00:00.000Z',
    })

    expect(() =>
      applySummaryEdit(history, 'Bob hijack', {
        ownerUserId: 'user-alice',
        actorUserId: 'user-bob',
      }),
    ).toThrow(MemoryScopeError)

    expect(() =>
      applySummaryEdit(history, 'Missing actor', {
        ownerUserId: 'user-alice',
      }),
    ).toThrow(MemoryScopeError)

    expect(() => assertMemoryScope('user-alice', 'user-bob')).toThrow(MemoryScopeError)
    expect(() => assertMemoryScope('', 'user-alice')).toThrow(MemoryScopeError)
    expect(() => assertMemoryScope('user-alice', 'user-alice')).not.toThrow()
  })
})

describe('applyRetrievalOverrides (Slice 39)', () => {
  it('excludes excluded chunks, keeps pinned chunks first, and replaces corrected text in prompt output', () => {
    const chunks: MemoryRetrievalChunk[] = [
      {
        id: 'chunk-high-normal',
        source: 'doc:architecture',
        content: 'Default region is us-east-1.',
        score: 0.95,
      },
      {
        id: 'chunk-excluded',
        source: 'chat:old',
        content: 'SECRET_EXCLUDED_FACT_DO_NOT_SEND',
        score: 0.99,
        excluded: true,
      },
      {
        id: 'chunk-pinned-low',
        source: 'note:pinned',
        content: 'Always use parameterized SQL queries.',
        score: 0.2,
        pinned: true,
      },
      {
        id: 'chunk-corrected',
        source: 'doc:deploy',
        content: 'LEGACY_PORT_3000',
        score: 0.8,
        correction: 'Production listens on port 8443 behind TLS.',
      },
      {
        id: 'chunk-blank-correction',
        source: 'doc:misc',
        content: 'Keep original when correction is blank.',
        score: 0.5,
        correction: '   ',
      },
    ]

    const result = applyRetrievalOverrides(chunks)

    // Excluded chunk never reaches chunks or prompt output.
    expect(result.excludedIds).toEqual(['chunk-excluded'])
    expect(result.chunks.some((c) => c.id === 'chunk-excluded')).toBe(false)
    expect(result.promptText).not.toContain('SECRET_EXCLUDED_FACT_DO_NOT_SEND')

    // Pinned chunk stays first despite having the lowest score.
    expect(result.chunks.map((c) => c.id)).toEqual([
      'chunk-pinned-low',
      'chunk-high-normal',
      'chunk-corrected',
      'chunk-blank-correction',
    ])

    // Correction replaces original text in prompt output; original is preserved for inspection.
    expect(result.correctedIds).toEqual(['chunk-corrected'])
    expect(result.promptText).toContain('Production listens on port 8443 behind TLS.')
    expect(result.promptText).not.toContain('LEGACY_PORT_3000')
    const correctedEntry = result.chunks.find((c) => c.id === 'chunk-corrected')
    expect(correctedEntry?.corrected).toBe(true)
    expect(correctedEntry?.originalContent).toBe('LEGACY_PORT_3000')
    expect(correctedEntry?.text).toBe('Production listens on port 8443 behind TLS.')

    // Blank correction does not clobber original text.
    const blankEntry = result.chunks.find((c) => c.id === 'chunk-blank-correction')
    expect(blankEntry?.corrected).toBe(false)
    expect(blankEntry?.text).toBe('Keep original when correction is blank.')
  })

  it('enforces per-user scope isolation by dropping or rejecting cross-user and unscoped chunks', () => {
    const chunks: MemoryRetrievalChunk[] = [
      {
        id: 'alice-1',
        source: 'chat:alice',
        content: 'Alice prefers dark mode.',
        score: 0.7,
        ownerUserId: 'user-alice',
      },
      {
        id: 'bob-1',
        source: 'chat:bob',
        content: 'BOB_PRIVATE_MEMORY',
        score: 0.99,
        ownerUserId: 'user-bob',
      },
      {
        id: 'unscoped-1',
        source: 'chat:unknown',
        content: 'UNSCOPED_MEMORY',
        score: 0.9,
      },
    ]

    const scoped = applyRetrievalOverrides(chunks, { actorUserId: 'user-alice' })
    expect(scoped.chunks.map((c) => c.id)).toEqual(['alice-1'])
    expect(scoped.scopeDroppedIds).toEqual(['bob-1', 'unscoped-1'])
    expect(scoped.promptText).toContain('Alice prefers dark mode.')
    expect(scoped.promptText).not.toContain('BOB_PRIVATE_MEMORY')
    expect(scoped.promptText).not.toContain('UNSCOPED_MEMORY')

    expect(() =>
      applyRetrievalOverrides(chunks, { actorUserId: 'user-alice', strictScope: true }),
    ).toThrow(MemoryScopeError)
  })
})
