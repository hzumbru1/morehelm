import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  countReadyDevices,
  deviceStatusDotState,
  dotToStatusDotState,
} from '../apps/web/src/device-state.ts'
import {
  NEW_CHAT_STARTERS,
  STOP_LANDED_CLICK_GUARD_MS,
  VISIBLE_QUEUE_LIMIT,
  chatStatusToDot,
  conversationBrandKey,
  extractAutoSavedMemoriesFromEvent,
  formatElapsedMs,
  isStopClickGuarded,
  listDraftChatIds,
  partitionQueueItems,
  readFavoriteModels,
  reorderQueueItems,
  resolveAtMentionVisual,
  resolveFileIcon,
  resolveProjectStatusDot,
  resolveSlashIcon,
  shouldAutoExpandWorkGroup,
  shouldRecedeThreadRow,
  toggleFavoriteModel,
  translateDeviceOfflineError,
} from '../apps/web/src/ux-wave2.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function fakeStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
    clear: () => map.clear(),
  }
}

test('canonical device status maps consistently to StatusDot states across sidebar, topbar, and composer', () => {
  assert.equal(dotToStatusDotState('online'), 'ready')
  assert.equal(dotToStatusDotState('offline'), 'offline')
  assert.equal(dotToStatusDotState('unknown'), 'waiting')
  assert.equal(dotToStatusDotState('working'), 'working')
  assert.equal(dotToStatusDotState('other'), 'idle')

  const offlineHealth = {
    agentAvailable: false,
    reachable: false,
    error: 'open-terminal is unreachable: connect ECONNREFUSED 127.0.0.1:61235',
  }
  assert.equal(
    deviceStatusDotState({ kind: 'open-terminal', status: 'unknown' }, offlineHealth),
    'offline',
  )
  assert.equal(
    deviceStatusDotState(
      { kind: 'open-terminal', status: 'online' },
      { agentAvailable: true, reachable: true },
    ),
    'ready',
  )
  assert.equal(
    deviceStatusDotState(
      { kind: 'open-terminal', status: 'online' },
      { agentAvailable: false, reachable: true, error: 'agent "opencode" is not installed' },
    ),
    'waiting',
  )
  assert.equal(
    deviceStatusDotState({
      kind: 'open-terminal',
      status: 'online',
      disconnectedAt: '2026-01-01T00:00:00Z',
    }),
    'offline',
  )
})

test('countReadyDevices computes live ready/total counts and flags issues for sidebar Settings dot', () => {
  const devices = [
    { id: 'd1', kind: 'open-terminal' as const, status: 'online' as const },
    { id: 'd2', kind: 'open-terminal' as const, status: 'offline' as const },
    { id: 'd3', kind: 'local' as const, status: 'online' as const },
  ]
  const summary = countReadyDevices(devices, {
    d1: { agentAvailable: true, reachable: true },
    d2: { agentAvailable: false, reachable: false, error: 'connect ECONNREFUSED' },
  })
  assert.deepEqual(summary, { ready: 2, total: 3, hasIssues: true })

  const allGood = countReadyDevices([devices[0]!, devices[2]!], {
    d1: { agentAvailable: true, reachable: true },
  })
  assert.deepEqual(allGood, { ready: 2, total: 2, hasIssues: false })
})

test('collapsed project folder rolls up single highest-priority status dot', () => {
  const chats = [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }]
  assert.equal(resolveProjectStatusDot(chats, {}), null)
  assert.equal(resolveProjectStatusDot(chats, { c2: 'unread' }), 'ready')
  assert.equal(resolveProjectStatusDot(chats, { c1: 'working', c2: 'unread' }), 'working')
  assert.equal(resolveProjectStatusDot(chats, { c1: 'working', c2: 'failed' }), 'offline')
  assert.equal(
    resolveProjectStatusDot(chats, { c1: 'failed', c2: 'waiting', c3: 'working' }),
    'waiting',
  )
})

test('sidebar thread recession and status dot labels stay calm and scannable', () => {
  assert.equal(shouldRecedeThreadRow({ selected: false, status: undefined, hasDraft: false }), true)
  assert.equal(shouldRecedeThreadRow({ selected: true, status: undefined, hasDraft: false }), false)
  assert.equal(shouldRecedeThreadRow({ selected: false, status: 'unread', hasDraft: false }), false)
  assert.equal(shouldRecedeThreadRow({ selected: false, status: undefined, hasDraft: true }), false)

  assert.equal(chatStatusToDot('waiting').state, 'waiting')
  assert.equal(chatStatusToDot('waiting').label, 'Approval needed')
  assert.equal(chatStatusToDot('failed').state, 'offline')
  assert.equal(chatStatusToDot('failed').label, 'Run failed')
  assert.equal(chatStatusToDot('working').state, 'working')
  assert.equal(chatStatusToDot('unread').state, 'ready')

  assert.equal(conversationBrandKey({ harness: 'claude', model: undefined }), 'claude')
  assert.equal(conversationBrandKey({ harness: 'opencode', model: 'anthropic/claude-sonnet-4' }), 'anthropic/claude-sonnet-4')
  assert.equal(conversationBrandKey({ harness: 'opencode', model: 'ollama/qwen2.5' }), 'ollama/qwen2.5')
})

test('listDraftChatIds finds unsent drafts per user and ignores empty or new-chat entries', () => {
  const store = fakeStorage()
  store.setItem('morehelm.draft.u1.conv-1', JSON.stringify({ text: 'unfinished', attachments: [] }))
  store.setItem('morehelm.draft.u1.conv-2', JSON.stringify({ text: '   ', attachments: [] }))
  store.setItem('morehelm.draft.u1.new', JSON.stringify({ text: 'new chat draft', attachments: [] }))
  store.setItem('morehelm.draft.u2.conv-3', JSON.stringify({ text: 'other user', attachments: [] }))
  store.setItem('morehelm.draft.u1.conv-4', JSON.stringify({ text: '', attachments: [{ id: 'a1' }] }))

  const drafts = listDraftChatIds('u1', store)
  assert.deepEqual([...drafts].sort(), ['conv-1', 'conv-4'])
})

test('model favorites persist cleanly in localStorage with toggle semantics', () => {
  const store = fakeStorage()
  assert.deepEqual(readFavoriteModels(store), [])
  const after1 = toggleFavoriteModel('anthropic/claude-sonnet-4', [], store)
  assert.deepEqual(after1, ['anthropic/claude-sonnet-4'])
  const after2 = toggleFavoriteModel('openai/gpt-5', after1, store)
  assert.deepEqual(after2, ['anthropic/claude-sonnet-4', 'openai/gpt-5'])
  assert.deepEqual(readFavoriteModels(store), ['anthropic/claude-sonnet-4', 'openai/gpt-5'])
  const after3 = toggleFavoriteModel('anthropic/claude-sonnet-4', after2, store)
  assert.deepEqual(after3, ['openai/gpt-5'])
})

test('queue/steer helpers enforce 500ms post-Stop click guard, 3-item visibility cap, and safe reordering', () => {
  assert.equal(STOP_LANDED_CLICK_GUARD_MS, 500)
  assert.equal(isStopClickGuarded(null, 1000), false)
  assert.equal(isStopClickGuarded(1000, 1200), true)
  assert.equal(isStopClickGuarded(1000, 1499), true)
  assert.equal(isStopClickGuarded(1000, 1500), false)

  const items = [
    { id: 'q1', status: 'queued' },
    { id: 'q2', status: 'queued' },
    { id: 'q3', status: 'queued' },
    { id: 'q4', status: 'paused' },
  ]
  assert.equal(VISIBLE_QUEUE_LIMIT, 3)
  const collapsed = partitionQueueItems(items, false)
  assert.equal(collapsed.visible.length, 3)
  assert.equal(collapsed.hiddenCount, 1)
  const expanded = partitionQueueItems(items, true)
  assert.equal(expanded.visible.length, 4)
  assert.equal(expanded.hiddenCount, 0)

  assert.deepEqual(
    reorderQueueItems(items, 'q2', 'up').map((x) => x.id),
    ['q2', 'q1', 'q3', 'q4'],
  )
  assert.deepEqual(
    reorderQueueItems(items, 'q1', 'up').map((x) => x.id),
    ['q1', 'q2', 'q3', 'q4'],
  )
  assert.deepEqual(
    reorderQueueItems(items, 'q3', 'down').map((x) => x.id),
    ['q1', 'q2', 'q4', 'q3'],
  )
})

test('work logs auto-expand failed or interrupted groups and format tabular elapsed durations', () => {
  assert.equal(
    shouldAutoExpandWorkGroup({
      steps: [{ type: 'tool', id: '1', name: 'bash', args: { command: 'npm test' }, ok: true }],
    }),
    false,
  )
  assert.equal(
    shouldAutoExpandWorkGroup({
      steps: [{ type: 'tool', id: '1', name: 'bash', args: { command: 'npm test' }, ok: false }],
    }),
    true,
  )
  assert.equal(
    shouldAutoExpandWorkGroup({
      steps: [
        {
          type: 'tool',
          id: '1',
          name: 'bash',
          args: { command: 'npm test' },
          ok: true,
          result: { exitCode: 1, output: 'boom' },
        },
      ],
    }),
    true,
  )
  // Interrupted tool (no ok result once the run is no longer live)
  assert.equal(
    shouldAutoExpandWorkGroup({
      steps: [{ type: 'tool', id: '1', name: 'bash', args: { command: 'npm test' } }],
    }),
    true,
  )
  // While still live-running, an unfinished tool is active rather than interrupted
  assert.equal(
    shouldAutoExpandWorkGroup(
      { steps: [{ type: 'tool', id: '1', name: 'bash', args: { command: 'npm test' } }] },
      'running',
    ),
    false,
  )

  assert.equal(formatElapsedMs(350), '0.4s')
  assert.equal(formatElapsedMs(2400), '2.4s')
  assert.equal(formatElapsedMs(72_000), '1m 12s')
})

test('raw ECONNREFUSED and unreachable errors translate into friendly offline messaging', () => {
  const translated = translateDeviceOfflineError(
    'open-terminal is unreachable: connect ECONNREFUSED 127.0.0.1:61235',
    'Build Box 01',
  )
  assert.ok(translated)
  assert.equal(translated.isOffline, true)
  assert.match(translated.friendly, /Build Box 01 is offline/)
  assert.doesNotMatch(translated.friendly, /ECONNREFUSED|127\.0\.0\.1/)

  assert.equal(translateDeviceOfflineError('Invalid branch name', 'Build Box 01'), null)
})

test('autocomplete visuals map slash items, @mentions, and file names to offline icons', () => {
  assert.equal(
    resolveSlashIcon({ kind: 'prompt', key: 'p1', trigger: 'review', badge: 'Prompt', prompt: {} as never }),
    'sparkles',
  )
  assert.equal(
    resolveSlashIcon({ kind: 'skill', key: 's1', slug: 'tdd', trigger: 'tdd', badge: 'Skill' }),
    'book-open',
  )
  assert.equal(
    resolveSlashIcon({ kind: 'plugin', key: 'pl1', slug: 'lint', trigger: 'lint', badge: 'Plugin' }),
    'package',
  )

  assert.deepEqual(
    resolveAtMentionVisual({ kind: 'connector', key: 'c1', slug: 'github', label: 'GitHub', badge: 'App' }),
    { kind: 'brand', name: 'github' },
  )
  assert.deepEqual(
    resolveAtMentionVisual({ kind: 'mcp', key: 'm1', slug: 'playwright', label: 'Playwright', badge: 'MCP' }),
    { kind: 'brand', name: 'playwright' },
  )
  assert.deepEqual(
    resolveAtMentionVisual({ kind: 'skill', key: 's1', slug: 'audit', label: 'Audit', badge: 'Skill' }),
    { kind: 'icon', name: 'sparkles' },
  )
  assert.equal(resolveFileIcon('src/index.ts'), 'file-text')
  assert.equal(resolveFileIcon('scripts/build.sh'), 'terminal')
  assert.equal(resolveFileIcon('docs/'), 'folder')
  assert.equal(NEW_CHAT_STARTERS.length, 3)

  assert.deepEqual(
    extractAutoSavedMemoriesFromEvent({
      type: 'memory.saved',
      memories: [
        { id: 'mem-1', content: 'Prefers pnpm over npm', category: 'preference', enabled: true },
        { id: 'mem-pending', content: 'Needs manual approval', category: 'fact', enabled: false },
        { id: 'mem-1', content: 'Prefers pnpm over npm', category: 'preference', enabled: true },
        { id: '', content: 'invalid', enabled: true },
      ],
    }),
    [{ id: 'mem-1', content: 'Prefers pnpm over npm', category: 'preference' }],
  )
  assert.deepEqual(
    extractAutoSavedMemoriesFromEvent({
      savedMemories: [{ id: 'mem-2', content: 'Timezone is UTC', enabled: true, updated: true }],
    }),
    [{ id: 'mem-2', content: 'Timezone is UTC', updated: true }],
  )
})

test('Wave 2 layout contracts: non-truncating Mode chip and bounded work-log body', () => {
  const css = readFileSync(join(REPO_ROOT, 'apps/web/src/styles/chat-workspace.css'), 'utf8')
  assert.match(
    css,
    /\.composer-mode-chip\s*\{[^}]*flex:\s*none/,
    'Mode chip must declare flex: none so Ask first never truncates to As...',
  )
  assert.match(
    css,
    /\.step-line-body\s*\{[^}]*max-height:\s*min\(18rem,\s*48dvh\)/,
    'Expanded tool-call work logs must cap max-height at min(18rem, 48dvh)',
  )
})
