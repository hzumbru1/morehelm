import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Conversation, Device } from '@morehelm/shared'
import {
  SIDEBAR_FILTER_THRESHOLD,
  canArchiveConversation,
  canDeleteConversation,
  filterSidebarConversations,
  partitionBulkSelection,
} from '../apps/web/src/sidebar-chats.ts'
import {
  clampMatchIndex,
  extractSearchableText,
  findMatchesInThread,
  formatMatchCounter,
  stepMatchIndex,
} from '../apps/web/src/thread-find.ts'

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url))

function makeConversation(overrides: Partial<Conversation> & { id: string }): Conversation {
  return {
    orgId: 'org-1',
    userId: 'user-1',
    deviceId: 'dev-1',
    harness: 'claude-code',
    title: `Chat ${overrides.id}`,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

const DEVICES: Device[] = [
  {
    id: 'dev-1',
    orgId: 'org-1',
    name: 'Studio Mac',
    status: 'online',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  } as Device,
  {
    id: 'dev-2',
    orgId: 'org-1',
    name: 'Linux Build Box',
    status: 'online',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  } as Device,
]

/* ----------------------------------------------------- Sidebar filtering -- */

test('SIDEBAR_FILTER_THRESHOLD is 5', () => {
  assert.equal(SIDEBAR_FILTER_THRESHOLD, 5)
})

test('filterSidebarConversations matches title and device name case-insensitively without regex', () => {
  const chats = [
    makeConversation({ id: 'c1', title: 'Deploy API Gateway', deviceId: 'dev-1' }),
    makeConversation({ id: 'c2', title: 'Refactor [parser.*](foo)', deviceId: 'dev-2' }),
    makeConversation({ id: 'c3', title: 'Quarterly Metrics', deviceId: 'dev-1' }),
  ]

  // Empty / whitespace query returns all conversations
  assert.deepEqual(
    filterSidebarConversations(chats, DEVICES, '   ').map((c) => c.id),
    ['c1', 'c2', 'c3'],
  )

  // Title substring match (case-insensitive)
  assert.deepEqual(
    filterSidebarConversations(chats, DEVICES, 'gateway').map((c) => c.id),
    ['c1'],
  )

  // Device name substring match (case-insensitive)
  assert.deepEqual(
    filterSidebarConversations(chats, DEVICES, 'LINUX BUILD').map((c) => c.id),
    ['c2'],
  )

  // Regex metacharacters treated literally (zero ReDoS)
  assert.deepEqual(
    filterSidebarConversations(chats, DEVICES, '[parser.*]').map((c) => c.id),
    ['c2'],
  )

  // Missing device doesn't throw
  const orphan = [makeConversation({ id: 'c4', title: 'Orphan', deviceId: 'dev-missing' })]
  assert.deepEqual(filterSidebarConversations(orphan, DEVICES, 'mac'), [])
  assert.deepEqual(
    filterSidebarConversations(orphan, DEVICES, 'orphan').map((c) => c.id),
    ['c4'],
  )
})

/* ---------------------------------------------- Bulk selection permissions -- */

test('partitionBulkSelection respects creator-only archive and admin delete rules', () => {
  const ownActive = makeConversation({ id: 'own-active', userId: 'user-1' })
  const ownArchived = makeConversation({
    id: 'own-archived',
    userId: 'user-1',
    archivedAt: '2026-01-02T00:00:00Z',
  })
  const sharedOther = makeConversation({
    id: 'shared-other',
    userId: 'user-2',
    sharedWithMe: true,
  })
  const all = [ownActive, ownArchived, sharedOther]
  const selectedIds = new Set(['own-active', 'own-archived', 'shared-other', 'stale-id'])

  assert.equal(canArchiveConversation(ownActive, 'user-1'), true)
  assert.equal(canArchiveConversation(ownArchived, 'user-1'), false)
  assert.equal(canArchiveConversation(sharedOther, 'user-1'), false)

  assert.equal(canDeleteConversation(sharedOther, 'user-1', false), false)
  assert.equal(canDeleteConversation(sharedOther, 'user-1', true), true)

  const memberResult = partitionBulkSelection(all, selectedIds, 'user-1', false)
  assert.deepEqual(
    memberResult.selected.map((c) => c.id),
    ['own-active', 'own-archived', 'shared-other'],
  )
  assert.deepEqual(
    memberResult.archivable.map((c) => c.id),
    ['own-active'],
  )
  assert.deepEqual(
    memberResult.deletable.map((c) => c.id),
    ['own-active', 'own-archived'],
  )

  const adminResult = partitionBulkSelection(all, selectedIds, 'user-1', true)
  assert.deepEqual(
    adminResult.archivable.map((c) => c.id),
    ['own-active'],
  )
  assert.deepEqual(
    adminResult.deletable.map((c) => c.id),
    ['own-active', 'own-archived', 'shared-other'],
  )
})

/* --------------------------------------------------- Thread find (pure) -- */

test('findMatchesInThread finds case-insensitive non-overlapping matches across content and parts', () => {
  const messages = [
    { id: 'm1', content: 'Hello World, hello again!' },
    { id: 'm2', content: 'No hits here' },
    {
      id: 'm3',
      parts: [
        { type: 'text', text: 'Nested HELLO in parts' },
        { type: 'tool', text: 'hello' },
      ],
    },
  ]

  const result = findMatchesInThread(messages, '  hello  ')
  assert.equal(result.query, 'hello')
  assert.equal(result.matches.length, 4)
  assert.deepEqual(
    result.matches.map((m) => ({
      index: m.index,
      messageId: m.messageId,
      messageIndex: m.messageIndex,
      start: m.start,
      end: m.end,
    })),
    [
      { index: 0, messageId: 'm1', messageIndex: 0, start: 0, end: 5 },
      { index: 1, messageId: 'm1', messageIndex: 0, start: 13, end: 18 },
      { index: 2, messageId: 'm3', messageIndex: 2, start: 7, end: 12 },
      { index: 3, messageId: 'm3', messageIndex: 2, start: 22, end: 27 },
    ],
  )
  assert.equal(result.matchesByMessage.m1?.length, 2)
  assert.equal(result.matchesByMessage.m2, undefined)
  assert.equal(result.matchesByMessage.m3?.length, 2)
})

test('findMatchesInThread handles empty queries, regex metacharacters, and maxMatches cap safely', () => {
  const messages = [
    { id: 'm1', content: 'aaaa (a+)+$ [test] (a+)+$' },
    { id: 'm2', content: 'a'.repeat(500) },
  ]

  assert.deepEqual(findMatchesInThread(messages, '   '), {
    query: '',
    matches: [],
    matchesByMessage: {},
  })

  // Literal regex-like string matches without compiling RegExp (zero ReDoS)
  const literal = findMatchesInThread(messages, '(a+)+$')
  assert.equal(literal.matches.length, 2)

  // Non-overlapping match stepping ("aa" in "aaaa" -> 2 matches, not 3)
  const nonOverlap = findMatchesInThread([{ id: 'x', content: 'aaaa' }], 'aa')
  assert.equal(nonOverlap.matches.length, 2)

  // Respects maxMatches cap
  const capped = findMatchesInThread(messages, 'a', 10)
  assert.equal(capped.matches.length, 10)

  // extractSearchableText returns empty for blank messages
  assert.equal(extractSearchableText({ id: 'empty' }), '')
})

test('stepMatchIndex, clampMatchIndex, and formatMatchCounter wrap cleanly', () => {
  assert.equal(stepMatchIndex(0, 0, 1), -1)
  assert.equal(stepMatchIndex(0, 0, -1), -1)
  assert.equal(stepMatchIndex(-1, 3, 1), 0)
  assert.equal(stepMatchIndex(-1, 3, -1), 2)
  assert.equal(stepMatchIndex(0, 3, 1), 1)
  assert.equal(stepMatchIndex(2, 3, 1), 0)
  assert.equal(stepMatchIndex(0, 3, -1), 2)
  assert.equal(stepMatchIndex(1, 3, -1), 0)

  assert.equal(clampMatchIndex(5, 3), 2)
  assert.equal(clampMatchIndex(-2, 3), 0)
  assert.equal(clampMatchIndex(0, 0), -1)

  assert.equal(formatMatchCounter(0, 0, false), '')
  assert.equal(formatMatchCounter(-1, 0, true), '0 / 0')
  assert.equal(formatMatchCounter(0, 5, true), '1 / 5')
  assert.equal(formatMatchCounter(4, 5, true), '5 / 5')
})

/* ------------------------------------------- UI & Hygiene contract checks -- */

test('ThreadFindBar composes only src/ui primitives and thread-find.ts contains zero RegExp', () => {
  const findHelperSrc = readFileSync(join(PROJECT_ROOT, 'apps/web/src/thread-find.ts'), 'utf8')
  assert.doesNotMatch(findHelperSrc, /\bnew\s+RegExp\b/, 'thread-find.ts must not use RegExp')

  const findBarSrc = readFileSync(
    join(PROJECT_ROOT, 'apps/web/src/components/ThreadFindBar.tsx'),
    'utf8',
  )
  assert.match(findBarSrc, /from '\.\.\/ui\/index\.js'/)
  assert.match(findBarSrc, /\bInput\b/)
  assert.match(findBarSrc, /\bButton\b/)
  assert.match(findBarSrc, /\bButtonGroup\b/)
  assert.match(findBarSrc, /\bIcon\b/)
  assert.doesNotMatch(findBarSrc, /<input\b/, 'ThreadFindBar must use ui/Input, not raw <input>')
  assert.doesNotMatch(findBarSrc, /<button\b/, 'ThreadFindBar must use ui/Button, not raw <button>')
})

test('ConversationList keeps bulk callbacks optional and gates bulk delete with ui/Dialog', () => {
  const convListSrc = readFileSync(
    join(PROJECT_ROOT, 'apps/web/src/components/ConversationList.tsx'),
    'utf8',
  )
  const bulkControlsSrc = readFileSync(
    join(PROJECT_ROOT, 'apps/web/src/components/ConversationBulkControls.tsx'),
    'utf8',
  )
  assert.match(convListSrc, /onBulkArchive\?:/)
  assert.match(convListSrc, /onBulkDelete\?:/)
  assert.match(convListSrc, /ConversationBulkDeleteDialog/)
  assert.match(convListSrc, /ConversationFilterBar/)
  assert.match(bulkControlsSrc, /ariaLabel="Confirm bulk conversation deletion"/)
  assert.match(bulkControlsSrc, /dismissible=\{!busy\}/)
  assert.match(bulkControlsSrc, /<Input\b[\s\S]*aria-label="Filter conversations"/)
})
