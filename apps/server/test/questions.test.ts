/**
 * Question cards: an agent's ACP form elicitation becomes a card in the chat,
 * and only the run's owner can answer it.
 */
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { StreamEvent } from '@morehelm/shared'
import { AcpHarness, type AcpHarnessOptions } from '../src/acp/acp.js'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'

const AGENT = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const COMMAND = `"${process.execPath}" "${AGENT}" --scenario=question`
type Request = Extract<StreamEvent, { type: 'question.request' }>

const reply = (events: StreamEvent[]) =>
  events.map((e) => (e.type === 'message.delta' ? e.text : '')).join('')
const resolved = (events: StreamEvent[]) =>
  events.flatMap((e) => (e.type === 'question.resolved' ? [e.outcome] : []))

async function run(options: AcpHarnessOptions, onAsk: (h: AcpHarness, e: Request) => void) {
  const events: StreamEvent[] = []
  const harness = new AcpHarness({ command: COMMAND, ...options })
  await harness.start({ conversationId: 'c', text: 'ask me' }, (event) => {
    events.push(event)
    if (event.type === 'question.request') onAsk(harness, event)
  })
  return events
}

describe('agent questions over ACP elicitation', () => {
  it('turns the form into questions and returns the answers to the agent', async () => {
    let asked: Request | undefined
    const events = await run({ questionTimeoutMs: 60_000 }, (harness, event) => {
      asked = event
      // Not an offered option, unknown key, two answers for one choice.
      expect(harness.respondQuestion(event.id, { q0: { picked: ['Green'], text: '' } })).toBe('invalid')
      expect(harness.respondQuestion(event.id, { nope: { picked: [], text: 'x' } })).toBe('invalid')
      expect(harness.respondQuestion(event.id, { q0: { picked: ['Red'], text: 'teal' } })).toBe('invalid')
      expect(
        harness.respondQuestion(event.id, {
          q0: { picked: [], text: 'teal' },
          q1: { picked: ['S', 'L'], text: '' },
          q2: { picked: [], text: 'soon' },
        }),
      ).toBe('ok')
      expect(harness.respondQuestion(event.id, null)).toBe('gone')
    })
    expect(asked?.questions.map((q) => [q.key, q.header, q.multiple, q.freeText, q.options.length])).toEqual([
      ['q0', 'Colour', false, true, 2],
      ['q1', 'Sizes', true, false, 2],
      ['q2', 'Notes', false, true, 0],
    ])
    expect(reply(events)).toBe(
      'answer {"action":"accept","content":{"q0_custom":"teal","q1":["S","L"],"q2_custom":"soon"}}',
    )
    expect(resolved(events)).toEqual(['answered'])
  })

  it('lets the person skip, so the agent carries on without an answer', async () => {
    const events = await run({ questionTimeoutMs: 60_000 }, (h, e) => void h.respondQuestion(e.id, null))
    expect(reply(events)).toBe('answer {"action":"accept","content":{}}')
    expect(resolved(events)).toEqual(['skipped'])
  })

  it('times out without failing the run, even past the stall deadline', async () => {
    const events = await run({ questionTimeoutMs: 4_000, stallTimeoutMs: 3_000 }, () => undefined)
    expect(reply(events)).toBe('answer {"action":"accept","content":{}}')
    expect(resolved(events)).toEqual(['expired'])
    expect(events.some((e) => e.type === 'error')).toBe(false)
  })

  it('closes the question when the run is cancelled', async () => {
    const events = await run({ questionTimeoutMs: 60_000 }, (h) => h.cancel())
    expect(resolved(events)).toEqual(['cancelled'])
    expect(events.at(-1)?.type).toBe('done')
  })

  it('does not offer questions to a run nobody can answer', async () => {
    const events = await run({}, () => undefined)
    expect(reply(events)).toBe('answer "unsupported"')
  })
})

describe('question route', () => {
  let app: FastifyInstance
  let db: Db
  const saved = process.env.ACP_COMMAND

  beforeEach(async () => {
    resetRateLimits()
    process.env.ACP_COMMAND = COMMAND
    db = await createTestDb()
    app = await buildApp(db)
    await app.ready()
  })
  afterEach(async () => {
    if (saved === undefined) delete process.env.ACP_COMMAND
    else process.env.ACP_COMMAND = saved
    await app.close()
    await db.close()
  })

  async function register(email: string) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, password: 'password12345', name: email },
    })
    const raw = res.headers['set-cookie']
    const body = res.json() as { user: { id: string }; org: { id: string } }
    return { ...body, cookie: String(Array.isArray(raw) ? raw[0] : raw).split(';')[0]! }
  }
  const post = (cookie: string, url: string, payload: object = {}) =>
    app.inject({ method: 'POST', url, headers: { cookie }, payload })

  it('lets only the owner of the run answer, once', async () => {
    const alice = await register('alice@example.com')
    const bob = await register('bob@example.com')
    await db.run('DELETE FROM memberships WHERE user_id = $1', [bob.user.id])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      alice.org.id,
      bob.user.id,
      'owner',
    ])
    const device = (await post(alice.cookie, '/api/devices', { name: 'Mac', kind: 'local' })).json() as { id: string }
    const { id } = (
      await post(alice.cookie, '/api/conversations', { deviceId: device.id, harness: 'opencode' })
    ).json() as { id: string }
    expect((await post(alice.cookie, `/api/conversations/${id}/share`, { userId: bob.user.id })).statusCode).toBeLessThan(300)
    expect((await post(alice.cookie, `/api/conversations/${id}/prompt`, { text: 'ask' })).statusCode).toBeLessThan(300)

    const base = await app.listen({ port: 0, host: '127.0.0.1' })
    const stream = await fetch(`${base}/api/conversations/${id}/events`, { headers: { cookie: alice.cookie } })
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()
    let raw = ''
    const until = async (needle: string) => {
      while (!raw.includes(needle)) raw += (await reader.read()).value ?? ''
    }
    await until('"question.request"')
    const requestId = /"question\.request","id":"([^"]+)"/.exec(raw)![1]!
    const url = `/api/conversations/${id}/questions/${requestId}`
    const answers = { q0: { picked: ['Blue'], text: '' } }

    // The permission route cannot answer a question, and nor can anyone else.
    expect((await post(alice.cookie, `/api/conversations/${id}/permissions/${requestId}`, { optionId: 'x' })).statusCode).toBe(404)
    expect((await post(bob.cookie, url, { answers })).statusCode).toBeGreaterThanOrEqual(403)
    expect((await post(alice.cookie, url, { answers: { q0: { picked: ['Green'], text: '' } } })).statusCode).toBe(400)
    expect((await post(alice.cookie, url, {})).statusCode).toBe(400)
    expect((await post(alice.cookie, url, { answers })).statusCode).toBe(200)
    expect((await post(alice.cookie, url, { answers })).statusCode).toBeGreaterThanOrEqual(400)
    await until('"done"')
    expect(raw).toContain('"question.resolved"')
    expect(raw).toContain('Blue')
    await reader.cancel()
  })
})
