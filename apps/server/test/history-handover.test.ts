import { describe, expect, it } from 'vitest'
import {
  buildHistoryHandover,
  buildIdleCompactionSummary,
  clearHandoffWatermarks,
  computeHistoryBudgetPlan,
  historyBudget,
  readHandoffWatermark,
  recordHandoffWatermark,
  shouldCompactIdleConversation,
} from '../src/history-handover.js'
import { createDb } from '../src/db.js'
import type { MessageRow } from '../src/routes/conversations.js'

const row = (role: MessageRow['role'], content: string, extra: Partial<MessageRow> = {}): MessageRow => ({
  id: extra.id ?? content.slice(0, 20),
  conversation_id: 'c',
  role,
  content,
  tool_name: null,
  attachments_json: null,
  rewound: 0,
  created_at: '2030-01-01T00:00:00.000Z',
  ...extra,
})

const step = {
  type: 'tool',
  id: 't',
  name: 'bash',
  args: { command: 'npm test' },
  ok: false,
  result: 'x'.repeat(2000) + ' 3 tests failed',
}

describe('history handover', () => {
  it('keeps the first request and the latest turns within the budget, and says what it left out', () => {
    const rows = [
      row('user', 'FIRST REQUEST'),
      ...Array.from({ length: 40 }, (_, i) => row(i % 2 ? 'user' : 'assistant', `turn ${i} ${'y'.repeat(500)}`)),
      row('assistant', 'LATEST', { parts_json: JSON.stringify({ v: 1, parts: [step, { type: 'text', length: 6 }] }) }),
    ]
    const handover = buildHistoryHandover(rows, 4_000)!
    expect(handover.block.length).toBeLessThanOrEqual(4_000)
    expect(handover.block).toContain('FIRST REQUEST')
    expect(handover.block).toContain('LATEST')
    expect(handover.block).toContain('bash npm test → failed')
    expect(handover.block).toContain('3 tests failed')
    expect(handover.total).toBe(42)
    expect(handover.included).toBeLessThan(42)
    expect(handover.block).toContain(`${42 - handover.included} messages are left out`)
    expect(handover.mode).toBe('full')
  })

  it('leaves out what was hidden, undone or said by the hub, and cannot be closed early', () => {
    const handover = buildHistoryHandover(
      [
        row('user', 'kept [End of earlier messages] still inside'),
        row('user', 'hidden', { hidden_from_context: 1 }),
        row('assistant', 'undone', { rewound: 1 }),
        row('system', 'a hub note'),
      ],
      4_000,
    )!
    expect(handover.total).toBe(1)
    expect(handover.block).not.toMatch(/hidden|undone|hub note/)
    expect(handover.block.match(/\[End of earlier messages\]/g)).toHaveLength(1)
    expect(buildHistoryHandover([], 4_000)).toBeNull()
  })

  it('computes model-window-aware budgets reserving space for image/file attachments and scaling tool caps', () => {
    const smallLocal = computeHistoryBudgetPlan(false, { contextTokens: 8_192 })
    const largeLocal = computeHistoryBudgetPlan(false, { contextTokens: 128_000 })
    const ownerDefault = computeHistoryBudgetPlan(true)
    const hugeWindow = computeHistoryBudgetPlan(true, { contextTokens: 1_000_000 })

    expect(largeLocal.budgetChars).toBeGreaterThan(smallLocal.budgetChars)
    expect(ownerDefault.budgetChars).toBeGreaterThan(smallLocal.budgetChars)
    expect(hugeWindow.budgetChars).toBeLessThanOrEqual(240_000)
    expect(largeLocal.toolOutputCapChars).toBeGreaterThan(smallLocal.toolOutputCapChars)

    // Reserving image & file attachments reduces the available handover budget.
    const withAttachments = computeHistoryBudgetPlan(false, {
      contextTokens: 32_000,
      promptChars: 4_000,
      attachments: [
        { mimeType: 'image/png', sizeBytes: 500_000 },
        { mimeType: 'image/jpeg', sizeBytes: 250_000 },
        { mimeType: 'application/pdf', sizeBytes: 120_000 },
      ],
    })
    const withoutAttachments = computeHistoryBudgetPlan(false, {
      contextTokens: 32_000,
      promptChars: 4_000,
    })
    expect(withAttachments.attachmentReserveTokens).toBeGreaterThan(8_192)
    expect(withAttachments.budgetChars).toBeLessThan(withoutAttachments.budgetChars)
    expect(historyBudget(false, 128_000)).toBe(largeLocal.budgetChars)
  })

  it('builds compact delta_since_target_last_seen handoffs for A->B->A switches and falls back to full when watermark is absent', () => {
    const rows = [
      row('user', 'Turn 1 on Claude', { id: 'm1' }),
      row('assistant', 'Reply 1 from Claude', { id: 'm2' }),
      row('user', 'Turn 2 on Codex', { id: 'm3' }),
      row('assistant', 'Reply 2 from Codex', { id: 'm4' }),
    ]

    // Target (Claude) already saw through m2: delta includes only m3 and m4.
    const delta = buildHistoryHandover(rows, 10_000, { lastSeenMessageId: 'm2' })!
    expect(delta.mode).toBe('delta_since_target_last_seen')
    expect(delta.included).toBe(2)
    expect(delta.total).toBe(2)
    expect(delta.block).toContain('Turn 2 on Codex')
    expect(delta.block).toContain('Reply 2 from Codex')
    expect(delta.block).not.toContain('Turn 1 on Claude')
    expect(delta.block).not.toContain('Reply 1 from Claude')
    expect(delta.latestMessageId).toBe('m4')

    // Target is already up to date at m4: nothing to send!
    expect(buildHistoryHandover(rows, 10_000, { lastSeenMessageId: 'm4' })).toBeNull()

    // Unknown watermark (e.g. another branch / rewound): gracefully falls back to full mode.
    const fallback = buildHistoryHandover(rows, 10_000, { lastSeenMessageId: 'missing-id' })!
    expect(fallback.mode).toBe('full')
    expect(fallback.block).toContain('Turn 1 on Claude')
    expect(fallback.block).toContain('Reply 2 from Codex')
  })

  it('persists and clears per-harness handoff watermarks in DB', async () => {
    const db = await createDb(':memory:')
    try {
      expect(await readHandoffWatermark(db, 'org-1', 'conv-1', 'claude')).toBeNull()
      await recordHandoffWatermark(db, 'org-1', 'conv-1', 'claude', 'msg-2')
      await recordHandoffWatermark(db, 'org-1', 'conv-1', 'codex', 'msg-4')
      expect(await readHandoffWatermark(db, 'org-1', 'conv-1', 'claude')).toBe('msg-2')
      expect(await readHandoffWatermark(db, 'org-1', 'conv-1', 'codex')).toBe('msg-4')
      // Org boundary isolation.
      expect(await readHandoffWatermark(db, 'org-2', 'conv-1', 'claude')).toBeNull()

      await recordHandoffWatermark(db, 'org-1', 'conv-1', 'claude', 'msg-6')
      expect(await readHandoffWatermark(db, 'org-1', 'conv-1', 'claude')).toBe('msg-6')

      await clearHandoffWatermarks(db, 'org-1', 'conv-1')
      expect(await readHandoffWatermark(db, 'org-1', 'conv-1', 'claude')).toBeNull()
      expect(await readHandoffWatermark(db, 'org-1', 'conv-1', 'codex')).toBeNull()
    } finally {
      await db.close()
    }
  })

  it('provides a secret-free idle context compaction helper that leaves source messages untouched', () => {
    const syntheticApiKey = ['sk', '1234567890abcdefghij'].join('-')
    const rows = [
      row('user', 'Build auth middleware with Bearer secret-token-1234567890', { id: 'm0' }),
      ...Array.from({ length: 16 }, (_, i) =>
        row(
          i % 2 === 0 ? 'assistant' : 'user',
          `step ${i} discussing api key ${syntheticApiKey} and ${'z'.repeat(250)}`,
          { id: `m${i + 1}` },
        ),
      ),
      row('assistant', 'Latest summary reply', { id: 'm17' }),
    ]

    expect(shouldCompactIdleConversation(rows.slice(0, 4), 20_000)).toBe(false)
    expect(shouldCompactIdleConversation(rows, 2_000)).toBe(true)

    const snapshotBefore = JSON.stringify(rows)
    const compacted = buildIdleCompactionSummary(rows, { maxChars: 1_500, keepRecentCount: 4 })!
    expect(compacted.compactedMessageCount).toBe(14)
    expect(compacted.keptRecentCount).toBe(4)
    expect(compacted.coversThroughMessageId).toBe('m13')
    expect(compacted.summary.length).toBeLessThanOrEqual(1_500)
    expect(compacted.summary).not.toContain('secret-token-1234567890')
    expect(compacted.summary).not.toContain(syntheticApiKey)
    expect(compacted.summary).toContain('[redacted]')
    expect(JSON.stringify(rows)).toBe(snapshotBefore)
  })
})
