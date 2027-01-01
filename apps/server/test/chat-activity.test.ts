/**
 * Activity lines in the chat (apps/web/src/chat-activity.ts and the
 * components that draw them). The web package has no test runner of its own,
 * so these live here like the MarkdownView and diff tests.
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { MessagePart, MessageToolPart } from '@morehelm/shared'
import {
  describeGroup,
  groupActivity,
  labelledFields,
  outputText,
  testCount,
} from '../../web/src/chat-activity.js'
import { CALL_TOOL_NAME, SEARCH_TOOLS_NAME } from '../src/connector-tool-search.js'
import { chatShortcut } from '../../web/src/chat-behavior.js'
import { ReplyTimeline } from '../../web/src/components/ReplyTimeline.js'
import { MarkdownView } from '../../web/src/components/MarkdownView.js'
import { highlightedNodes } from '../../web/src/components/CodeBlock.js'

const tool = (name: string, args: unknown, extra: Partial<MessageToolPart> = {}): MessageToolPart => ({
  type: 'tool',
  id: 't',
  name,
  args,
  ok: true,
  ...extra,
})

/** The summary line of each activity group, as plain text. */
function lines(parts: MessagePart[], live?: 'running' | 'waiting'): string[] {
  return groupActivity(parts).flatMap((item) => {
    if (item.type !== 'activity') return []
    const line = describeGroup(item, live)
    return [[line.label, line.changes && `+${line.changes.added} -${line.changes.removed}`, line.note]
      .filter(Boolean)
      .join(' | ')]
  })
}

describe('activity lines', () => {
  it('sums up looking around, editing and running as separate lines', () => {
    expect(
      lines([
        tool('grep', { pattern: 'limit' }),
        tool('read', { filePath: '/w/src/rate-limit.ts' }),
        tool('read', { filePath: '/w/test/rate-limit.test.ts' }),
        tool('edit', { filePath: '/w/src/rate-limit.ts', oldString: 'a\nb', newString: 'a\nc\nd' }),
        tool('bash', { command: 'npm test' }, { result: { output: ' Tests  4 passed (4)\n' } }),
      ]),
    ).toEqual(['Searched for “limit” and read 2 files', 'Edited rate-limit.ts | +2 -1', 'Ran npm test | 4 passed'])
  })

  it('names the real tool when an agent goes through the hub’s tool search', () => {
    const call = (name: string) => ({ name, arguments: {} })
    expect(
      lines([
        tool(`connector-office_${SEARCH_TOOLS_NAME}`, { query: 'calendar events' }),
        tool(`connector-office_${CALL_TOOL_NAME}`, call('list_events')),
        tool(`mcp__connector-office__${CALL_TOOL_NAME}`, call('create_event')),
        tool(`connector-office_${CALL_TOOL_NAME}`, '(cut)', { argsTruncated: true }),
      ]),
    ).toEqual([
      'Searched for “calendar events”',
      'Used connector-office_list_events',
      'Used mcp__connector-office__create_event',
      `Used connector-office_${CALL_TOOL_NAME}`,
    ])
  })

  it('names one file and counts a file read twice once', () => {
    expect(lines([tool('read', { path: 'a.ts' }), tool('read', { path: 'a.ts' })])).toEqual(['Read a.ts'])
    expect(lines([tool('read', { path: 'C:\\w\\a.ts' })])).toEqual(['Read a.ts'])
  })

  it('keeps thinking inside the line it belongs to, and starts a new line after text', () => {
    const items = groupActivity([
      { type: 'thinking', text: 'hm' },
      tool('read', { path: 'a.ts' }),
      { type: 'thinking', text: 'and' },
      tool('read', { path: 'b.ts' }),
      { type: 'text', text: 'Found it.' },
      tool('read', { path: 'c.ts' }),
    ])
    expect(items.map((item) => item.type)).toEqual(['activity', 'text', 'activity'])
    expect(lines([{ type: 'thinking', text: 'hm' }])).toEqual(['Thought'])
  })

  it('never claims that a failed, refused or stopped step happened', () => {
    expect(lines([tool('edit', { path: 'a.ts' }, { ok: false })])).toEqual(['Edit a.ts | failed'])
    expect(lines([tool('edit', { path: 'a.ts' }, { ok: undefined })])).toEqual(['Edit a.ts | did not finish'])
    expect(lines([tool('read', { path: 'a.ts' }), tool('read', { path: 'b.ts' }, { ok: false })])).toEqual([
      'Read a.ts | 1 failed',
    ])
  })

  it('shows a command that exited with an error as failed', () => {
    expect(
      lines([tool('bash', { command: 'npm test' }, { result: { output: '', metadata: { exit: 1 } } })]),
    ).toEqual(['Ran npm test | exit code 1'])
  })

  it('says what is running, and what waits for approval', () => {
    const parts = [tool('read', { path: 'a.ts' }), tool('read', { path: 'b.ts' }, { ok: undefined })]
    expect(lines(parts, 'running')).toEqual(['Reading b.ts'])
    expect(lines([tool('edit', { path: 'a.ts' }, { ok: undefined })], 'waiting')).toEqual([
      'Edit a.ts | waiting for you',
    ])
  })

  it('falls back to the name of a tool it does not know', () => {
    expect(lines([tool('github_create_issue', { title: 'x' })])).toEqual(['Used github_create_issue'])
    expect(lines([tool('Read README.md', {})])).toEqual(['Read README.md'])
    // A tool that shares a known name but not its arguments is not guessed at.
    expect(lines([tool('read', { inbox: 1 })])).toEqual(['Used read'])
  })

  it('reads the files of a patch', () => {
    const patchText = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n+z\n*** End Patch'
    expect(lines([tool('patch', { patchText })])).toEqual(['Edited a.ts | +2 -1'])
  })

  it('does not count the lines of a shortened edit', () => {
    expect(
      lines([tool('edit', { path: 'a.ts', oldString: 'a', newString: 'b' }, { argsTruncated: true })]),
    ).toEqual(['Edited a.ts'])
  })
})

describe('testCount', () => {
  it('reads the totals common runners print', () => {
    expect(testCount('Tests  4 passed (4)')).toBe('4 passed')
    expect(testCount('Tests:       1 failed, 3 passed, 4 total')).toBe('1 failed, 3 passed')
    expect(testCount('\u001b[2m      Tests \u001b[22m \u001b[32m4 passed\u001b[39m (4)')).toBe('4 passed')
    expect(testCount('===== 4 passed in 0.12s =====')).toBe('4 passed')
    expect(testCount('ℹ pass 82\nℹ fail 1')).toBe('1 failed, 82 passed')
    expect(testCount('test result: ok. 7 passed; 0 failed; 0 ignored')).toBe('7 passed')
  })

  it('says nothing when it is not sure', () => {
    expect(testCount('all good')).toBeNull()
    expect(testCount('I passed 4 tests')).toBeNull()
    expect(testCount('test result: ok. 7 passed; 0 failed\ntest result: ok. 2 passed; 0 failed')).toBeNull()
  })
})

describe('step details', () => {
  it('finds the text in the result shapes agents use', () => {
    expect(outputText('plain')).toBe('plain')
    expect(outputText({ output: 'a\nb', metadata: { exit: 0 } })).toBe('a\nb')
    expect(outputText([{ type: 'content', content: { type: 'text', text: 'hi' } }])).toBe('hi')
    expect(outputText({ content: [{ type: 'text', text: 'hi' }] })).toBe('hi')
    expect(outputText({ id: 3 })).toBeNull()
  })

  it('turns other values into labelled fields', () => {
    expect(labelledFields({ issueTitle: 'Bug', labels: ['a', 'b'], owner: { user_name: 'alice' }, none: null })).toEqual([
      { label: 'Issue title', value: 'Bug' },
      { label: 'Labels', value: 'a\nb' },
      { label: 'Owner, user name', value: 'alice' },
    ])
  })

  it('draws steps without raw JSON and keeps their bodies closed', () => {
    const html = renderToStaticMarkup(
      createElement(ReplyTimeline, {
        parts: [tool('bash', { command: 'ls' }, { result: { output: 'secret-output' } })],
        renderText: (text: string) => text,
      }),
    )
    expect(html).toContain('Ran ls')
    expect(html).not.toContain('secret-output')
    expect(html).not.toContain('{')
  })
})

describe('code blocks', () => {
  it('names the language and offers a copy button', () => {
    const html = renderToStaticMarkup(createElement(MarkdownView, { source: '```ts\nconst a = 1\n```' }))
    expect(html).toContain('Copy')
    expect(html).toContain('ts')
    expect(html).toContain('const a = 1')
  })

  it('colours code without letting any of it become markup', () => {
    const value = '<span class="hljs-keyword">if</span> (a &lt; b &amp;&amp; <span class="hljs-string">&quot;&lt;img&gt;&quot;</span>)'
    const html = renderToStaticMarkup(createElement('code', null, highlightedNodes(value)))
    expect(html).toBe(`<code>${value}</code>`)
    expect(renderToStaticMarkup(createElement('code', null, highlightedNodes('<img src=x>')))).not.toContain('<img')
  })
})

describe('chatShortcut', () => {
  const base = { key: 'Escape', mod: false, repeat: false, typing: false, overlayOpen: false, running: true, editWaiting: true }
  it('stops a run, and accepts or rejects a waiting edit', () => {
    expect(chatShortcut(base)).toBe('stop')
    expect(chatShortcut({ ...base, key: 'Enter', mod: true })).toBe('accept')
    expect(chatShortcut({ ...base, key: 'Backspace', mod: true })).toBe('reject')
  })

  it('does nothing while typing, behind an open menu, on key repeat or with nothing to act on', () => {
    for (const key of ['Escape', 'Enter', 'Backspace']) {
      const press = { ...base, key, mod: key !== 'Escape' }
      expect(chatShortcut({ ...press, typing: true })).toBeNull()
      expect(chatShortcut({ ...press, overlayOpen: true })).toBeNull()
      expect(chatShortcut({ ...press, repeat: true })).toBeNull()
      expect(chatShortcut({ ...press, running: false, editWaiting: false })).toBeNull()
    }
    expect(chatShortcut({ ...base, key: 'Enter' })).toBeNull()
  })
})
