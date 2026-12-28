/** The hidden title block a reply ends with, and how its title is cleaned. */
import { expect, it } from 'vitest'
import { createChatTitleFilter } from '@morehelm/shared'
import { sanitizeModelTitle } from '../src/routes/conversations.js'

function read(reply: string, size = 1) {
  const blocks: string[][] = []
  const filter = createChatTitleFilter((body) => blocks.push(body))
  let text = ''
  for (let i = 0; i < reply.length; i += size) text += filter(reply.slice(i, i + size))
  return { text: text + filter.flush(), blocks }
}

it('removes the title block however the reply is cut, also without a last line end', () => {
  for (const size of [1, 4, 1000]) {
    expect(read('News.\n\n```chat-title\nAI news today\n```', size)).toEqual({ text: 'News.\n\n', blocks: [['AI news today']] })
  }
  // A reply stopped inside the block shows none of it.
  expect(read('News.\n```chat-title\nAI ne').text).toBe('News.\n')
})

it('never loses reply text', () => {
  for (const reply of [
    'Use `x`\n``',
    '```ts\n1\n```',
    '````md\n```chat-title\nx\n```\n````',
    // A block left open at the start is not a title block.
    '```chat-title\nAI news\nHere is the news.\nMore.',
    '```chat-title\nAI news\nHere is the news.',
  ]) {
    expect(read(reply).text).toBe(reply)
  }
})

it('cleans and limits the title', () => {
  expect(sanitizeModelTitle(['', ' **Title: "AI news \u{1F510}\u{1F468}\u200D\u{1F4BB} today."** '])).toBe('AI news today')
  expect(sanitizeModelTitle(["# Bob's C# tips \u{1F1FA}\u{1F1F8}\u202E"])).toBe("Bob's C# tips")
  expect(sanitizeModelTitle(['\u{1F512} "..."'])).toBeNull()
  expect(sanitizeModelTitle([])).toBeNull()
  const long = sanitizeModelTitle(['word '.repeat(10_000)])!
  expect(long.length).toBeLessThanOrEqual(60)
  expect(long.endsWith('word…')).toBe(true)
})
