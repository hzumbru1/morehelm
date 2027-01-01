import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  appShortcut,
  composerSubmitAction,
  isPopoutSearch,
  isValidPopoutConversationId,
  isWorkspaceMoreTab,
  popoutConversationUrl,
  quoteIntoDraft,
  recallPrompt,
  isNearBottom,
  shouldFollowOutput,
  shouldShowJumpToLatest,
  restoredDraft,
  savedReplyArrived,
  withoutLastReply,
  withoutPopoutParam,
  withUnsavedPrompt,
  withConversationParam,
  workspaceMoreLabel,
} from '../apps/web/src/chat-behavior.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('transcript follows new output only while the reader is at the bottom', () => {
  assert.equal(isNearBottom({ scrollTop: 500, scrollHeight: 1100, clientHeight: 600 }), true)
  assert.equal(isNearBottom({ scrollTop: 470, scrollHeight: 1100, clientHeight: 600 }), true)
  assert.equal(isNearBottom({ scrollTop: 0, scrollHeight: 1100, clientHeight: 600 }), false)
  assert.equal(isNearBottom({ scrollTop: 300, scrollHeight: 1100, clientHeight: 600 }), false)
})

test('scrolling up stops following even when output arrives in the same frame', () => {
  const pane = { scrollHeight: 1100, clientHeight: 600 }
  // Output grew below a reader who has not moved: keep following.
  assert.equal(shouldFollowOutput({ following: true, previousTop: 300, ...pane, scrollTop: 300 }), true)
  // The reader moved up before the scroll event was delivered.
  assert.equal(shouldFollowOutput({ following: true, previousTop: 300, ...pane, scrollTop: 100 }), false)
  // Moving down without reaching the end does not resume following.
  assert.equal(shouldFollowOutput({ following: false, previousTop: 100, ...pane, scrollTop: 200 }), false)
  assert.equal(shouldFollowOutput({ following: false, previousTop: 200, ...pane, scrollTop: 500 }), true)
  // A shorter transcript clamps the position; that is still the end.
  assert.equal(shouldFollowOutput({ following: true, previousTop: 900, ...pane, scrollTop: 500 }), true)
})

test('a transcript shorter than its pane counts as being at the bottom', () => {
  assert.equal(isNearBottom({ scrollTop: 0, scrollHeight: 400, clientHeight: 600 }), true)
})

test('jump to latest shows whenever scrolled up in an idle or active chat', () => {
  assert.equal(
    shouldShowJumpToLatest({ following: false, hasMessages: true, running: false, needsApproval: false }),
    true,
  )
  assert.equal(
    shouldShowJumpToLatest({ following: false, hasMessages: false, running: true, needsApproval: false }),
    true,
  )
  assert.equal(
    shouldShowJumpToLatest({ following: false, hasMessages: false, running: false, needsApproval: true }),
    true,
  )
  assert.equal(
    shouldShowJumpToLatest({ following: true, hasMessages: true, running: true, needsApproval: true }),
    false,
  )
  assert.equal(
    shouldShowJumpToLatest({ following: false, hasMessages: false, running: false, needsApproval: false }),
    false,
  )
})

test('submitting during a run is reported as busy instead of being dropped silently', () => {
  assert.equal(composerSubmitAction({ text: 'hi', attachmentCount: 0, running: false }), 'send')
  assert.equal(composerSubmitAction({ text: 'hi', attachmentCount: 0, running: true }), 'queue')
  assert.equal(composerSubmitAction({ text: '', attachmentCount: 1, running: true }), 'queue')
  assert.equal(composerSubmitAction({ text: '  ', attachmentCount: 0, running: true }), 'empty')
  assert.equal(composerSubmitAction({ text: '', attachmentCount: 1, running: false }), 'send')
})

test('the address names the open conversation and keeps other parameters', () => {
  assert.equal(withConversationParam('http://hub.test/', 'conv-1'), '/?c=conv-1')
  assert.equal(withConversationParam('http://hub.test/?c=old&x=1#frag', 'conv-2'), '/?c=conv-2&x=1#frag')
  assert.equal(withConversationParam('http://hub.test/?c=old', null), '/')
  assert.equal(withConversationParam('http://hub.test/app/?x=1', null), '/app/?x=1')
})

test('the diff pane fills the workspace side panel', () => {
  const css = readFileSync(join(REPO_ROOT, 'apps/web/src/styles/chat-workspace.css'), 'utf8')
  const rule = /([^{}]*)\{([^{}]*)\}/g
  const fills = [...css.matchAll(rule)].some(
    ([, selector, body]) =>
      selector!.includes('.workspace-sidepanel-body > .git-diff-pane') &&
      /(^|\s)width:\s*100%/.test(body!) &&
      /max-width:\s*none/.test(body!),
  )
  assert.ok(fills, 'the 55% cap on .git-diff-pane must be lifted inside the side panel')
})

test('the line counts on a selected diff file use the button text color', () => {
  const css = readFileSync(join(REPO_ROOT, 'apps/web/src/styles/chat-workspace.css'), 'utf8')
  assert.match(css, /\.git-diff-file-btn\.primary \.git-diff-file-meta\s*\{[^}]*color:\s*inherit/)
})

test('a finished reply is replaced only once the hub has saved all of it', () => {
  const old = [
    { id: 'u0', role: 'user', content: 'hi' },
    { id: 'a0', role: 'assistant', content: 'an earlier and much longer reply' },
    { id: 'u1', role: 'user', content: 'go' },
  ]
  const localText = 'Before. After.'
  assert.equal(savedReplyArrived(old, localText), false)
  const first = { id: 'a1', role: 'assistant', content: 'Before. ' }
  assert.equal(savedReplyArrived([...old, first], localText), false)
  const second = { id: 'a2', role: 'assistant', content: 'After.' }
  assert.equal(savedReplyArrived([...old, first, second], localText), true)
  // A reply that only ran tools has no text to wait for, but its message must exist.
  const steps = { id: 'a3', role: 'assistant', content: '' }
  assert.equal(savedReplyArrived(old, ''), false)
  assert.equal(savedReplyArrived([...old, steps], ''), true)
})

test('a finished reply is not shown twice when the next prompt has already started', () => {
  const next = [
    { id: 'u1', role: 'user', content: 'go' },
    { id: 'a1', role: 'assistant', content: 'Done.' },
    { id: 'u2', role: 'user', content: 'go' },
  ]
  assert.equal(savedReplyArrived(next, 'Done.', 'u1'), true)
  assert.equal(savedReplyArrived(next, 'Done.', 'u2'), false)
})

test('the saved part of a reply that is still running is left out', () => {
  const before = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'go' },
  ]
  const saved = [
    { role: 'assistant', content: 'Before. ' },
    { role: 'system', content: 'The conversation was compacted.' },
  ]
  assert.deepEqual(withoutLastReply([...before, ...saved]), before)
  assert.deepEqual(withoutLastReply(before), before)
  assert.deepEqual(withoutLastReply([]), [])
})

test('a prompt the hub refused goes back in the message box', () => {
  assert.equal(restoredDraft('go', ''), 'go')
  assert.equal(restoredDraft('go', 'and then'), 'go\n\nand then')
  assert.equal(restoredDraft('', 'and then'), 'and then')
})

test('history that loads after the first message was sent does not hide it', () => {
  const sent = { id: 'local-user-1', role: 'user', content: 'hello' }
  const older = { id: 'm1', role: 'user', content: 'hello' }
  const answer = { id: 'm2', role: 'assistant', content: 'hi' }
  assert.deepEqual(withUnsavedPrompt([], [sent]), [sent])
  assert.deepEqual(withUnsavedPrompt([older, answer], [sent]), [older, answer, sent])
  // The hub already saved it: show it once.
  assert.deepEqual(withUnsavedPrompt([older], [sent]), [older])
  assert.deepEqual(withUnsavedPrompt([older, answer], []), [older, answer])
})

test('a quoted selection is added to the draft as a markdown quote with room to answer', () => {
  assert.equal(quoteIntoDraft('', ' one\n\ntwo '), '> one\n>\n> two\n\n')
  assert.equal(quoteIntoDraft('About this:\n', 'one'), 'About this:\n\n> one\n\n')
  assert.equal(quoteIntoDraft('typed', '  '), 'typed')
})

test('Up and Down in an empty box walk back through earlier prompts', () => {
  const history = ['first', 'second']
  const press = (at: number | null, draft: string, key: string, caretAtEnd = true) =>
    recallPrompt({ history, at, draft, key, caretAtEnd })

  assert.deepEqual(press(null, '', 'ArrowUp'), { at: 1, text: 'second' })
  assert.deepEqual(press(1, 'second', 'ArrowUp'), { at: 0, text: 'first' })
  assert.deepEqual(press(0, 'first', 'ArrowUp'), { at: 0, text: 'first' })
  assert.deepEqual(press(0, 'first', 'ArrowDown'), { at: 1, text: 'second' })
  assert.deepEqual(press(1, 'second', 'ArrowDown'), { at: null, text: '' })
  // An emptied box starts again from the newest prompt.
  assert.deepEqual(press(0, '', 'ArrowUp'), { at: 1, text: 'second' })
  // Typed text, an edited recall and a moved caret keep the normal arrow keys.
  assert.equal(press(null, 'typed', 'ArrowUp'), null)
  assert.equal(press(1, 'second, edited', 'ArrowUp'), null)
  assert.equal(press(1, 'second', 'ArrowUp', false), null)
  assert.equal(press(null, '', 'ArrowDown'), null)
  assert.equal(recallPrompt({ history: [], at: null, draft: '', key: 'ArrowUp', caretAtEnd: true }), null)
})

test('editing an earlier message says that files are not restored', () => {
  const chat = readFileSync(join(REPO_ROOT, 'apps/web/src/components/Chat.tsx'), 'utf8')
  assert.match(chat, /Files changed by earlier replies are not restored/)
})

test('condensed right workspace panel keeps Changes, Terminal, Files, Browser primary and labels More accurately', () => {
  for (const primary of ['diff', 'terminal', 'files', 'browser'] as const) {
    assert.equal(isWorkspaceMoreTab(primary), false)
    assert.equal(workspaceMoreLabel(primary, 0), 'More')
    assert.equal(workspaceMoreLabel(primary, 3), 'More')
  }
  assert.equal(isWorkspaceMoreTab('overview'), true)
  assert.equal(isWorkspaceMoreTab('side-chat'), true)
  assert.equal(isWorkspaceMoreTab('desktop'), true)
  assert.equal(isWorkspaceMoreTab('artifacts'), true)
  assert.equal(workspaceMoreLabel('overview', 0), 'Overview')
  assert.equal(workspaceMoreLabel('side-chat', 0), 'Side chat')
  assert.equal(workspaceMoreLabel('desktop', 0), 'Desktop')
  assert.equal(workspaceMoreLabel('artifacts', 0), 'Artifacts')
  assert.equal(workspaceMoreLabel('artifacts', 2), 'Artifacts (2)')
})

test('Account is folded into Settings tabs instead of a separate standalone pane', () => {
  const settings = readFileSync(join(REPO_ROOT, 'apps/web/src/components/Settings.tsx'), 'utf8')
  const app = readFileSync(join(REPO_ROOT, 'apps/web/src/App.tsx'), 'utf8')
  assert.match(settings, /export type SettingsTab\s*=[^;\n]*'account'/)
  assert.match(settings, /<AccountPanel\b/)
  assert.doesNotMatch(app, /pane === 'account'/)
})

test('app keyboard shortcuts match Cmd/Ctrl+Shift+N, B, ., and , without hijacking inputs, overlays, or terminals', () => {
  const base = {
    mod: true,
    shift: false,
    alt: false,
    repeat: false,
    typing: false,
    overlayOpen: false,
  }
  assert.equal(appShortcut({ ...base, key: 'N', shift: true }), 'new-conversation')
  assert.equal(appShortcut({ ...base, key: 'n', shift: true }), 'new-conversation')
  assert.equal(appShortcut({ ...base, key: 'n', shift: false }), null)
  assert.equal(appShortcut({ ...base, key: 'b' }), 'toggle-sidebar')
  assert.equal(appShortcut({ ...base, key: 'B' }), 'toggle-sidebar')
  assert.equal(appShortcut({ ...base, key: 'B', shift: true }), null)
  assert.equal(appShortcut({ ...base, key: '.' }), 'toggle-workspace')
  assert.equal(appShortcut({ ...base, key: '.', shift: true }), null)
  assert.equal(appShortcut({ ...base, key: ',' }), 'open-settings')
  assert.equal(appShortcut({ ...base, key: ',', shift: true }), null)

  // Blocked by missing modifier, alt, repeat, typing (input/terminal), or open overlay.
  assert.equal(appShortcut({ ...base, mod: false, key: 'b' }), null)
  assert.equal(appShortcut({ ...base, alt: true, key: 'b' }), null)
  assert.equal(appShortcut({ ...base, repeat: true, key: 'b' }), null)
  assert.equal(appShortcut({ ...base, typing: true, key: 'b' }), null)
  assert.equal(appShortcut({ ...base, typing: true, key: 'N', shift: true }), null)
  assert.equal(appShortcut({ ...base, typing: true, key: '.' }), null)
  assert.equal(appShortcut({ ...base, typing: true, key: ',' }), null)
  assert.equal(appShortcut({ ...base, overlayOpen: true, key: 'b' }), null)
  assert.equal(appShortcut({ ...base, overlayOpen: true, key: ',' }), null)
})

test('popout conversation ID validation accepts UUIDs/alphanumeric-hyphen and rejects traversal/injection', () => {
  assert.equal(isValidPopoutConversationId('550e8400-e29b-41d4-a716-446655440000'), true)
  assert.equal(isValidPopoutConversationId('conv-42'), true)
  assert.equal(isValidPopoutConversationId('A1b2C3'), true)
  for (const bad of [
    '',
    ' ',
    '-leading-hyphen',
    '../etc/passwd',
    'conv/1',
    'conv\\1',
    'conv?popout=0',
    'conv&x=1',
    'conv#frag',
    'conv%2f1',
    'conv with space',
    'conv_underscore',
    'a'.repeat(129),
  ]) {
    assert.equal(isValidPopoutConversationId(bad), false, `expected ${JSON.stringify(bad)} to be rejected`)
  }
})

test('popout URL helpers detect popout=1, build safe popout URLs, and strip popout cleanly', () => {
  assert.equal(isPopoutSearch('?c=conv-1&popout=1'), true)
  assert.equal(isPopoutSearch('?popout=1'), true)
  assert.equal(isPopoutSearch('?c=conv-1&popout=0'), false)
  assert.equal(isPopoutSearch('?c=conv-1'), false)

  assert.equal(popoutConversationUrl('conv-1'), '/?c=conv-1&popout=1')
  assert.equal(popoutConversationUrl('../evil'), null)

  assert.equal(withConversationParam('http://hub.test/?c=conv-1&popout=1', 'conv-2'), '/?c=conv-2&popout=1')
  assert.equal(withoutPopoutParam('http://hub.test/?c=conv-1&popout=1'), '/?c=conv-1')
  assert.equal(withoutPopoutParam('http://hub.test/?popout=1', 'conv-9'), '/?c=conv-9')
  assert.equal(withoutPopoutParam('http://hub.test/?popout=1&x=2#top', null), '/?x=2#top')
})
