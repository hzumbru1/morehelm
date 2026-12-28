/**
 * A reply must not vanish when the hub stops under it: whatever had streamed
 * is kept, the transcript says it was cut off, and nothing is sent again
 * until the person asks to continue.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import type { ChatMessage, Conversation, Device } from '@morehelm/shared'
import { MockHarness } from '../src/acp/mock.js'
import type { Db } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { drainQueuedPrompts } from '../src/offline-queue.js'
import { RunRegistry } from '../src/runs.js'
import { createTestDb } from './helpers/db.js'

const PARTIAL = 'Half of the answer, and then'

/** Every prompt the harness was handed; each run streams PARTIAL and hangs. */
function hangingHarness(): string[] {
  const prompts: string[] = []
  const cancel = MockHarness.prototype.cancel
  const ends = new WeakMap<MockHarness, () => void>()
  vi.spyOn(MockHarness.prototype, 'cancel').mockImplementation(function (this: MockHarness) {
    cancel.call(this)
    ends.get(this)?.()
  })
  vi.spyOn(MockHarness.prototype, 'start').mockImplementation(function (this: MockHarness, input, emit) {
    Object.assign(this, { emit }) // so the real cancel() still ends the run
    prompts.push(input.text)
    emit({ type: 'message.delta', text: PARTIAL })
    return new Promise<void>((resolve) => ends.set(this, resolve))
  })
  return prompts
}

async function setup(app: FastifyInstance) {
  const registered = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'a@example.com', password: 'password12345', name: 'A' },
  })
  const raw = registered.headers['set-cookie']
  const cookie = String(Array.isArray(raw) ? raw[0] : raw).split(';')[0]!
  const headers = { cookie }
  const device = (
    await app.inject({ method: 'POST', url: '/api/devices', headers, payload: { name: 'laptop', kind: 'local' } })
  ).json() as Device
  const conversation = (
    await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers,
      payload: { deviceId: device.id, harness: 'mock' },
    })
  ).json() as Conversation
  return { headers, conversation }
}

async function prompt(app: FastifyInstance, headers: { cookie: string }, id: string, body: object) {
  const res = await app.inject({ method: 'POST', url: `/api/conversations/${id}/prompt`, headers, payload: body })
  expect(res.statusCode).toBe(202)
}

async function transcript(app: FastifyInstance, headers: { cookie: string }, id: string) {
  const res = await app.inject({ method: 'GET', url: `/api/conversations/${id}/messages`, headers })
  const body = res.json() as ChatMessage[] | { messages: ChatMessage[] }
  return (Array.isArray(body) ? body : body.messages).map((m) => [m.role, m.toolName ?? '', m.content] as const)
}

async function until(check: () => Promise<boolean>) {
  await vi.waitFor(async () => expect(await check()).toBe(true), { timeout: 5_000, interval: 25 })
}

const savedText = (db: Db, text: string) => async () =>
  (await db.get<{ content: string }>('SELECT content FROM open_runs'))?.content === text

afterEach(() => vi.restoreAllMocks())

describe('a reply cut off by the hub stopping', () => {
  it('is recovered after a crash, and only continues when asked', async () => {
    const prompts = hangingHarness()
    const db = await createTestDb()
    const crashed = buildApp(db)
    await crashed.ready()
    const { headers, conversation } = await setup(crashed)
    await prompt(crashed, headers, conversation.id, { text: 'delete the old logs' })
    await until(savedText(db, PARTIAL))
    await prompt(crashed, headers, conversation.id, { text: 'then tidy up', whileBusy: 'queue' })

    // The first app is never closed: its process "died". The next one is the
    // only owner of the database, so it recovers at boot.
    const app = buildApp(db, { interruptedRunStaleMs: 0 })
    await app.ready()
    try {
      const rows = await transcript(app, headers, conversation.id)
      expect(rows.map((r) => [r[0], r[1]])).toEqual([
        ['user', ''],
        ['assistant', ''],
        ['system', 'interrupted'],
      ])
      expect(rows[1]![2]).toBe(PARTIAL)
      expect(prompts).toHaveLength(1)
      // The follow-up waits for the person instead of running without the history.
      expect(await db.all('SELECT status FROM queued_prompts')).toEqual([{ status: 'paused' }])
      const finished = await db.get<{ outcome: string; error: string }>('SELECT outcome, error FROM finished_runs')
      expect(finished).toEqual({ outcome: 'failed', error: 'interrupted by hub restart' })
      expect(await db.all('SELECT 1 FROM open_runs')).toEqual([])

      await prompt(app, headers, conversation.id, { text: 'Continue', continueInterrupted: true })
      await until(async () => prompts.length === 2)
      expect(prompts[1]).toContain('delete the old logs')
      expect(prompts[1]).toContain(PARTIAL)
    } finally {
      await app.close()
      await crashed.close()
      await db.close()
    }
  })

  it('is marked interrupted when the hub shuts down cleanly', async () => {
    hangingHarness()
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    const { headers, conversation } = await setup(app)
    await prompt(app, headers, conversation.id, { text: 'hello' })
    await prompt(app, headers, conversation.id, { text: 'and then', whileBusy: 'queue' })
    await app.close()

    const next = buildApp(db, { interruptedRunStaleMs: 0 })
    await next.ready()
    try {
      const rows = await transcript(next, headers, conversation.id)
      expect(rows.map((r) => r[1] || r[0])).toEqual(['user', 'assistant', 'interrupted'])
      expect(await db.all('SELECT status FROM queued_prompts')).toEqual([{ status: 'paused' }])
      expect(await db.all('SELECT 1 FROM open_runs')).toEqual([])
    } finally {
      await next.close()
      await db.close()
    }
  })

  it('leaves a run alone while another hub process is still writing to it', async () => {
    hangingHarness()
    const db = await createTestDb()
    const owner = buildApp(db)
    await owner.ready()
    const { headers, conversation } = await setup(owner)
    await prompt(owner, headers, conversation.id, { text: 'hello' })
    await until(savedText(db, PARTIAL))

    const sibling = buildApp(db)
    await sibling.ready()
    try {
      expect(await db.all('SELECT 1 FROM open_runs')).toHaveLength(1)
      expect((await transcript(sibling, headers, conversation.id)).map((r) => r[0])).toEqual(['user'])

      // Nor does its queue start a second run beside the first.
      await prompt(owner, headers, conversation.id, { text: 'next', whileBusy: 'queue' })
      const startRun = vi.fn()
      await drainQueuedPrompts(db, { startRun, runs: new RunRegistry() })
      expect(startRun).not.toHaveBeenCalled()
    } finally {
      await sibling.close()
      await owner.close()
      await db.close()
    }
  })
})
