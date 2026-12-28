import { test } from 'node:test'
import assert from 'node:assert/strict'
import { clearDrafts, loadDraft, saveDraft } from '../apps/web/src/drafts.ts'
import { chatStatuses } from '../apps/web/src/chat-status.ts'
import { LARGE_PASTE_CHARS, attachmentContextWarning, pastedTextFile } from '../apps/web/src/large-paste.ts'

function fakeStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() { return map.size },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
    clear: () => map.clear(),
  }
}

const file = { id: 'a1', filename: 'n.txt', mimeType: 'text/plain', sizeBytes: 3, createdAt: '2026-01-01' }

test('a draft is kept per person and chat, and goes once empty', () => {
  const store = fakeStorage()
  saveDraft('u1', 'c1', { text: 'half a thought', attachments: [file] }, store)
  assert.deepEqual(loadDraft('u1', 'c1', store), { text: 'half a thought', attachments: [file] })
  assert.equal(loadDraft('u2', 'c1', store).text, '')
  assert.equal(loadDraft('u1', 'c2', store).text, '')
  saveDraft('u1', 'c1', { text: '', attachments: [] }, store)
  assert.equal(store.length, 0)
})

test('signing out removes every draft and nothing else; a corrupt one reads as empty', () => {
  const store = fakeStorage()
  store.setItem('other', 'x')
  saveDraft('u1', 'c1', { text: 'a', attachments: [] }, store)
  saveDraft('u2', 'c2', { text: 'b', attachments: [] }, store)
  clearDrafts(store)
  assert.equal(store.length, 1)
  store.setItem('morehelm.draft.u1.c1', '{not json')
  assert.deepEqual(loadDraft('u1', 'c1', store), { text: '', attachments: [] })
})

const done = (conversationId: string, finishedAt: string, outcome = 'completed') => ({ conversationId, finishedAt, outcome })

test('a chat shows working, waiting, a new reply or a failure', () => {
  const feed = {
    live: [{ conversationId: 'w', status: 'running' }, { conversationId: 'p', status: 'waiting_approval' }],
    recent: [done('new', '2'), done('bad', '2', 'failed'), done('stopped', '2', 'cancelled'), done('open', '2'), done('old', '1')],
  }
  const { statuses, seen } = chatStatuses(feed, { old: '1' }, 'open')
  assert.deepEqual(statuses, { w: 'working', p: 'waiting', new: 'unread', bad: 'failed' })
  assert.equal(seen.open, '2')
  assert.equal(seen.old, '1')
})

test('only the newest run counts, and a first visit starts with everything read', () => {
  const feed = { live: [], recent: [done('a', '3'), done('a', '2', 'failed')] }
  assert.deepEqual(chatStatuses(feed, { a: '3' }, null).statuses, {})
  assert.deepEqual(chatStatuses(feed, null, null), { statuses: {}, seen: { a: '3' } })
})

test('only a very long paste becomes a file, with the text intact', async () => {
  assert.equal(pastedTextFile('short'), null)
  const long = 'é'.repeat(LARGE_PASTE_CHARS + 1)
  const made = pastedTextFile(long)!
  assert.match(made.name, /^pasted-text-\d+\.txt$/)
  assert.equal(made.type, 'text/plain')
  assert.equal(await made.text(), long)
})

test('warns when the files are large for the model, and not for pictures', () => {
  const text = (sizeBytes: number, mimeType = 'text/plain') => [{ mimeType, sizeBytes }]
  assert.match(attachmentContextWarning(text(40_000), 32_000) ?? '', /10k tokens.*32k/)
  assert.equal(attachmentContextWarning(text(4_000), 32_000), null)
  assert.equal(attachmentContextWarning(text(5_000_000, 'image/png'), 32_000), null)
  // Only the first 20,000 characters of a PDF are sent.
  assert.equal(attachmentContextWarning(text(5_000_000, 'application/pdf'), 32_000), null)
  assert.equal(attachmentContextWarning(text(40_000), undefined), null)
})
