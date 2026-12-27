/** How the web app hides a reply's memory fence and shows what it suggested. */
import { expect, it } from 'vitest'
import { isPendingMemory, stripMemoryFences, type UserMemory } from '@morehelm/shared'
import { placeMemorySuggestions } from '../../web/src/memory-suggestions.js'

it('a reply is read without its memory fence, also while the fence is being written', () => {
  expect(stripMemoryFences('Noted.\n\n```memory\n- [fact] Uses Rust\n```\n')).toBe('Noted.')
  expect(stripMemoryFences('Noted.\n\n```memory\n- [fact] Us')).toBe('Noted.')
  expect(stripMemoryFences('A\n```memory\nx\n```\nB')).toBe('A\nB')
  const quoted = '````markdown\n```memory\nx\n```\n````'
  expect(stripMemoryFences(quoted)).toBe(quoted)
  expect(stripMemoryFences('```ts\nconst memory = 1\n```')).toBe('```ts\nconst memory = 1\n```')
})

it('a waiting memory is shown under the reply that suggested it', () => {
  const memory = (content: string, more: Partial<UserMemory> = {}): UserMemory => ({
    id: content, orgId: 'o', userId: 'u', content, category: 'fact', source: 'assistant',
    enabled: false, createdAt: 't1', updatedAt: 't1', ...more,
  })
  const reply = (id: string, ...entries: string[]) => ({
    id, role: 'assistant', content: `Ok\n\`\`\`memory\n${entries.join('\n')}\n\`\`\``,
  })
  const rust = memory('Uses Rust')
  const placed = placeMemorySuggestions(
    [reply('a', '- [fact] uses rust', '- Refused'), { id: 'b', role: 'user', content: 'x' }, reply('c', 'Uses Rust')],
    [rust, memory('From another chat')],
  )
  expect([...placed.suggestions]).toEqual([['a', [rust]]])
  expect(placed.lastSuggestingId).toBe('c')
  // The copy this tab keeps until the hub has saved the reply has no entries yet.
  expect(placeMemorySuggestions([reply('local-assistant-1', 'Uses Rust')], []).lastSuggestingId).toBe(null)

  expect(isPendingMemory(rust)).toBe(true)
  expect(isPendingMemory(memory('x', { updatedAt: 't2' }))).toBe(false)
  expect(isPendingMemory(memory('x', { source: 'user' }))).toBe(false)
})
