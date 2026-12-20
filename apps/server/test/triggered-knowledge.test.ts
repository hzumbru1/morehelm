/**
 * Deterministic triggered project knowledge engine tests (Slice 37).
 */
import { describe, expect, it } from 'vitest'
import { evaluateTriggeredKnowledge, type KnowledgeEntry } from '@overseeker/shared'

function makeEntry(overrides: Partial<KnowledgeEntry> & Pick<KnowledgeEntry, 'id'>): KnowledgeEntry {
  return {
    title: overrides.id,
    content: `Content for ${overrides.id}`,
    scope: 'project',
    constant: false,
    keys: [],
    order: 10,
    budgetTokens: 200,
    ...overrides,
  }
}

describe('evaluateTriggeredKnowledge (Slice 37)', () => {
  it('matches primary keys deterministically (case-insensitive by default) and sorts by order then id', () => {
    const entries: KnowledgeEntry[] = [
      makeEntry({ id: 'b-late', keys: ['deploy'], order: 30 }),
      makeEntry({ id: 'a-first', keys: ['  DEPLOY  ', ''], order: 10 }),
      makeEntry({ id: 'a-tie-2', keys: ['release'], order: 20 }),
      makeEntry({ id: 'a-tie-1', keys: ['release'], order: 20 }),
      makeEntry({ id: 'empty-keys', keys: ['   '], order: 1 }),
      makeEntry({ id: 'unrelated', keys: ['billing'], order: 5 }),
    ]

    const result = evaluateTriggeredKnowledge(entries, 'Please deploy this release today.')

    expect(result.included.map((e) => e.id)).toEqual(['a-first', 'a-tie-1', 'a-tie-2', 'b-late'])
    expect(result.droppedByBudget).toEqual([])
    expect(result.trace.map((t) => ({ id: t.id, status: t.status, reason: t.reason, depth: t.depth }))).toEqual([
      { id: 'a-first', status: 'included', reason: 'key', depth: 0 },
      { id: 'a-tie-1', status: 'included', reason: 'key', depth: 0 },
      { id: 'a-tie-2', status: 'included', reason: 'key', depth: 0 },
      { id: 'b-late', status: 'included', reason: 'key', depth: 0 },
    ])

    // Case-sensitive option respects casing.
    const sensitive = evaluateTriggeredKnowledge(entries, 'Please deploy this release today.', {
      caseSensitive: true,
    })
    expect(sensitive.included.map((e) => e.id)).toEqual(['a-tie-1', 'a-tie-2', 'b-late'])
  })

  it('enforces secondary AND logic (all secondary keys required)', () => {
    const entries: KnowledgeEntry[] = [
      makeEntry({
        id: 'prod-eu-deploy',
        keys: ['deploy'],
        secondaryKeys: ['prod', 'eu'],
        secondaryMode: 'AND',
      }),
      makeEntry({
        id: 'default-and',
        keys: ['invoice'],
        secondaryKeys: ['vat', 'eu'],
      }),
    ]

    const partial = evaluateTriggeredKnowledge(entries, 'deploy to prod and issue invoice with vat')
    expect(partial.included).toEqual([])
    expect(partial.trace).toEqual([])

    const full = evaluateTriggeredKnowledge(entries, 'deploy to prod in eu and issue eu vat invoice')
    expect(full.included.map((e) => e.id)).toEqual(['default-and', 'prod-eu-deploy'])
    expect(full.trace.find((t) => t.id === 'prod-eu-deploy')?.matchedSecondaryKeys).toEqual(['prod', 'eu'])
  })

  it('enforces secondary NOT logic (none of secondary keys may match)', () => {
    const entries: KnowledgeEntry[] = [
      makeEntry({
        id: 'deploy-non-staging',
        keys: ['deploy'],
        secondaryKeys: ['staging', 'dry-run'],
        secondaryMode: 'NOT',
      }),
    ]

    const blocked = evaluateTriggeredKnowledge(entries, 'deploy to staging cluster')
    expect(blocked.included).toEqual([])

    const blockedAlt = evaluateTriggeredKnowledge(entries, 'deploy --dry-run')
    expect(blockedAlt.included).toEqual([])

    const allowed = evaluateTriggeredKnowledge(entries, 'deploy to production cluster')
    expect(allowed.included.map((e) => e.id)).toEqual(['deploy-non-staging'])
  })

  it('always fires constant entries at depth 0 regardless of text or keys', () => {
    const entries: KnowledgeEntry[] = [
      makeEntry({ id: 'always-on', constant: true, keys: [], order: 1 }),
      makeEntry({ id: 'always-with-keys', constant: true, keys: ['never-seen'], secondaryKeys: ['nope'], secondaryMode: 'AND', order: 2 }),
      makeEntry({ id: 'conditional', constant: false, keys: ['hello'], order: 3 }),
    ]

    const result = evaluateTriggeredKnowledge(entries, '')
    expect(result.included.map((e) => e.id)).toEqual(['always-on', 'always-with-keys'])
    expect(result.trace.map((t) => ({ id: t.id, reason: t.reason, depth: t.depth }))).toEqual([
      { id: 'always-on', reason: 'constant', depth: 0 },
      { id: 'always-with-keys', reason: 'constant', depth: 0 },
    ])
  })

  it('bounds recursive scanning at maxDepth (default 2) and handles cycles without looping', () => {
    const entries: KnowledgeEntry[] = [
      makeEntry({ id: 'd0', keys: ['start'], content: 'mentions step1', order: 1 }),
      makeEntry({ id: 'd1', keys: ['step1'], content: 'mentions step2 and start', order: 2 }),
      makeEntry({ id: 'd2', keys: ['step2'], content: 'mentions step3', order: 3 }),
      makeEntry({ id: 'd3', keys: ['step3'], content: 'final leaf', order: 4 }),
    ]

    // Default maxDepth is 2: d0 (depth 0) -> d1 (depth 1) -> d2 (depth 2); d3 is NOT fired.
    const defaultRes = evaluateTriggeredKnowledge(entries, 'start here')
    expect(defaultRes.included.map((e) => e.id)).toEqual(['d0', 'd1', 'd2'])
    expect(defaultRes.trace.map((t) => ({ id: t.id, depth: t.depth, reason: t.reason, triggeredBy: t.triggeredBy }))).toEqual([
      { id: 'd0', depth: 0, reason: 'key', triggeredBy: undefined },
      { id: 'd1', depth: 1, reason: 'recursive', triggeredBy: 'd0' },
      { id: 'd2', depth: 2, reason: 'recursive', triggeredBy: 'd1' },
    ])

    // maxDepth: 0 disables recursion completely.
    const noRecursion = evaluateTriggeredKnowledge(entries, 'start here', { maxDepth: 0 })
    expect(noRecursion.included.map((e) => e.id)).toEqual(['d0'])

    // maxDepth: 3 reaches d3.
    const deeper = evaluateTriggeredKnowledge(entries, 'start here', { maxDepth: 3 })
    expect(deeper.included.map((e) => e.id)).toEqual(['d0', 'd1', 'd2', 'd3'])
  })

  it('reports every entry dropped by per-entry budget or total budget honestly', () => {
    const entries: KnowledgeEntry[] = [
      makeEntry({ id: 'small-1', keys: ['alpha'], content: 'a'.repeat(40), order: 1, budgetTokens: 20 }), // 10 est tokens
      makeEntry({ id: 'too-big-own', keys: ['alpha'], content: 'b'.repeat(100), order: 2, budgetTokens: 10 }), // 25 est > 10 entry budget
      makeEntry({ id: 'small-2', keys: ['alpha'], content: 'c'.repeat(40), order: 3, budgetTokens: 20 }), // 10 est tokens (fits total 20)
      makeEntry({ id: 'over-total', keys: ['alpha'], content: 'd'.repeat(40), order: 4, budgetTokens: 20 }), // 10 est (exceeds total 20)
    ]

    const result = evaluateTriggeredKnowledge(entries, 'alpha', { totalBudgetTokens: 20 })

    expect(result.included.map((e) => e.id)).toEqual(['small-1', 'small-2'])
    expect(result.usedEstimatedTokens).toBe(20)
    expect(result.totalBudgetTokens).toBe(20)

    expect(result.droppedByBudget).toEqual([
      {
        id: 'too-big-own',
        title: 'too-big-own',
        scope: 'project',
        order: 2,
        depth: 0,
        reason: 'entry_budget',
        estimatedTokens: 25,
        budgetTokens: 10,
        matchedKeys: ['alpha'],
      },
      {
        id: 'over-total',
        title: 'over-total',
        scope: 'project',
        order: 4,
        depth: 0,
        reason: 'total_budget',
        estimatedTokens: 10,
        budgetTokens: 20,
        matchedKeys: ['alpha'],
      },
    ])

    // Trace contains all 4 fired entries with accurate status and dropReason.
    expect(result.trace.map((t) => ({ id: t.id, status: t.status, dropReason: t.dropReason }))).toEqual([
      { id: 'small-1', status: 'included', dropReason: undefined },
      { id: 'too-big-own', status: 'dropped_by_budget', dropReason: 'entry_budget' },
      { id: 'small-2', status: 'included', dropReason: undefined },
      { id: 'over-total', status: 'dropped_by_budget', dropReason: 'total_budget' },
    ])
  })

  it('enforces scope lattice so broader org/project entries never recursively trigger narrower private entries', () => {
    const entries: KnowledgeEntry[] = [
      makeEntry({
        id: 'private-project',
        scope: 'project',
        keys: ['secret-codename'],
        content: 'Internal project note mentioning org-policy-token and chat-only-token',
        order: 1,
      }),
      makeEntry({
        id: 'private-chat',
        scope: 'chat',
        keys: ['local-note'],
        content: 'Chat note mentioning project-ref-token and org-policy-token',
        order: 2,
      }),
      makeEntry({
        id: 'org-policy',
        scope: 'org',
        keys: ['org-policy-token'],
        content: 'Public org policy mentioning project-downstream, chat-only-token, and org-followup-token',
        order: 3,
      }),
      makeEntry({
        id: 'org-followup',
        scope: 'org',
        keys: ['org-followup-token'],
        content: 'Org followup policy triggered by org policy',
        order: 4,
      }),
      makeEntry({
        id: 'project-from-chat',
        scope: 'project',
        keys: ['project-ref-token'],
        content: 'Project detail referenced by chat',
        order: 5,
      }),
      makeEntry({
        id: 'project-from-org',
        scope: 'project',
        keys: ['project-downstream'],
        content: 'Project rule extending org policy',
        order: 6,
      }),
      makeEntry({
        id: 'chat-from-project',
        scope: 'chat',
        keys: ['chat-only-token'],
        content: 'Private chat tip',
        order: 7,
      }),
    ]

    // Org entry CAN trigger org-followup (same scope),
    // but MUST NOT recursively trigger project-from-org or chat-from-project.
    const fromOrg = evaluateTriggeredKnowledge(entries, 'org-policy-token')
    expect(fromOrg.included.map((e) => e.id)).toEqual(['org-policy', 'org-followup'])
    expect(fromOrg.trace.find((t) => t.id === 'org-followup')?.triggeredBy).toBe('org-policy')
    expect(fromOrg.trace.some((t) => t.id === 'project-from-org')).toBe(false)
    expect(fromOrg.trace.some((t) => t.id === 'chat-from-project')).toBe(false)

    // Project entry CAN trigger org-policy (broader scope) and org-policy -> org-followup,
    // but MUST NOT recursively trigger chat-from-project (narrower scope).
    const fromProject = evaluateTriggeredKnowledge(entries, 'secret-codename')
    expect(fromProject.included.map((e) => e.id)).toEqual(['private-project', 'org-policy', 'org-followup'])
    expect(fromProject.trace.find((t) => t.id === 'org-policy')?.triggeredBy).toBe('private-project')
    expect(fromProject.trace.some((t) => t.id === 'chat-from-project')).toBe(false)

    // Chat entry CAN trigger project-from-chat and org-policy (broader scopes) and org-followup.
    const fromChat = evaluateTriggeredKnowledge(entries, 'local-note')
    expect(fromChat.included.map((e) => e.id)).toEqual([
      'private-chat',
      'org-policy',
      'org-followup',
      'project-from-chat',
    ])
    expect(fromChat.trace.find((t) => t.id === 'project-from-chat')?.triggeredBy).toBe('private-chat')
    expect(fromChat.trace.find((t) => t.id === 'org-policy')?.triggeredBy).toBe('private-chat')

    // Allowed scope restriction excludes private project/chat entries completely.
    const orgOnly = evaluateTriggeredKnowledge(entries, 'secret-codename org-policy-token', {
      allowedScopes: ['org'],
    })
    expect(orgOnly.included.map((e) => e.id)).toEqual(['org-policy', 'org-followup'])
    expect(orgOnly.trace.every((t) => t.scope === 'org')).toBe(true)
  })

  it('stops recursing once totalBudgetTokens is exhausted', () => {
    const entries: KnowledgeEntry[] = [
      makeEntry({ id: 'd0', keys: ['start'], content: `${'a'.repeat(35)} step1`, order: 1, budgetTokens: 20 }), // 11 est tokens
      makeEntry({ id: 'd1', keys: ['step1'], content: `${'b'.repeat(35)} step2`, order: 2, budgetTokens: 20 }), // 11 est tokens
      makeEntry({ id: 'd2', keys: ['step2'], content: `${'c'.repeat(35)} step3`, order: 3, budgetTokens: 20 }), // 11 est tokens
      makeEntry({ id: 'd3', keys: ['step3'], content: 'final leaf', order: 4, budgetTokens: 20 }),
    ]

    // Budget of 22 fits d0 (11) + d1 (11) = 22. Once exhausted, recursion stops before d2/d3 are scanned.
    const result = evaluateTriggeredKnowledge(entries, 'start', { maxDepth: 5, totalBudgetTokens: 22 })
    expect(result.included.map((e) => e.id)).toEqual(['d0', 'd1'])
    expect(result.usedEstimatedTokens).toBe(22)
    expect(result.trace.some((t) => t.id === 'd2')).toBe(false)
    expect(result.trace.some((t) => t.id === 'd3')).toBe(false)
  })
})
