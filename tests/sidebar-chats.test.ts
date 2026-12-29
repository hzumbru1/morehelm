import test from 'node:test'
import assert from 'node:assert/strict'
import { groupSidebarChats } from '../apps/web/src/sidebar-chats.ts'
import { sidebarComputerSummary } from '../apps/web/src/device-state.ts'

const chat = (id: string, extra: object = {}) =>
  ({ id, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...extra }) as never
const ids = (list: { id: string }[] | undefined) => list?.map((c) => c.id)

test('sidebar chats: every chat stays reachable, and only loose chats go under Chats', () => {
  const groups = groupSidebarChats(
    [
      chat('loose'),
      chat('in-project', { projectId: 'p1' }),
      chat('hidden-project', { projectId: 'gone' }),
      chat('starred-old', { pinnedAt: '2026-01-02T00:00:00Z' }),
      chat('starred-in-project', { projectId: 'p1', pinnedAt: '2026-01-03T00:00:00Z' }),
    ],
    [{ id: 'p1' }, { id: 'empty' }] as never,
  )
  assert.deepEqual(ids(groups.needsYou), [])
  assert.deepEqual(ids(groups.chats), ['loose', 'hidden-project'])
  assert.deepEqual(ids(groups.byProject.get('p1')), ['in-project', 'starred-in-project'])
  assert.deepEqual(ids(groups.byProject.get('empty')), [])
  assert.deepEqual(ids(groups.starred), ['starred-in-project', 'starred-old'])
})

test('sidebar chats: waiting and failed chats are pinned in Needs you and deduped from lower sections', () => {
  const groups = groupSidebarChats(
    [
      chat('waiting-loose', { updatedAt: '2026-01-02T00:00:00Z' }),
      chat('waiting-newer', { projectId: 'p1', pinnedAt: '2026-01-02T00:00:00Z', updatedAt: '2026-01-04T00:00:00Z' }),
      chat('failed-starred', { pinnedAt: '2026-01-03T00:00:00Z', updatedAt: '2026-01-05T00:00:00Z' }),
      chat('working-loose', { updatedAt: '2026-01-04T00:00:00Z' }),
      chat('unread-project', { projectId: 'p1', updatedAt: '2026-01-04T00:00:00Z' }),
      chat('normal-starred', { pinnedAt: '2026-01-01T00:00:00Z' }),
    ],
    [{ id: 'p1' }] as never,
    {
      'waiting-loose': 'waiting',
      'waiting-newer': 'waiting',
      'failed-starred': 'failed',
      'working-loose': 'working',
      'unread-project': 'unread',
    },
  )
  assert.deepEqual(ids(groups.needsYou), ['waiting-newer', 'waiting-loose', 'failed-starred'])
  assert.deepEqual(ids(groups.starred), ['normal-starred'])
  assert.deepEqual(ids(groups.byProject.get('p1')), ['unread-project'])
  assert.deepEqual(ids(groups.chats), ['working-loose'])
})

test('sidebar computer summary maps plain-word states and click targets', () => {
  const base = { kind: 'open-terminal', status: 'online' } as const
  assert.deepEqual(
    sidebarComputerSummary({ kind: 'local', status: 'online' }, undefined, true),
    { dot: 'online', label: 'Ready', clickAction: 'chat' },
  )
  assert.deepEqual(
    sidebarComputerSummary(base, { agentAvailable: true, reachable: true }, true),
    { dot: 'online', label: 'Ready', clickAction: 'chat' },
  )
  assert.deepEqual(
    sidebarComputerSummary(base, undefined, true),
    { dot: 'online', label: 'Online', clickAction: 'chat' },
  )
  assert.deepEqual(
    sidebarComputerSummary({ ...base, accessLevel: 'read' }, undefined, false),
    { dot: 'online', label: 'Online', clickAction: 'devices' },
  )
  assert.deepEqual(
    sidebarComputerSummary({ ...base, status: 'offline' }, undefined, true),
    { dot: 'offline', label: 'Offline', clickAction: 'devices' },
  )
  assert.deepEqual(
    sidebarComputerSummary({ ...base, disconnectedAt: '2026-01-01T00:00:00Z' }, undefined, false),
    { dot: 'offline', label: 'Disconnected', clickAction: 'devices' },
  )
  assert.deepEqual(
    sidebarComputerSummary(
      base,
      { agentAvailable: false, reachable: true, error: 'agent "opencode" is not installed on this device' },
      true,
    ),
    { dot: 'unknown', label: 'Setup needed', clickAction: 'devices' },
  )
  assert.deepEqual(
    sidebarComputerSummary(
      base,
      { agentAvailable: false, reachable: false, error: 'open-terminal rejected the device token (HTTP 401)' },
      true,
    ),
    { dot: 'unknown', label: 'Token needed', clickAction: 'devices' },
  )
  assert.deepEqual(
    sidebarComputerSummary(
      base,
      { agentAvailable: false, reachable: true, error: 'No models are available' },
      true,
    ),
    { dot: 'unknown', label: 'No models', clickAction: 'devices' },
  )
})
