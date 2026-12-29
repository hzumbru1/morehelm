import { describe, expect, it } from 'vitest'
import { buildHistoryHandover } from '../src/history-handover.js'
import type { MessageRow } from '../src/routes/conversations.js'

const row = (role: MessageRow['role'], content: string, extra: Partial<MessageRow> = {}): MessageRow => ({
  id: content.slice(0, 20),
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
})
