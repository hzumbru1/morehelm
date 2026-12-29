import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  appendSideChatToComposer,
  buildSideChatSessionInput,
  createSideChatLifecycle,
} from '../apps/web/src/side-chat.ts'

test('buildSideChatSessionInput targets active conversation device, harness, model, cwd and defaults to plan mode', () => {
  const input = buildSideChatSessionInput({
    id: 'conv-1',
    deviceId: 'dev-1',
    harness: 'opencode',
    model: 'openai/gpt-5',
    cwd: '/workspace/demo',
    title: 'Fix auth retries',
  })
  assert.deepEqual(input, {
    deviceId: 'dev-1',
    harness: 'opencode',
    model: 'openai/gpt-5',
    cwd: '/workspace/demo',
    planMode: true,
    title: 'Side chat: Fix auth retries',
  })

  const askMode = buildSideChatSessionInput(
    {
      id: 'conv-2',
      deviceId: 'dev-2',
      harness: 'claude',
      title: '   ',
    },
    { planMode: false },
  )
  assert.deepEqual(askMode, {
    deviceId: 'dev-2',
    harness: 'claude',
    planMode: false,
    title: 'Side chat',
  })
})

test('appendSideChatToComposer inserts clean side reply into empty or non-empty main draft', () => {
  assert.equal(appendSideChatToComposer('', 'Check `auth.ts` line 42.'), 'Check `auth.ts` line 42.')
  assert.equal(
    appendSideChatToComposer('Draft prompt  \n', 'Side note here.'),
    'Draft prompt\n\nSide note here.',
  )
  assert.equal(appendSideChatToComposer('Keep this', '   \n  '), 'Keep this')
  // Strips hidden fences/tags so internal blocks never copy into the composer.
  assert.equal(
    appendSideChatToComposer(
      '',
      'Use exponential backoff.\n\n```memory\n- prefers retries\n```\n<morehelm-next-prompts>\nTest it\n</morehelm-next-prompts>',
    ),
    'Use exponential backoff.',
  )
})

test('createSideChatLifecycle creates lazily, reuses session, resets cleanly, and disposes on unmount', async () => {
  let nextSeq = 1
  const created: string[] = []
  const closed: string[] = []
  const lifecycle = createSideChatLifecycle({
    create: async () => {
      const id = `eph_${nextSeq++}`
      created.push(id)
      return {
        id,
        orgId: 'org-1',
        userId: 'user-1',
        deviceId: 'dev-1',
        harness: 'mock',
        title: 'Side chat',
        ephemeral: true,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }
    },
    close: async (id) => {
      closed.push(id)
    },
  })

  assert.equal(lifecycle.currentId(), null)
  const first = await lifecycle.ensureSession({ deviceId: 'dev-1', harness: 'mock', planMode: true })
  const again = await lifecycle.ensureSession({ deviceId: 'dev-1', harness: 'mock', planMode: true })
  assert.equal(first.id, 'eph_1')
  assert.equal(again.id, 'eph_1')
  assert.deepEqual(created, ['eph_1'])

  await lifecycle.reset()
  assert.equal(lifecycle.currentId(), null)
  assert.deepEqual(closed, ['eph_1'])

  const second = await lifecycle.ensureSession({ deviceId: 'dev-1', harness: 'mock', planMode: true })
  assert.equal(second.id, 'eph_2')

  await lifecycle.dispose()
  assert.equal(lifecycle.currentId(), null)
  assert.deepEqual(closed, ['eph_1', 'eph_2'])
})

test('createSideChatLifecycle disposes a session if closed while creation is still in flight', async () => {
  let resolveCreate!: (value: {
    id: string
    orgId: string
    userId: string
    deviceId: string
    harness: 'mock'
    title: string
    ephemeral: true
    createdAt: string
    updatedAt: string
  }) => void
  const closed: string[] = []
  const lifecycle = createSideChatLifecycle({
    create: () =>
      new Promise((resolve) => {
        resolveCreate = resolve
      }),
    close: async (id) => {
      closed.push(id)
    },
  })

  const pending = lifecycle.ensureSession({ deviceId: 'dev-1', harness: 'mock', planMode: true })
  const disposePromise = lifecycle.dispose()
  resolveCreate({
    id: 'eph_in_flight',
    orgId: 'org-1',
    userId: 'user-1',
    deviceId: 'dev-1',
    harness: 'mock',
    title: 'Side chat',
    ephemeral: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })

  await assert.rejects(pending, /closed|disposed/i)
  await disposePromise
  assert.deepEqual(closed, ['eph_in_flight'])
})
