/** Ordered reply timeline: the shared reducer, and how the hub stores and redacts it. */
import { describe, expect, it } from 'vitest'
import {
  EMPTY_REPLY_TIMELINE,
  extractArtifacts,
  reduceReplyTimeline,
  timelineHasSteps,
  timelineText,
  type MessagePart,
  type MessageToolPart,
  type StreamEvent,
} from '@overseeker/shared'
import {
  MAX_STORED_STEPS,
  MAX_STORED_STEPS_CHARS,
  MAX_STORED_VALUE_CHARS,
  decodeMessageParts,
  encodeMessageParts,
  markOwnerOnlyParts,
  redactPartsForSharee,
} from '../src/message-parts.js'

const text = (value: string): StreamEvent => ({ type: 'message.delta', text: value })
const think = (value: string): StreamEvent => ({ type: 'thinking.delta', text: value })
const call = (id: string, name = 'read', args: unknown = {}): StreamEvent => ({
  type: 'tool.call',
  id,
  name,
  args,
})
const result = (id: string, value: unknown = 'done', ok = true): StreamEvent => ({
  type: 'tool.result',
  id,
  ok,
  result: value,
})
const autoApproved = (toolCallId: string, tool = 'edit'): StreamEvent => ({
  type: 'permission.auto_approved',
  tool,
  toolCallId,
  approvalMode: 'auto_sandbox',
  sandboxMode: 'workspace',
})
const run = (...events: StreamEvent[]) =>
  events.reduce(reduceReplyTimeline, EMPTY_REPLY_TIMELINE).parts
const tool = (id: string, extra: Partial<MessageToolPart> = {}): MessageToolPart => ({
  type: 'tool',
  id,
  name: 'read',
  args: {},
  ...extra,
})
const APPROVED = { approvalMode: 'auto_sandbox', sandboxMode: 'workspace' }

function roundTrip(parts: readonly MessagePart[]): MessagePart[] | undefined {
  const content = timelineText(parts)
  return decodeMessageParts(encodeMessageParts(parts, content), content)
}

describe('reduceReplyTimeline', () => {
  it('keeps text, thinking and tools in the order they happened', () => {
    const parts = run(
      think('hm'),
      think('m'),
      text('First '),
      text('look.'),
      call('1'),
      result('1', { bytes: 3 }),
      text('Now edit.'),
      call('2', 'edit', { path: 'a.txt' }),
      result('2', 'no', false),
      text('Done.'),
    )
    expect(parts).toEqual([
      { type: 'thinking', text: 'hmm' },
      { type: 'text', text: 'First look.' },
      tool('1', { ok: true, result: { bytes: 3 } }),
      { type: 'text', text: 'Now edit.' },
      tool('2', { name: 'edit', args: { path: 'a.txt' }, ok: false, result: 'no' }),
      { type: 'text', text: 'Done.' },
    ])
    expect(timelineText(parts)).toBe('First look.Now edit.Done.')
  })

  it('puts out-of-order results on their own call, and the latest call when an id is reused', () => {
    const parts = run(call('1'), call('2'), result('2', 'b'), result('1', 'a'), call('1'), result('1', 'c'))
    expect(parts.map((part) => (part as MessageToolPart).result)).toEqual(['a', 'b', 'c'])
  })

  it('does not split an artifact when a step arrives inside its open fence', () => {
    const parts = run(
      text('Here:\n```html\n<p>one</p>\n'),
      call('1'),
      text('<p>two</p>\n```\n'),
      result('1'),
      text('After.'),
    )
    expect(parts.map((part) => part.type)).toEqual(['text', 'tool', 'text'])
    expect(extractArtifacts('m', (parts[0] as { text: string }).text)).toHaveLength(1)
    expect(timelineText(parts)).toBe('Here:\n```html\n<p>one</p>\n<p>two</p>\n```\nAfter.')
  })

  it('merges an auto-approval with its call whichever arrives first', () => {
    const merged = tool('1', { name: 'edit', args: { path: 'a' }, autoApproved: APPROVED as never })
    expect(run(autoApproved('1', 'Edit a'), call('1', 'edit', { path: 'a' }))).toEqual([merged])
    expect(run(call('1', 'edit', { path: 'a' }), autoApproved('1'))).toEqual([merged])
  })

  it('shows an auto-approved call that was never announced, without claiming it succeeded', () => {
    const parts = run(text('x'), autoApproved(''), autoApproved('9'))
    expect(parts.slice(1)).toEqual([
      tool('auto-approved-1', { name: 'edit', autoApproved: APPROVED as never }),
      tool('9', { name: 'edit', autoApproved: APPROVED as never }),
    ])
  })

  it('ignores events that are not part of the reply, and never mutates its input', () => {
    const before = Object.freeze({
      parts: Object.freeze([Object.freeze(tool('1'))]) as readonly MessagePart[],
      awaitingCall: Object.freeze([]) as readonly string[],
    })
    for (const event of [
      { type: 'done' },
      { type: 'error', message: 'x' },
      { type: 'permission.request', id: 'p', tool: 'edit', options: [] },
      { type: 'compaction', id: 'c', status: 'completed' },
      result('unknown'),
      text(''),
      think(''),
    ] as StreamEvent[]) {
      expect(reduceReplyTimeline(before, event)).toBe(before)
    }
    expect(reduceReplyTimeline(before, result('1')).parts[0]).toMatchObject({ ok: true })
    expect(before.parts[0]).not.toHaveProperty('ok')
  })
})

describe('stored message parts', () => {
  it('round-trips a timeline without storing the reply text a second time', () => {
    const parts = run(think('plan'), text('Zebra 🦓 one'), call('1'), result('1', { a: [1, null] }), text('two'))
    const json = encodeMessageParts(parts, timelineText(parts))!
    expect(json).not.toContain('Zebra')
    expect(decodeMessageParts(json, timelineText(parts))).toEqual(parts)
  })

  it('stores nothing for a reply without steps', () => {
    expect(encodeMessageParts(run(text('hello')), 'hello')).toBeNull()
    expect(encodeMessageParts(run(think(' \n')), '')).toBeNull()
    expect(timelineHasSteps(run(text('hello')))).toBe(false)
  })

  it('falls back to no parts when the stored value does not fit the content', () => {
    const parts = run(text('hello'), call('1'))
    const json = encodeMessageParts(parts, 'hello')
    expect(decodeMessageParts(json, 'hello!')).toBeUndefined()
    expect(encodeMessageParts(parts, 'other')).toBeNull()
    for (const bad of [null, '', '{', '[]', '{"v":2,"parts":[]}', '{"v":1,"parts":[{"type":"nope"}]}', '{"v":1,"parts":[null]}']) {
      expect(decodeMessageParts(bad, '')).toBeUndefined()
    }
  })

  it('caps one large value, keeps its shape, and marks it', () => {
    const [part] = roundTrip(run(call('1'), result('1', { path: 'a', out: 'word '.repeat(100_000) })))! as [
      MessageToolPart,
    ]
    expect(part.resultTruncated).toBe(true)
    expect(part.argsTruncated).toBeUndefined()
    expect(part.result).toMatchObject({ path: 'a' })
    expect(JSON.stringify(part.result).length).toBeLessThan(MAX_STORED_VALUE_CHARS + 500)
    const [many] = roundTrip(run(call('1', 'x', Array.from({ length: 50_000 }, (_, i) => ({ i })))))! as [
      MessageToolPart,
    ]
    expect(many.argsTruncated).toBe(true)
    expect(JSON.stringify(many.args).length).toBeLessThan(MAX_STORED_VALUE_CHARS + 500)
    const [thought] = roundTrip(run(think('t '.repeat(200_000))))!
    expect(thought).toMatchObject({ type: 'thinking', truncated: true })
  })

  it('caps the whole message and the number of steps, never the text', () => {
    const events: StreamEvent[] = []
    for (let i = 0; i < MAX_STORED_STEPS + 20; i += 1) {
      events.push(text(`t${i} `), call(`${i}`), result(`${i}`, 'line of output\n'.repeat(1000)))
    }
    const parts = run(...events)
    const content = timelineText(parts)
    const json = encodeMessageParts(parts, content)!
    // Budgeted values plus a small fixed cost per step.
    expect(json.length).toBeLessThan(MAX_STORED_STEPS_CHARS * 1.2 + MAX_STORED_STEPS * 300)
    const back = decodeMessageParts(json, content)!
    expect(timelineText(back)).toBe(content)
    expect(back.filter((part) => part.type === 'tool')).toHaveLength(MAX_STORED_STEPS)
    expect(back.filter((part) => part.type === 'omitted')).toEqual([{ type: 'omitted', count: 20 }])
    expect(back.filter((part) => part.type === 'tool').at(-1)).toMatchObject({ ok: true, resultTruncated: true })
  })

  it('never stores image payloads, however they are wrapped', () => {
    const png = `iVBORw0KGgo${'AbC1+/'.repeat(40)}`
    const big = 'QUJD'.repeat(2000)
    const wrapped = big.replace(/(.{76})/g, '$1\n')
    const values: unknown[] = [
      { type: 'image', data: 'c21hbGw=', mimeType: 'image/png' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'c21hbGw=' } },
      { content: [{ type: 'text', text: JSON.stringify({ shot: png }) }] },
      { image_url: { url: 'data:image/png;base64,c21hbGw=' } },
      { resource: { uri: 'file:///shot', mimeType: 'image/png', blob: 'c21hbGw=' } },
      `before ${big} after`,
      `before ${wrapped} after`,
      { type: 'Buffer', data: Array.from({ length: 600 }, (_, i) => i % 256) },
    ]
    for (const value of values) {
      const [part] = roundTrip(run(call('1'), result('1', value)))! as [MessageToolPart]
      const stored = JSON.stringify(part.result)
      expect(stored, JSON.stringify(value).slice(0, 80)).toContain('not saved')
      expect(stored).not.toMatch(/c21hbGw=|iVBORw0KGgo|QUJDQUJD|10,11,12,13/)
      expect(part.resultTruncated).toBe(true)
    }
  })

  it('leaves ordinary output alone', () => {
    const value = { files: ['/srv/app/src/index.ts'], sha: 'a'.repeat(64), sizes: [1, 2, 3], ok: true }
    expect(roundTrip(run(call('1'), result('1', value)))).toEqual([tool('1', { ok: true, result: value })])
  })
})

describe('redactPartsForSharee', () => {
  it('blanks desktop and browser steps, including titles that quote the typed text', () => {
    const parts = markOwnerOnlyParts(
      run(
        call('1', 'desktop_type: "hunter2"', { text: 'hunter2' }),
        result('1', { echoed: 'hunter2' }),
        call('2', 'Fill in hunter2', { value: 'hunter2' }),
        result('2', 'hunter2', false),
        call('3', 'read', { path: 'a' }),
        result('3', 'contents'),
        text('Done.'),
      ),
      new Map([['2', 'chrome_fill']]),
    )
    const shared = redactPartsForSharee(parts)
    expect(JSON.stringify(shared)).not.toContain('hunter2')
    expect(shared).toMatchObject([
      { name: 'desktop_type', args: { redacted: true }, ok: true, result: { redacted: true } },
      { name: 'chrome_fill', args: { redacted: true }, ok: false, result: { redacted: true } },
      { name: 'read', args: { path: 'a' }, result: 'contents' },
      { type: 'text', text: 'Done.' },
    ])
    // The owner's copy is untouched.
    expect(JSON.stringify(parts)).toContain('hunter2')
  })
})
