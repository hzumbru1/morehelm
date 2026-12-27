import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  composerSubmitAction,
  isNearBottom,
  shouldFollowOutput,
  savedReplyArrived,
  withUnsavedPrompt,
  withConversationParam,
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

test('submitting during a run is reported as busy instead of being dropped silently', () => {
  assert.equal(composerSubmitAction({ text: 'hi', attachmentCount: 0, running: false }), 'send')
  assert.equal(composerSubmitAction({ text: 'hi', attachmentCount: 0, running: true }), 'busy')
  assert.equal(composerSubmitAction({ text: '', attachmentCount: 1, running: true }), 'busy')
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
  const known = new Set(['u0', 'a0'])
  const old = [
    { id: 'u0', role: 'user', content: 'hi' },
    { id: 'a0', role: 'assistant', content: 'an earlier and much longer reply' },
    { id: 'u1', role: 'user', content: 'go' },
  ]
  const localText = 'Before. After.'
  assert.equal(savedReplyArrived({ loaded: old, known, localText }), false)
  const first = { id: 'a1', role: 'assistant', content: 'Before. ' }
  assert.equal(savedReplyArrived({ loaded: [...old, first], known, localText }), false)
  const second = { id: 'a2', role: 'assistant', content: 'After.' }
  assert.equal(savedReplyArrived({ loaded: [...old, first, second], known, localText }), true)
  // A reply that only ran tools has no text to wait for, but its message must exist.
  const steps = { id: 'a3', role: 'assistant', content: '' }
  assert.equal(savedReplyArrived({ loaded: old, known, localText: '' }), false)
  assert.equal(savedReplyArrived({ loaded: [...old, steps], known, localText: '' }), true)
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
