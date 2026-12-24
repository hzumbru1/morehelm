/**
 * The ordered reply timeline end to end: a scripted ACP agent runs through the
 * real chat routes, and the stored steps come back in order, on the right
 * message, and without the owner's desktop for anyone but the owner.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  EMPTY_REPLY_TIMELINE,
  reduceReplyTimeline,
  timelineText,
  type ChatMessage,
  type StreamEvent,
} from '@overseeker/shared'
import { buildApp } from '../src/app.js'
import { exportBackup, restoreBackup, validateBackup } from '../src/backup.js'
import { coldArchiveConversation } from '../src/conversation-cold-archive.js'
import { migrate, type Db } from '../src/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'

const AGENT = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const SECRET = 'typed-secret-hunter2'

interface User {
  id: string
  cookie: string
}

const say = (text: string) => ({
  sessionUpdate: 'agent_message_chunk',
  content: { type: 'text', text },
})
const thinkAloud = (text: string) => ({
  sessionUpdate: 'agent_thought_chunk',
  content: { type: 'text', text },
})
const start = (toolCallId: string, name: string, rawInput: unknown) => ({
  sessionUpdate: 'tool_call',
  toolCallId,
  title: name,
  name,
  status: 'pending',
  rawInput,
})
const finish = (toolCallId: string, rawOutput: unknown, status = 'completed') => ({
  sessionUpdate: 'tool_call_update',
  toolCallId,
  status,
  rawOutput,
})
const compact = (id: string) => [
  { sessionUpdate: 'compaction_update', compactionId: id, status: 'in_progress' },
  { sessionUpdate: 'compaction_update', compactionId: id, status: 'completed' },
]

describe('ordered reply timeline', () => {
  let app: FastifyInstance
  let db: Db
  let dir: string
  let alice: User
  let bob: User
  let conversationId: string
  const savedCommand = process.env.ACP_COMMAND

  beforeEach(async () => {
    resetRateLimits()
    dir = mkdtempSync(join(tmpdir(), 'reply-timeline-'))
    db = await createTestDb()
    app = await buildApp(db)
    await app.ready()
    const org = { id: '' }
    const register = async (email: string): Promise<User> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email, password: 'password12345', name: email },
      })
      expect(res.statusCode).toBe(200)
      const body = res.json() as { user: { id: string }; org: { id: string } }
      if (!org.id) org.id = body.org.id
      const raw = res.headers['set-cookie']
      return { id: body.user.id, cookie: String(Array.isArray(raw) ? raw[0] : raw).split(';')[0]! }
    }
    alice = await register('alice@example.com')
    bob = await register('bob@example.com')
    await db.run('DELETE FROM memberships WHERE user_id = $1', [bob.id])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      org.id,
      bob.id,
      'member',
    ])
    conversationId = (
      await post<{ id: string }>(alice, '/api/conversations', {
        deviceId: await addDevice(alice),
        harness: 'opencode',
      })
    ).id
  })

  afterEach(async () => {
    if (savedCommand === undefined) delete process.env.ACP_COMMAND
    else process.env.ACP_COMMAND = savedCommand
    await app.close()
    await db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  async function post<T>(user: User, url: string, payload: object = {}): Promise<T> {
    const res = await app.inject({ method: 'POST', url, headers: { cookie: user.cookie }, payload })
    expect(res.statusCode, `${url}: ${res.body}`).toBeLessThan(300)
    return res.json() as T
  }
  const addDevice = async (user: User) =>
    (await post<{ id: string }>(user, '/api/devices', { name: 'Mac', kind: 'local' })).id
  const read = async (user: User, id = conversationId): Promise<ChatMessage[]> => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/conversations/${id}/messages`,
      headers: { cookie: user.cookie },
    })
    expect(res.statusCode).toBe(200)
    return res.json() as ChatMessage[]
  }
  /** Read the conversation's event stream (replay, then live) up to one event type. */
  const eventsUntil = async (user: User, type: StreamEvent['type']): Promise<StreamEvent[]> => {
    const base = await app.listen({ port: 0, host: '127.0.0.1' })
    const stream = await fetch(`${base}/api/conversations/${conversationId}/events`, {
      headers: { cookie: user.cookie },
    })
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()
    let raw = ''
    while (!raw.includes(`{"type":"${type}"`)) raw += (await reader.read()).value ?? ''
    await reader.cancel()
    return raw
      .split('\n')
      .filter((line) => line.startsWith('data: ') && line.endsWith('}'))
      .map((line) => JSON.parse(line.slice(6)) as StreamEvent)
  }
  const share = () => post(alice, `/api/conversations/${conversationId}/share`, { userId: bob.id })

  async function prompt(script: unknown[]): Promise<void> {
    const file = join(dir, 'script.json')
    writeFileSync(file, JSON.stringify(script))
    process.env.ACP_COMMAND = `"${process.execPath}" "${AGENT}" --scenario=script --script-file=${file}`
    await post(alice, `/api/conversations/${conversationId}/prompt`, { text: 'do the work' })
  }
  async function untilRecorded(count = 1): Promise<void> {
    for (let i = 0; i < 400; i += 1) {
      const rows = await db.all('SELECT id FROM finished_runs WHERE conversation_id = $1', [
        conversationId,
      ])
      if (rows.length >= count) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error('run was never recorded')
  }
  const runScript = async (script: unknown[], count = 1) => {
    await prompt(script)
    await untilRecorded(count)
  }

  const INTERLEAVED = [
    thinkAloud('Planning.'),
    say('Looking. '),
    start('t1', 'read', { path: 'a.txt' }),
    finish('t1', { text: 'alpha' }),
    say('Editing. '),
    start('t2', 'edit', { path: 'a.txt', oldString: 'alpha', newString: 'beta' }),
    finish('t2', { error: 'busy' }, 'failed'),
    say('Done.'),
  ]
  const INTERLEAVED_PARTS = [
    { type: 'thinking', text: 'Planning.' },
    { type: 'text', text: 'Looking. ' },
    { type: 'tool', id: 't1', name: 'read', args: { path: 'a.txt' }, ok: true, result: { text: 'alpha' } },
    { type: 'text', text: 'Editing. ' },
    {
      type: 'tool',
      id: 't2',
      name: 'edit',
      args: { path: 'a.txt', oldString: 'alpha', newString: 'beta' },
      ok: false,
      result: { error: 'busy' },
    },
    { type: 'text', text: 'Done.' },
  ]

  it('stores steps in order, equal to what the live stream builds, and leaves content as it was', async () => {
    await runScript(INTERLEAVED)
    const [user, assistant] = await read(alice)
    expect(user).not.toHaveProperty('parts')
    expect(assistant!.content).toBe('Looking. Editing. Done.')
    expect(assistant!.parts).toEqual(INTERLEAVED_PARTS)
    const live = (await eventsUntil(alice, 'done')).reduce(reduceReplyTimeline, EMPTY_REPLY_TIMELINE)
    expect(live.parts).toEqual(assistant!.parts)

    // Never in the audit trail, nor in the text export.
    const audit = JSON.stringify(await db.all('SELECT * FROM audit_events'))
    expect(audit).not.toMatch(/alpha|oldString|Planning/)
    const exported = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/export`,
      headers: { cookie: alice.cookie },
    })
    expect(exported.body).toContain('Looking. Editing. Done.')
    expect(exported.body).not.toContain('alpha')
  })

  it('leaves replies without steps, and messages from before the column, without parts', async () => {
    await runScript([say('Just text.')])
    expect((await read(alice))[1]).not.toHaveProperty('parts')
    await runScript(INTERLEAVED, 2)
    await db.run('ALTER TABLE messages DROP COLUMN parts_json')
    await migrate(db)
    const messages = await read(alice)
    expect(messages).toHaveLength(4)
    expect(messages[3]!.content).toBe('Looking. Editing. Done.')
    expect(messages[3]).not.toHaveProperty('parts')
  })

  it('keeps the steps of a run that wrote no text, and of one that failed', async () => {
    await runScript([start('t1', 'read', { path: 'a' }), finish('t1', 'contents')])
    await runScript([say('Trying.'), start('t2', 'bash', { command: 'make' }), { fail: 'model went away' }], 2)
    const messages = await read(alice)
    expect(messages.map((m) => [m.role, m.content])).toEqual([
      ['user', 'do the work'],
      ['assistant', ''],
      ['user', 'do the work'],
      ['assistant', 'Trying.'],
    ])
    expect(messages[1]!.parts).toMatchObject([{ type: 'tool', id: 't1', ok: true, result: 'contents' }])
    expect(messages[3]!.parts).toMatchObject([{ type: 'text' }, { type: 'tool', name: 'bash' }])
    expect(messages[3]!.parts![1]).not.toHaveProperty('ok')
    // A steps-only reply has nothing to export or to point run history at.
    const exported = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/export`,
      headers: { cookie: alice.cookie },
    })
    expect(exported.body.match(/^## Assistant/gm)).toHaveLength(1)
    const recorded = await db.all<{ assistant_message_id: string | null }>(
      'SELECT assistant_message_id FROM finished_runs ORDER BY started_at',
    )
    expect(recorded.map((row) => row.assistant_message_id)).toEqual([null, messages[3]!.id])
  })

  it('keeps the steps of a cancelled run', async () => {
    await prompt([start('t1', 'read', { path: 'a' }), finish('t1', 'x'), { waitForCancel: true }])
    // Stop it only once the live stream has carried the step.
    await eventsUntil(alice, 'tool.result')
    await post(alice, `/api/conversations/${conversationId}/cancel`)
    await untilRecorded()
    const assistant = (await read(alice)).at(-1)!
    expect(assistant.role).toBe('assistant')
    expect(assistant.parts).toMatchObject([{ type: 'tool', id: 't1', ok: true }])
  })

  it('puts steps on the reply segment they belong to when a compaction splits the run', async () => {
    await runScript([
      say('Before. '),
      start('t1', 'read', { path: 'a' }),
      ...compact('c1'),
      // Reported after the split, but it answers the call made before it.
      finish('t1', 'late result'),
      start('t2', 'read', { path: 'b' }),
      finish('t2', 'b'),
      say('After.'),
      start('t3', 'read', { path: 'c' }),
      ...compact('c2'),
    ])
    const messages = await read(alice)
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'system', 'assistant', 'system'])
    expect(messages[1]!.parts).toMatchObject([
      { type: 'text', text: 'Before. ' },
      { id: 't1', ok: true, result: 'late result' },
    ])
    expect(messages[3]!.parts).toMatchObject([
      { id: 't2', ok: true },
      { type: 'text', text: 'After.' },
      { id: 't3' },
    ])
    for (const message of [messages[1]!, messages[3]!]) {
      expect(timelineText(message.parts!)).toBe(message.content)
    }
  })

  const DESKTOP = [
    start('d1', 'overseeker-desktop_desktop_type', { text: SECRET }),
    finish('d1', { screenshot: SECRET }),
    start('r1', 'read', { path: 'README.md' }),
    finish('r1', 'readme text'),
    say('Typed it.'),
  ]

  it('never stores what the agent typed or saw on the desktop, even for the owner', async () => {
    await runScript(DESKTOP)
    const rows = await db.all('SELECT content, parts_json FROM messages WHERE conversation_id = $1', [
      conversationId,
    ])
    expect(JSON.stringify(rows)).not.toContain(SECRET)
    expect((await read(alice))[1]!.parts).toMatchObject([
      { name: 'desktop_type', args: { redacted: true }, ok: true, result: { redacted: true } },
      { name: 'read', args: { path: 'README.md' }, result: 'readme text' },
      { type: 'text', text: 'Typed it.' },
    ])
  })

  it('hides stored desktop steps from a sharee, on reload and in their fork', async () => {
    await runScript(DESKTOP)
    await share()

    const shared = await read(bob)
    expect(JSON.stringify(shared)).not.toContain(SECRET)
    expect(shared[1]!.parts).toMatchObject([
      { name: 'desktop_type', args: { redacted: true }, ok: true, result: { redacted: true } },
      { name: 'read', args: { path: 'README.md' }, result: 'readme text' },
      { type: 'text', text: 'Typed it.' },
    ])

    const fork = await post<{ id: string }>(bob, `/api/conversations/${conversationId}/fork`, {
      deviceId: await addDevice(bob),
    })
    // Bob owns the fork, so nothing redacts it on the way out: the row itself must be clean.
    const forked = await read(bob, fork.id)
    expect(forked[1]!.parts).toEqual(shared[1]!.parts)
    const rows = await db.all('SELECT content, parts_json FROM messages WHERE conversation_id = $1', [fork.id])
    expect(JSON.stringify(rows)).not.toContain(SECRET)

    const own = await post<{ id: string }>(alice, `/api/conversations/${conversationId}/fork`, {
      deviceId: await addDevice(alice),
    })
    expect((await read(alice, own.id))[1]!.parts).toEqual((await read(alice))[1]!.parts)
  })

  it('withholds a hidden message and its steps from sharees', async () => {
    await runScript(DESKTOP)
    await share()
    const assistant = (await read(alice))[1]!
    await db.run('UPDATE messages SET hidden_from_context = 1 WHERE id = $1', [assistant.id])
    expect((await read(alice))[1]!.parts).toHaveLength(3)
    expect(await read(bob)).toHaveLength(1)
  })

  it('returns steps with the branch the owner switches to', async () => {
    await runScript(INTERLEAVED)
    const [first] = await read(alice)
    const file = join(dir, 'script.json')
    writeFileSync(file, JSON.stringify([say('Other branch.')]))
    await post(alice, `/api/conversations/${conversationId}/messages/${first!.id}/branch`, { text: 'again' })
    await untilRecorded(2)
    expect((await read(alice))[1]!.content).toBe('Other branch.')
    const selected = await post<{ messages: ChatMessage[] }>(
      alice,
      `/api/conversations/${conversationId}/branches/select`,
      { messageId: first!.id },
    )
    expect(selected.messages[1]!.parts).toEqual(INTERLEAVED_PARTS)
  })

  it('survives cold archival and a backup restore', async () => {
    await runScript(INTERLEAVED)
    const org = (await db.get<{ org_id: string }>('SELECT org_id FROM conversations WHERE id = $1', [
      conversationId,
    ]))!.org_id
    const cold = await coldArchiveConversation(db, org, conversationId, {
      cutoff: '9999-01-01T00:00:00.000Z',
      retentionDays: 1,
    })
    expect(cold?.messageCount).toBe(2)
    expect(await db.all('SELECT id FROM messages')).toEqual([])
    expect((await read(alice))[1]!.parts).toEqual(INTERLEAVED_PARTS)

    const archive = JSON.parse(JSON.stringify(await exportBackup(db))) as unknown
    const target = await createTestDb()
    try {
      await restoreBackup(target, await validateBackup(target, archive))
      const query = 'SELECT id, parts_json FROM messages ORDER BY id'
      expect(await target.all(query)).toEqual(await db.all(query))
    } finally {
      await target.close()
    }
  })

  it('stores nothing for a temporary chat', async () => {
    const file = join(dir, 'script.json')
    writeFileSync(file, JSON.stringify(INTERLEAVED))
    process.env.ACP_COMMAND = `"${process.execPath}" "${AGENT}" --scenario=script --script-file=${file}`
    const created = await post<{ id: string }>(alice, '/api/ephemeral/conversations', {
      deviceId: await addDevice(alice),
      harness: 'opencode',
    })
    await post(alice, `/api/ephemeral/conversations/${created.id}/prompt`, { text: 'hi' })
    let messages: ChatMessage[] = []
    for (let i = 0; i < 400 && messages.length < 2; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25))
      const res = await app.inject({
        method: 'GET',
        url: `/api/ephemeral/conversations/${created.id}/messages`,
        headers: { cookie: alice.cookie },
      })
      messages = res.json() as ChatMessage[]
    }
    expect(messages[1]!.content).toBe('Looking. Editing. Done.')
    expect(messages[1]).not.toHaveProperty('parts')
    expect(await db.all('SELECT id FROM messages')).toEqual([])
  })
})
