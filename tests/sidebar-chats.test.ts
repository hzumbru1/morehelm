import test from 'node:test'
import assert from 'node:assert/strict'
import { groupSidebarChats } from '../apps/web/src/sidebar-chats.ts'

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
  assert.deepEqual(ids(groups.chats), ['loose', 'hidden-project'])
  assert.deepEqual(ids(groups.byProject.get('p1')), ['in-project', 'starred-in-project'])
  assert.deepEqual(ids(groups.byProject.get('empty')), [])
  assert.deepEqual(ids(groups.starred), ['starred-in-project', 'starred-old'])
})
