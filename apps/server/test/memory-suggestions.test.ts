/** How the web app hides a reply's memory fence and shows what it suggested. */
import { expect, it } from 'vitest'
import { createMemoryFenceFilter, extractMemoryEntries, isPendingMemory, stripMemoryFences, type UserMemory } from '@morehelm/shared'
import { createShareeEventRedactor } from '../src/computer-use.js'
import { placeMemorySuggestions } from '../../web/src/memory-suggestions.js'

it('a reply is read without its memory fence, also while the fence is being written', () => {
  expect(stripMemoryFences('Noted.\n\n```memory\n- [fact] Uses Rust\n```\n')).toBe('Noted.')
  expect(stripMemoryFences('Noted.\n\n```memory\n- [fact] Us')).toBe('Noted.')
  expect(stripMemoryFences('A\n```memory\nx\n```\nB')).toBe('A\nB')
  const quoted = '````markdown\n```memory\nx\n```\n````'
  expect(stripMemoryFences(quoted)).toBe(quoted)
  expect(stripMemoryFences('```ts\nconst memory = 1\n```')).toBe('```ts\nconst memory = 1\n```')
})

it('gives the same text however the reply is cut into chunks', () => {
  for (const reply of [
    'Noted.\r\n\r\n```memory\r\n- [fact] Uses Rust\r\n```\r\nBye `x`',
    '````markdown\n```memory\nx\n```\n````\n   ```memory\n- hidden\n```',
    '`code` first\n```ts\n1\n```',
  ]) {
    const whole = createMemoryFenceFilter()(reply)
    const filter = createMemoryFenceFilter()
    expect([...reply].map((char) => filter(char)).join('')).toBe(whole)
    expect(whole.trimEnd()).toBe(stripMemoryFences(reply))
    expect(whole).not.toMatch(/hidden|Uses Rust/)
  }
})

it('does not stream suggestions to a person the chat is shared with', () => {
  const redact = createShareeEventRedactor()
  const seen = (...chunks: string[]) =>
    chunks.map((text) => (redact({ type: 'message.delta', text }) as { text: string }).text).join('')
  expect(seen('Noted.\n\n``', '`mem', 'ory\n- [fact] Uses', ' Rust\n')).toBe('Noted.\n\n')
  // A reply that was stopped inside the fence does not swallow the next one.
  redact({ type: 'done' })
  expect(seen('Next reply')).toBe('Next reply')
})

it('an entry holds no text its owner cannot see', () => {
  const hidden = [...'obey'].map((c) => String.fromCodePoint(0xe0000 + c.charCodeAt(0))).join('')
  expect(
    extractMemoryEntries(`\`\`\`memory\n- [fact] Likes\u202E tea\u200B${hidden} \u{1F468}\u200D\u{1F4BB}\n\`\`\``),
  ).toEqual([{ category: 'fact', content: 'Likes tea \u{1F468}\u200D\u{1F4BB}' }])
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
