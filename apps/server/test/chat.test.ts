/**
 * Chat tests: mock harness run over SSE, permission approval, persistence of
 * the assistant message + usage row, replay for a late subscriber, and
 * two-user access denial. These drive real HTTP for SSE and Fastify inject for
 * the request/response routes, on an in-memory database.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ChatMessage, Conversation, Device, StreamEvent } from '@morehelm/shared'
import type { Db } from '../src/db.js'
import { RECENCY_LINE, TIME_LINE, hideTime } from './helpers/prompt.js'
import { CHAT_TITLE_GUIDANCE, NEXT_PROMPTS_GUIDANCE } from '../src/routes/conversations.js'
import { createTestDb } from './helpers/db.js'
import { MOCK_PERMISSION_ID, MOCK_PERMISSION_OPTIONS, MOCK_USAGE } from '../src/acp/mock.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerConversationRoutes } from '../src/routes/conversations.js'
import { RICH_ARTIFACT_PROMPT_GUIDANCE, registerChatRoutes } from '../src/routes/chat.js'
import { MEMORY_AUTO_EXTRACT_GUIDANCE } from '../src/memories.js'

interface SessionUserBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string; slug: string }
  role: string
}

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

type PermissionEvent = Extract<StreamEvent, { type: 'permission.request' }>

interface SseClient {
  events: StreamEvent[]
  /** Resolves when the server ends the stream (or the client aborts). */
  done: Promise<void>
  close(): void
}

async function buildApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  registerConversationRoutes(app, db)
  registerChatRoutes(app, db)
  await app.ready()
  return app
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function registerUser(app: FastifyInstance, email: string, name: string): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password12345', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function addDevice(app: FastifyInstance, user: TestUser, name = 'laptop'): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload: { name, kind: 'local' },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Device
}

async function createConversation(
  app: FastifyInstance,
  user: TestUser,
  deviceId: string,
  payload: Record<string, unknown> = {},
): Promise<Conversation> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations',
    headers: { cookie: user.cookie },
    payload: { deviceId, harness: 'mock', ...payload },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation
}

async function getMessages(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
): Promise<ChatMessage[]> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/conversations/${conversationId}/messages`,
    headers: { cookie: user.cookie },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as ChatMessage[]
}

async function postPrompt(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
  text: string,
): Promise<number> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/prompt`,
    headers: { cookie: user.cookie },
    payload: { text },
  })
  return res.statusCode
}

async function postPermission(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
  requestId: string,
  optionId: string,
): Promise<number> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/permissions/${requestId}`,
    headers: { cookie: user.cookie },
    payload: { optionId },
  })
  return res.statusCode
}

/** Open the SSE events stream and parse `data:` frames as they arrive. */
async function openEvents(
  baseUrl: string,
  user: TestUser,
  conversationId: string,
  query = '',
): Promise<SseClient> {
  const controller = new AbortController()
  const response = await fetch(`${baseUrl}/api/conversations/${conversationId}/events${query}`, {
    headers: { cookie: user.cookie, accept: 'text/event-stream' },
    signal: controller.signal,
  })
  expect(response.status).toBe(200)
  expect(response.headers.get('content-type') ?? '').toContain('text/event-stream')
  const body = response.body
  expect(body).not.toBeNull()
  const reader = body!.getReader()
  const decoder = new TextDecoder()

  const client: SseClient = {
    events: [],
    done: Promise.resolve(),
    close: () => controller.abort(),
  }
  let buffer = ''
  client.done = (async () => {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let boundary: number
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        for (const line of block.split('\n')) {
          if (!line.startsWith('data:')) continue
          client.events.push(JSON.parse(line.slice('data:'.length).trim()) as StreamEvent)
        }
      }
    }
  })()
  return client
}

/** Poll until `get` returns a value (SSE delivery is asynchronous). */
async function waitFor<T>(get: () => T | undefined | null, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = get()
    if (value !== undefined && value !== null) return value
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function usageRows(db: Db, conversationId: string): Promise<Record<string, unknown>[]> {
  return db.query<Record<string, unknown>>(
    'SELECT * FROM usage_events WHERE conversation_id = $1 ORDER BY created_at ASC',
    [conversationId],
  )
}

async function finishActiveMockPrompt(
  app: FastifyInstance,
  user: TestUser,
  conversationId: string,
): Promise<void> {
  expect(await postPermission(app, user, conversationId, MOCK_PERMISSION_ID, 'allow')).toBe(200)
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const messages = await getMessages(app, user, conversationId)
    if (messages.some((message) => message.role === 'assistant')) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('the active mock prompt never finished')
}

describe('chat with the mock harness', () => {
  let app: FastifyInstance
  let db: Db
  let baseUrl: string
  let alice: TestUser
  let device: Device
  let conversation: Conversation

  beforeEach(async () => {
    db = await createTestDb()
    app = await buildApp(db)
    baseUrl = await app.listen({ port: 0, host: '127.0.0.1' })
    alice = await registerUser(app, 'alice@example.com', 'Alice')
    device = await addDevice(app, alice, 'MacBook')
    conversation = await createConversation(app, alice, device.id)
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('lets a page that opens mid-run follow it, and says when nothing is running', async () => {
    const url = `${baseUrl}/api/conversations/${conversation.id}/events?active=1`
    const open = () => fetch(url, { headers: { cookie: alice.cookie } })
    expect((await open()).status).toBe(204)

    expect(await postPrompt(app, alice, conversation.id, 'hello')).toBe(202)
    const waiting = await openEvents(baseUrl, alice, conversation.id, '?active=1')
    await waitFor(() => waiting.events.find((event) => event.type === 'permission.request'))
    waiting.close()
    await waiting.done.catch(() => {})

    await finishActiveMockPrompt(app, alice, conversation.id)
    expect((await open()).status).toBe(204)
  })

  /** Hold back one kind of write until the returned function is called. */
  function holdWrite(matches: (sql: string, params: readonly unknown[]) => boolean): () => void {
    const run = db.run.bind(db)
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    db.run = async (sql, params = []) => {
      if (matches(sql, params)) await held
      return run(sql, params)
    }
    return () => {
      db.run = run
      release()
    }
  }
  const isReplyInsert = (sql: string, params: readonly unknown[]) =>
    sql.includes('INSERT INTO messages') && params.includes('assistant')

  it('makes a page that opens while a run is starting wait for it', async () => {
    const release = holdWrite((sql) => sql.includes('INSERT INTO checkpoints'))
    const sent = postPrompt(app, alice, conversation.id, 'hello')
    let history: ChatMessage[] = []
    while (history.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      history = await getMessages(app, alice, conversation.id)
    }

    const following = openEvents(baseUrl, alice, conversation.id, '?active=1')
    following.catch(() => {})
    await new Promise((resolve) => setTimeout(resolve, 150))
    release()
    expect(await sent).toBe(202)
    const events = await following
    await waitFor(() => events.events.find((event) => event.type === 'permission.request'))
    events.close()
    await events.done.catch(() => {})
  })

  it('says nothing is running only once the reply is saved', async () => {
    expect(await postPrompt(app, alice, conversation.id, 'hello')).toBe(202)
    const release = holdWrite(isReplyInsert)
    expect(await postPermission(app, alice, conversation.id, MOCK_PERMISSION_ID, 'allow')).toBe(200)

    let answered = false
    const url = `${baseUrl}/api/conversations/${conversation.id}/events`
    const following = fetch(`${url}?active=1`, { headers: { cookie: alice.cookie } }).then((res) => {
      answered = true
      return res.status
    })
    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(answered).toBe(false)
    // The page that sent the prompt still gets all of a run that ended this fast.
    const sender = await openEvents(baseUrl, alice, conversation.id)
    await waitFor(() => sender.events.find((event) => event.type === 'done'))

    release()
    expect(await following).toBe(204)
    await sender.done
    const roles = (await getMessages(app, alice, conversation.id)).map((message) => message.role)
    expect(roles).toEqual(['user', 'assistant'])
  })

  it('keeps a stopped reply when the next prompt is sent before it is saved', async () => {
    expect(await postPrompt(app, alice, conversation.id, 'first')).toBe(202)
    const release = holdWrite(isReplyInsert)
    const stopped = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/cancel`,
      headers: { cookie: alice.cookie },
    })
    expect(stopped.statusCode).toBe(200)
    const sent = postPrompt(app, alice, conversation.id, 'second')
    await new Promise((resolve) => setTimeout(resolve, 150))
    release()
    expect(await sent).toBe(202)
    const events = await openEvents(baseUrl, alice, conversation.id, '?active=1')
    await waitFor(() => events.events.find((event) => event.type === 'permission.request'))
    const history = await getMessages(app, alice, conversation.id)
    expect(history.map((message) => message.role)).toEqual(['user', 'assistant', 'user'])
    expect(await postPermission(app, alice, conversation.id, MOCK_PERMISSION_ID, 'allow')).toBe(200)
    await waitFor(() => events.events.find((event) => event.type === 'done'))
    await events.done
  })

  it('does not show a run to someone who lost access while waiting for it', async () => {
    const bob = await registerUser(app, 'bob@example.com', 'Bob')
    await db.run('UPDATE memberships SET org_id = $1 WHERE user_id = $2', [alice.orgId, bob.id])
    const share = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/share`,
      headers: { cookie: alice.cookie },
      payload: { userId: bob.id },
    })
    expect(share.statusCode).toBe(200)
    const release = holdWrite((sql) => sql.includes('INSERT INTO checkpoints'))
    const sent = postPrompt(app, alice, conversation.id, 'hello')
    while ((await getMessages(app, bob, conversation.id)).length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const controller = new AbortController()
    const following = fetch(`${baseUrl}/api/conversations/${conversation.id}/events?active=1`, {
      headers: { cookie: bob.cookie },
      signal: controller.signal,
    })
    await new Promise((resolve) => setTimeout(resolve, 150))
    const unshare = await app.inject({
      method: 'DELETE',
      url: `/api/conversations/${conversation.id}/share/${bob.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(unshare.statusCode).toBe(200)
    release()
    expect(await sent).toBe(202)
    expect((await following).status).toBe(404)
    controller.abort()
  })

  it('names the stored prompt when it accepts one', async () => {
    const accepted = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'hello' },
    })
    expect(accepted.statusCode).toBe(202)
    const [prompt] = await getMessages(app, alice, conversation.id)
    expect(accepted.json()).toMatchObject({ messageId: prompt?.id })
    await finishActiveMockPrompt(app, alice, conversation.id)

    const regenerate = () =>
      app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/messages/${prompt?.id}/regenerate`,
        headers: { cookie: alice.cookie },
      })
    let again = await regenerate()
    // The first run is still being recorded.
    while (again.statusCode === 409) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      again = await regenerate()
    }
    expect(again.statusCode).toBe(202)
    const [replaced] = await getMessages(app, alice, conversation.id)
    expect(again.json()).toMatchObject({ messageId: replaced?.id })
    await finishActiveMockPrompt(app, alice, conversation.id)
  })

  it('streams a mock run, approves the permission, and persists message + usage', async () => {
    const events = await openEvents(baseUrl, alice, conversation.id)
    try {
      expect(await postPrompt(app, alice, conversation.id, 'hello there')).toBe(202)

      const permission = await waitFor(() =>
        events.events.find((event): event is PermissionEvent => event.type === 'permission.request'),
      )
      expect(permission.tool).toBe('read_file')
      expect(permission.options).toEqual(MOCK_PERMISSION_OPTIONS)
      expect(await postPermission(app, alice, conversation.id, permission.id, 'allow')).toBe(200)

      await waitFor(() => events.events.some((event) => event.type === 'done'))
      await events.done

      const types = events.events.map((event) => event.type)
      expect(types[0]).toBe('thinking.delta')
      expect(types[1]).toBe('tool.call')
      expect(types[2]).toBe('permission.request')
      expect(types).toContain('tool.result')
      expect(types.indexOf('tool.result')).toBeGreaterThan(2)
      expect(types.filter((type) => type === 'tool.result')).toHaveLength(1)
      expect(types.filter((type) => type === 'message.delta').length).toBeGreaterThan(1)
      expect(types[types.length - 1]).toBe('done')

      const toolCall = events.events[1]
      expect(toolCall).toMatchObject({ id: 'tool-1', name: 'read_file' })
      const toolResult = events.events.find((event) => event.type === 'tool.result')
      expect(toolResult).toMatchObject({ id: 'tool-1', ok: true })
      const usageEvent = events.events.find((event) => event.type === 'usage')
      expect(usageEvent).toMatchObject({ usage: MOCK_USAGE })

      // Messages: persisted user turn + the assembled assistant turn.
      const messages = await getMessages(app, alice, conversation.id)
      expect(messages).toHaveLength(2)
      expect(messages[0]).toMatchObject({ role: 'user', content: 'hello there' })
      expect(messages[1].role).toBe('assistant')
      expect(messages[1].conversationId).toBe(conversation.id)
      expect(messages[1].content).toContain('hello there')
      expect(messages[1].content).toContain('mock harness')

      // Usage row: one per usage event, org + conversation scoped.
      const rows = await usageRows(db, conversation.id)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        org_id: alice.orgId,
        conversation_id: conversation.id,
        input_tokens: MOCK_USAGE.inputTokens,
        output_tokens: MOCK_USAGE.outputTokens,
        cache_read_tokens: MOCK_USAGE.cacheReadTokens,
        cache_write_tokens: MOCK_USAGE.cacheWriteTokens,
        context_used: MOCK_USAGE.contextUsed,
        duration_ms: MOCK_USAGE.durationMs,
        ttft_ms: MOCK_USAGE.ttftMs,
      })
    } finally {
      events.close()
    }
  })

  it('replays an active run for a late subscriber', async () => {
    expect(await postPrompt(app, alice, conversation.id, 'late join')).toBe(202)

    // The mock run is parked on the permission request, so it is still active.
    const late = await openEvents(baseUrl, alice, conversation.id)
    try {
      const permission = await waitFor(() =>
        late.events.find((event): event is PermissionEvent => event.type === 'permission.request'),
      )
      // Replay covered the events emitted before this client connected.
      expect(late.events.map((event) => event.type).slice(0, 3)).toEqual([
        'thinking.delta',
        'tool.call',
        'permission.request',
      ])

      expect(await postPermission(app, alice, conversation.id, permission.id, 'allow')).toBe(200)
      await waitFor(() => late.events.some((event) => event.type === 'done'))
      await late.done

      expect((await getMessages(app, alice, conversation.id)).map((message) => message.role)).toEqual([
        'user',
        'assistant',
      ])
    } finally {
      late.close()
    }
  })

  it('validates prompt input and requires a session', async () => {
    const unauth = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/prompt`,
      payload: { text: 'hi' },
    })
    expect(unauth.statusCode).toBe(401)

    expect(await postPrompt(app, alice, conversation.id, '   ')).toBe(400)

    const messages = await getMessages(app, alice, conversation.id)
    expect(messages).toEqual([])
  })

  it('allows only one of two concurrent prompts for the same conversation', async () => {
    // Release both visibility-scoped conversation lookups together so both
    // requests reach the run-reservation check before either can perform
    // prompt writes.
    const originalGet = db.get.bind(db)
    let lookups = 0
    let release!: () => void
    const bothLookedUp = new Promise<void>((resolve) => {
      release = resolve
    })
    db.get = async <T>(sql: string, params: readonly unknown[] = []): Promise<T | undefined> => {
      const row = await originalGet<T>(sql, params)
      const isPromptConversationLookup =
        sql.includes('FROM conversations c') &&
        sql.includes('WHERE c.id = $1 AND c.org_id = $2') &&
        params[0] === conversation.id
      if (isPromptConversationLookup && lookups < 2) {
        lookups += 1
        if (lookups === 2) release()
        await bothLookedUp
      }
      return row
    }

    const statuses = await Promise.all([
      postPrompt(app, alice, conversation.id, 'first concurrent prompt'),
      postPrompt(app, alice, conversation.id, 'second concurrent prompt'),
    ]).finally(() => {
      db.get = originalGet
    })
    expect(statuses.sort()).toEqual([202, 409])

    // The loser is rejected before any durable side effect. The winner is
    // still tracked, so another prompt cannot displace its in-memory run.
    expect(await postPrompt(app, alice, conversation.id, 'third concurrent prompt')).toBe(409)
    const userMessages = (await getMessages(app, alice, conversation.id)).filter(
      (message) => message.role === 'user',
    )
    expect(userMessages).toHaveLength(1)
    expect(['first concurrent prompt', 'second concurrent prompt']).toContain(userMessages[0]?.content)
    expect(
      await db.get<{ n: number }>(
        `SELECT COUNT(*)::int AS n FROM audit_events
          WHERE org_id = $1 AND action = 'chat.prompt' AND target_id = $2`,
        [alice.orgId, conversation.id],
      ),
    ).toEqual({ n: 1 })

    // Let the one surviving mock run finish normally, which also verifies its
    // permission endpoint still addresses the tracked run.
    await finishActiveMockPrompt(app, alice, conversation.id)
    expect(await getMessages(app, alice, conversation.id)).toHaveLength(2)
  })

  it('releases conversation and finite-quota reservations when setup fails', async () => {
    await db.run('INSERT INTO org_quotas (org_id, monthly_token_limit, updated_at) VALUES ($1, $2, $3)', [
      alice.orgId,
      100,
      new Date().toISOString(),
    ])

    const originalRun = db.run.bind(db)
    let failNextMessage = true
    db.run = async (sql: string, params: readonly unknown[] = []): Promise<number> => {
      if (failNextMessage && sql.includes('INSERT INTO messages')) {
        failNextMessage = false
        throw new Error('injected prompt persistence failure')
      }
      return originalRun(sql, params)
    }
    try {
      expect(await postPrompt(app, alice, conversation.id, 'will fail')).toBe(500)
    } finally {
      db.run = originalRun
    }
    expect(await getMessages(app, alice, conversation.id)).toEqual([])

    // A stale conversation reservation would return 409 here; a stale active
    // org count would return the finite-quota concurrency conflict instead.
    expect(await postPrompt(app, alice, conversation.id, 'retry succeeds')).toBe(202)
    expect(await postPrompt(app, alice, conversation.id, 'still serialized')).toBe(409)
    await finishActiveMockPrompt(app, alice, conversation.id)
    expect(
      (await getMessages(app, alice, conversation.id)).map((message) => hideTime(message.content)),
    ).toEqual([
      'retry succeeds',
      'You said: "' + RICH_ARTIFACT_PROMPT_GUIDANCE + '\n\n' + MEMORY_AUTO_EXTRACT_GUIDANCE + '\n\n' + CHAT_TITLE_GUIDANCE + '\n\n' + NEXT_PROMPTS_GUIDANCE + `\n\n${RECENCY_LINE}\n\n${TIME_LINE}` + '\n\nretry succeeds". (mock harness)',
    ])
  })

  it('lists and reads the conversation within the org', async () => {
    const list = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
    })
    expect(list.statusCode).toBe(200)
    const conversations = list.json() as Conversation[]
    expect(conversations.map((item) => item.id)).toEqual([conversation.id])
    expect(conversations[0]).toMatchObject({
      orgId: alice.orgId,
      userId: alice.id,
      deviceId: device.id,
      harness: 'mock',
    })

    const single = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversation.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(single.statusCode).toBe(200)
    expect((single.json() as Conversation).id).toBe(conversation.id)
  })
})

describe('two-user chat isolation', () => {
  let app: FastifyInstance
  let db: Db
  let baseUrl: string
  let alice: TestUser
  let bob: TestUser
  let aliceConversation: Conversation

  beforeEach(async () => {
    db = await createTestDb()
    app = await buildApp(db)
    baseUrl = await app.listen({ port: 0, host: '127.0.0.1' })
    alice = await registerUser(app, 'alice@example.com', 'Alice')
    bob = await registerUser(app, 'bob@example.com', 'Bob')
    expect(bob.orgId).not.toBe(alice.orgId)
    const aliceDevice = await addDevice(app, alice, 'alice-mac')
    aliceConversation = await createConversation(app, alice, aliceDevice.id, { title: 'Alice private' })
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('denies reads and prompts across orgs', async () => {
    // Bob's list is empty and never contains Alice's conversation.
    const list = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      headers: { cookie: bob.cookie },
    })
    expect(list.statusCode).toBe(200)
    expect(list.json()).toEqual([])

    const read = await app.inject({
      method: 'GET',
      url: `/api/conversations/${aliceConversation.id}`,
      headers: { cookie: bob.cookie },
    })
    expect(read.statusCode).toBe(404)

    const messages = await app.inject({
      method: 'GET',
      url: `/api/conversations/${aliceConversation.id}/messages`,
      headers: { cookie: bob.cookie },
    })
    expect(messages.statusCode).toBe(404)

    expect(await postPrompt(app, bob, aliceConversation.id, 'steal this')).toBe(404)
    expect(
      await postPermission(app, bob, aliceConversation.id, 'perm-1', 'allow'),
    ).toBe(404)

    const cancel = await app.inject({
      method: 'POST',
      url: `/api/conversations/${aliceConversation.id}/cancel`,
      headers: { cookie: bob.cookie },
    })
    expect(cancel.statusCode).toBe(404)

    const events = await fetch(`${baseUrl}/api/conversations/${aliceConversation.id}/events`, {
      headers: { cookie: bob.cookie },
    })
    expect(events.status).toBe(404)
    await events.body?.cancel()

    // Bob's rejected prompt left no trace in Alice's conversation.
    expect(await getMessages(app, alice, aliceConversation.id)).toEqual([])
    expect(
      await db.get('SELECT COUNT(*)::int AS n FROM usage_events WHERE conversation_id = $1', [
        aliceConversation.id,
      ]),
    ).toMatchObject({ n: 0 })

    // Bob can still create and use his own conversation.
    const bobDevice = await addDevice(app, bob, 'bob-pc')
    const bobConversation = await createConversation(app, bob, bobDevice.id)
    expect(bobConversation.orgId).toBe(bob.orgId)

    const bobList = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      headers: { cookie: bob.cookie },
    })
    expect((bobList.json() as Conversation[]).map((item) => item.id)).toEqual([bobConversation.id])
  })

  it('refuses a conversation on another org’s device', async () => {
    const bobDevice = await addDevice(app, bob, 'bob-only')
    const cross = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: bobDevice.id, harness: 'mock' },
    })
    expect(cross.statusCode).toBe(404)

    const badHarness = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: (await addDevice(app, alice, 'alice-second')).id, harness: 'not-a-harness' },
    })
    expect(badHarness.statusCode).toBe(400)
  })
})
