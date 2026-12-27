/**
 * Honest model facts and the context meter.
 *
 * The probe half runs against fixture payloads in
 * `fixtures/model-facts.json`, because a plausible field name meaning
 * something else is exactly how the original 8k bug happened — the
 * fixture's provenance block documents each backend payload shape.
 * The meter half pins the pure helpers the web app renders (it has no
 * test runner of its own), the compaction wiring through a fake ACP
 * agent, and the conversation-context endpoint's visibility.
 *
 * One thing this file can't prove: that a real OpenCode sends
 * `compaction_update` at all. The hub advertises the capability and
 * handles the update, and the fake proves that wiring; live emission
 * stays unproven until someone compacts a real run and watches.
 */
import { readFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import {
  contextMeterReading,
  modelFactsLine,
  modelOptionSuffix,
  modelSwitchWarning,
  type ProviderModel,
  type StreamEvent,
} from '@morehelm/shared'
import { mergeLocalProvidersIntoDiscovery, probeLocalEndpoint } from '../src/local-providers.js'
import { AcpHarness } from '../src/acp/acp.js'
import type { Db } from '../src/db.js'
import { newId } from '../src/db.js'
import { registerUsageRoutes } from '../src/app.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerConversationRoutes } from '../src/routes/conversations.js'
import { registerChatRoutes } from '../src/routes/chat.js'
import { createTestDb } from './helpers/db.js'

const fixtures = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/model-facts.json', import.meta.url)), 'utf8'),
) as Record<string, any>
const AGENT = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))

/* ------------------------------------------------------------------ fakes */

const servers: Array<() => Promise<void>> = []
afterAll(async () => {
  await Promise.all(servers.map((close) => close()))
})

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

/** A fake endpoint answering exactly the routes a test names, 404 elsewhere. */
async function start(routes: Record<string, unknown>): Promise<string> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('OK')
      return
    }
    const body = routes[`${req.method} ${url.pathname}`] ?? routes[url.pathname]
    if (body === undefined) sendJson(res, 404, { error: 'not found' })
    else sendJson(res, 200, body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/* ----------------------------------------------------------------- probes */

describe('captured payloads keep their facts apart', () => {
  it('reads Studio loaded, unloaded and namespaced rows from fixture', async () => {
    const baseUrl = await start({ '/v1/models': fixtures.studioModels })
    const { models } = await probeLocalEndpoint('custom', 'studio', baseUrl)
    const byId = new Map(models.map((m) => [m.id, m]))
    const sample = byId.get('studio/example/sample-35b-gguf')!
    // 8,192 sat in max_context_length beside a 549,120 allocation.
    // The ceiling doesn't survive being disproved.
    expect(sample.context).toEqual({ served: 549120, native: 1048576 })
    expect(sample.loaded).toBe(true)
    expect(sample.quantization).toBe('Sample-35B-Q4_K_M')
    const unloaded = byId.get('studio/unsloth/Qwen3.5-4B-MTP-GGUF')!
    expect(unloaded).toMatchObject({
      name: 'studio / Qwen3.5-4B-MTP-GGUF',
      context: { ceiling: 262144, native: 262144 },
      loaded: false,
      quantization: 'UD-Q4_K_XL',
    })
    expect(byId.get('studio/ollama/qwen3:4b')).toEqual({
      id: 'studio/ollama/qwen3:4b',
      name: 'studio / qwen3:4b (4.0B Q4_K_M)',
      loaded: false,
    })
  })

  it('enriches only the exact /props alias, and only with vision and reasoning', async () => {
    const baseUrl = await start({
      '/v1/models': fixtures.studioModels,
      '/props': fixtures.studioProps,
    })
    const { models } = await probeLocalEndpoint('custom', 'studio', baseUrl, {
      includeModelProps: true,
    })
    const sample = models.find((m) => m.id.endsWith('sample-35b-gguf'))!
    expect(sample.vision).toBe(true)
    expect(sample.reasoning).toEqual({ effortLevels: ['low', 'high', 'xhigh'] })
    // The template, the path and the media marker never cross, in any row.
    expect(JSON.stringify(models)).not.toContain('SANITISED')
    expect(models.filter((m) => m.reasoning)).toHaveLength(1)
  })

  it('leaves models alone when /props 404s, names another model, or was not asked for', async () => {
    const plain = await start({ '/v1/models': fixtures.studioModels })
    const other = await start({
      '/v1/models': fixtures.studioModels,
      '/props': { ...fixtures.studioProps, model_alias: 'someone/else' },
    })
    for (const [baseUrl, options] of [
      [plain, { includeModelProps: true }],
      [other, { includeModelProps: true }],
      [other, {}],
    ] as const) {
      const { models } = await probeLocalEndpoint('custom', 'studio', baseUrl, options)
      expect(models.every((m) => m.reasoning === undefined && m.vision === undefined)).toBe(true)
    }
  })

  it('reads the Ollama fixture, empty /api/ps included', async () => {
    const baseUrl = await start({
      '/api/tags': fixtures.ollama.tags,
      '/api/ps': fixtures.ollama.ps,
      'POST /api/show': fixtures.ollama.show,
    })
    const { models, servedContextLengths } = await probeLocalEndpoint('ollama', 'ollama', baseUrl)
    expect(models).toEqual([
      {
        id: 'ollama/qwen3:4b',
        name: 'Ollama / qwen3:4b',
        context: { native: 262144 },
        loaded: false,
        vision: false,
        reasoning: {},
        quantization: 'Q4_K_M',
      },
    ])
    expect([...servedContextLengths]).toEqual([])
  })

  it('reads the llama.cpp fixture: engine window, modalities, ftype', async () => {
    const baseUrl = await start({
      '/v1/models': fixtures.llamaCpp.models,
      '/props': fixtures.llamaCpp.props,
    })
    const { models } = await probeLocalEndpoint('custom', 'llamacpp', baseUrl, {
      includeModelProps: true,
    })
    expect(models).toEqual([
      {
        id: 'llamacpp/sample-35b-gguf',
        name: 'llamacpp / sample-35b-gguf',
        context: { served: 262144, native: 1048576 },
        vision: true,
        reasoning: { effortLevels: ['low', 'high', 'xhigh'] },
        quantization: 'Q3_K - Medium',
      },
    ])
  })

  it('reads the documented LM Studio and vLLM shapes (not captures)', async () => {
    const lm = await start({ '/api/v1/models': fixtures.lmStudioDocumented })
    const { models } = await probeLocalEndpoint('lmstudio', 'lmstudio', lm)
    expect(models.find((m) => m.id === 'lmstudio/qwen/qwen4-35b-a3b')).toMatchObject({
      context: { served: 65536, ceiling: 262144 },
      loaded: true,
      vision: true,
      reasoning: { effortLevels: ['off', 'low', 'medium', 'high'] },
      quantization: 'Q4_K_M',
    })
    expect(models.find((m) => m.id === 'lmstudio/small/text-only')).toMatchObject({
      context: { ceiling: 32768 },
      loaded: false,
      vision: false,
    })
    const vllm = await start({ '/v1/models': fixtures.vllmDocumented })
    const probed = await probeLocalEndpoint('vllm', 'vllm', vllm)
    // Loaded, because a vLLM list is a list of what's running — and
    // nothing else, because vLLM volunteers nothing else.
    expect(probed.models).toEqual([
      { id: 'vllm/qwen3-8b', name: 'vLLM / qwen3-8b', context: { served: 32768 }, loaded: true },
    ])
  })

  it('drops hostile strings and conflicting duplicates instead of quoting them', async () => {
    const baseUrl = await start({
      '/v1/models': {
        data: [
          {
            id: 'hostile',
            display_name: 'Nice\u0000\u001b[31m Name',
            quant: 'x'.repeat(200),
            context_length: 32768,
            architecture: { input_modalities: ['text'] },
          },
          { id: 'twice', context_length: 65536, loaded: true, quant: 'Q4_K_M' },
          { id: 'twice', context_length: 32768, loaded: true, quant: 'Q8_0' },
          { id: 'twice', loaded: false },
          { id: 'unloaded-claim', context_length: 131072, loaded: false, max_context_length: 262144 },
        ],
      },
      '/props': {
        model_alias: 'hostile',
        modalities: { vision: 'yes' },
        chat_template_caps: {
          supports_reasoning_effort: true,
          reasoning_effort_levels: [
            'low',
            'HIGH',
            'a b',
            '<script>',
            'low',
            'high',
            'xhigh',
            'max',
            'ultra',
            'mega',
            'hyper',
            'giga',
            'tera',
          ],
        },
      },
    })
    const { models } = await probeLocalEndpoint('custom', 'local', baseUrl, {
      includeModelProps: true,
    })
    const byId = new Map(models.map((m) => [m.id, m]))
    const hostile = byId.get('local/hostile')!
    expect(hostile.name).not.toMatch(/[\x00-\x1f\x7f]/)
    expect(hostile.quantization).toBeUndefined()
    // A string "yes" isn't a boolean the server stated, so the
    // modalities list from /v1/models still stands.
    expect(hostile.vision).toBe(false)
    expect(hostile.reasoning?.effortLevels).toHaveLength(8)
    expect(hostile.reasoning?.effortLevels?.slice(0, 3)).toEqual(['low', 'high', 'xhigh'])
    // Duplicates: the window takes the smaller claim, since a request
    // can land on either; loaded and quantization have no safe
    // direction, so disagreement means the hub doesn't know.
    expect(byId.get('local/twice')).toEqual({
      id: 'local/twice',
      name: 'local / twice',
      context: { served: 32768 },
    })
    // Nothing is allocated for an unloaded model, whatever it claims.
    expect(byId.get('local/unloaded-claim')?.context).toEqual({ ceiling: 262144 })
  })

  it("carries facts to stored models the endpoint still lists, and none to the rest", async () => {
    const baseUrl = await start({
      '/v1/models': fixtures.studioModels,
      '/props': fixtures.studioProps,
    })
    const merged = await mergeLocalProvidersIntoDiscovery(
      [],
      [{
        org_id: 'o', device_id: 'd', provider: 'studio', kind: 'custom', base_url: baseUrl,
        models_json: JSON.stringify(['example/sample-35b-gguf', 'gone/model']),
        api_key_ciphertext: null, delivered_at: null, delivered_sha256: null,
        created_at: '', updated_at: '',
      }],
      true,
    )
    expect(merged[0]?.models[0]).toMatchObject({
      context: { served: 549120, native: 1048576 },
      vision: true,
      reasoning: { effortLevels: ['low', 'high', 'xhigh'] },
    })
    // Last week's window isn't a fact about today's server.
    expect(merged[0]?.models[1]).toEqual({ id: 'studio/gone/model', name: 'studio / gone/model' })
  })
})

/* ------------------------------------------------------------ pure helpers */

const model = (facts: Partial<ProviderModel>): ProviderModel => ({
  id: 'local/m',
  name: 'local / m',
  ...facts,
})

describe('the meter and the switch warning', () => {
  it('labels every number it shows', () => {
    const loaded = model({
      context: { served: 549120, native: 1048576 },
      loaded: true,
      vision: true,
      reasoning: { effortLevels: ['low', 'high'] },
      quantization: 'Q4_K_M',
    })
    expect(modelOptionSuffix(loaded)).toBe(' · 549k loaded')
    expect(modelFactsLine(loaded)).toBe(
      '549k context loaded · 1M native · vision · reasoning (low/high) · Q4_K_M',
    )
    expect(modelOptionSuffix(model({ context: { ceiling: 262144 }, loaded: false }))).toBe(
      ' · 256k max · not loaded',
    )
    expect(modelOptionSuffix(model({}))).toBe('')
    expect(modelFactsLine(model({}))).toBe('')
  })

  it('picks denominators in order and says unknown plainly', () => {
    const last = { used: 40000, size: 200000, model: 'a/m', recordedAt: '2026-12-18T00:00:00Z' }
    // The agent's own window outranks a probe, and wording says "Last reported run" with timestamp.
    const withWindow = contextMeterReading({ last, served: 131072, currentModel: 'a/m' })
    expect(withWindow).toMatchObject({
      percent: 20,
      stale: false,
    })
    expect(withWindow.text).toContain('Last reported run')
    expect(withWindow.text).toContain('2026-12-18 00:00 UTC')
    expect(
      contextMeterReading({ last: { ...last, size: null }, served: 131072, currentModel: 'a/m' })
        .percent,
    ).toBe(31)
    // A size only the hub knows does not decide when the agent compacts.
    expect(
      contextMeterReading({ last: { ...last, size: null }, served: 131072, currentModel: 'a/m' }),
    ).toMatchObject({ size: 131072, agentSize: null })
    expect(withWindow.agentSize).toBe(last.size)
    // No denominator: a numerator, never an invented percentage.
    const bare = contextMeterReading({ last: { ...last, size: null }, currentModel: 'a/m' })
    expect(bare.percent).toBeNull()
    expect(bare.text).toContain("Last reported run used 40k context (the model's full size is unknown)")
    expect(bare.text).toContain('2026-12-18 00:00 UTC')
    // A different model now chosen gets named, not quietly adopted.
    const stale = contextMeterReading({ last, currentModel: 'b/other' })
    expect(stale.stale).toBe(true)
    expect(stale.text).toContain('from a/m, not the model now chosen')
    expect(contextMeterReading({ last: null }).text).toContain('No run context yet')
    const unknownWithTs = contextMeterReading({ last: { ...last, used: null } }).text
    expect(unknownWithTs).toContain('Last reported run')
    expect(unknownWithTs).toContain('2026-12-18 00:00 UTC')
    expect(unknownWithTs).toContain("didn't report it")
  })

  it('warns only on certainty', () => {
    const cases: Array<[number | null, ProviderModel | undefined, string | null]> = [
      [null, model({ context: { served: 8192 } }), null],
      [0, model({ context: { served: 8192 } }), null],
      [180000, undefined, null],
      [180000, model({}), null],
      [180000, model({ context: { served: 32768 } }), 'served'],
      [32768, model({ context: { served: 32768 } }), null],
      [180000, model({ context: { served: 262144, native: 32768 } }), null],
      // No served window: the ceiling binds, however far the weights stretch.
      [180000, model({ context: { ceiling: 131072, native: 1048576 } }), 'upper-bound'],
      // …and below the ceiling the server might load it big enough,
      // even past the native window. The hub doesn't know, so it asks nothing.
      [100000, model({ context: { ceiling: 262144, native: 65536 } }), null],
      // Native training window alone is NOT a hard bound: never warns.
      [180000, model({ context: { native: 131072 } }), null],
      [100000, model({ context: { native: 131072 } }), null],
    ]
    for (const [used, target, kind] of cases) {
      expect(modelSwitchWarning(used, target)?.kind ?? null).toBe(kind)
    }
    // The dialog has to carry the fresh-session fact, because that's
    // the misunderstanding it exists inside of.
    expect(modelSwitchWarning(180000, model({ context: { served: 32768 } }))?.message).toContain(
      "won't truncate the transcript",
    )
  })

  it('detects open markdown/artifact fences so compaction notes never bisect an artifact', async () => {
    const { hasOpenMarkdownFence } = await import('../src/routes/chat.js')
    expect(hasOpenMarkdownFence('plain text')).toBe(false)
    expect(hasOpenMarkdownFence('Intro\n```document\n# Title\nBody')).toBe(true)
    expect(hasOpenMarkdownFence('Intro\n```document\n# Title\nBody\n```\nAfter')).toBe(false)
    expect(hasOpenMarkdownFence('Intro\n~~~~sheet\na,b\n1,2')).toBe(true)
    expect(hasOpenMarkdownFence('Intro\n~~~~sheet\na,b\n1,2\n~~~\nstill open')).toBe(true)
    expect(hasOpenMarkdownFence('Intro\n~~~~sheet\na,b\n1,2\n~~~~\nclosed')).toBe(false)
  })
})

/* ------------------------------------------------------------- compaction */

async function runAgent(scenario: string): Promise<StreamEvent[]> {
  const events: StreamEvent[] = []
  const harness = new AcpHarness({
    command: `"${process.execPath}" "${AGENT}" --scenario=${scenario}`,
  })
  await harness.start({ conversationId: 'c1', text: 'work' }, (event) => events.push(event))
  return events
}

describe('compaction through the fake agent', () => {
  it('advertises the capability, ends once, keeps no summary, and lets context fall', async () => {
    const events = await runAgent('compaction')
    expect(JSON.stringify(events)).not.toContain('SECRET-SUMMARY')
    expect(events.filter((e) => e.type === 'compaction')).toEqual([
      { type: 'compaction', id: 'compact-1', status: 'in_progress' },
      {
        type: 'compaction',
        id: 'compact-1',
        status: 'completed',
        usedBefore: 180000,
        usedAfter: 40000,
      },
    ])
    expect(events.filter((e) => e.type === 'context')).toEqual([
      { type: 'context', used: 180000, size: 200000 },
      { type: 'context', used: 40000, size: 200000 },
    ])
    // Context is a level: the recorded usage is where the run ended,
    // not the peak before the compaction. Tokens still take the largest.
    const usage = events.find((e) => e.type === 'usage')
    expect(usage).toMatchObject({
      usage: { contextUsed: 40000, contextSize: 200000, inputTokens: 5000, outputTokens: 500 },
    })
  })

  it('shows no numbers when no reports bracketed the compaction', async () => {
    const events = await runAgent('compaction-unbracketed')
    expect(events.filter((e) => e.type === 'compaction')).toEqual([
      { type: 'compaction', id: 'compact-1', status: 'in_progress' },
      { type: 'compaction', id: 'compact-1', status: 'completed' },
    ])
    // Order didn't pay for the wait: the ending precedes the text after it.
    const types = events.map((e) => (e.type === 'message.delta' ? e.text : e.type))
    expect(types.indexOf('compaction')).toBeLessThan(types.indexOf('After it.'))
  })
})

/* ------------------------------------------------------------------- chat */

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

describe('the conversation context endpoint and the transcript note', () => {
  let app: FastifyInstance
  let db: Db
  const savedCommand = process.env.ACP_COMMAND

  afterEach(async () => {
    if (savedCommand === undefined) delete process.env.ACP_COMMAND
    else process.env.ACP_COMMAND = savedCommand
    await app?.close()
    await db?.close()
  })

  async function setup() {
    db = await createTestDb()
    app = Fastify({ forceCloseConnections: true })
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerDeviceRoutes(app, db)
    registerConversationRoutes(app, db)
    registerChatRoutes(app, db)
    registerUsageRoutes(app, db)
    await app.ready()
    const register = async (email: string): Promise<TestUser> => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email, password: 'password12345', name: email },
      })
      const body = res.json() as any
      return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
    }
    const alice = await register('alice@example.com')
    const bob = await register('bob@example.com')
    const carol = await register('carol@example.com')
    for (const user of [bob, carol]) {
      await db.run('DELETE FROM memberships WHERE user_id = $1', [user.id])
      await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
        alice.orgId,
        user.id,
        'member',
      ])
    }
    const device = (
      await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: alice.cookie },
        payload: { name: 'Mac', kind: 'local' },
      })
    ).json() as any
    const conversation = (
      await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: alice.cookie },
        payload: { deviceId: device.id, harness: 'opencode' },
      })
    ).json() as any
    return { alice, bob, carol, conversation }
  }

  const get = (user: TestUser, url: string) =>
    app.inject({ method: 'GET', url, headers: { cookie: user.cookie } })

  it('serves the latest row with nulls, to the creator and sharees only', async () => {
    const { alice, bob, carol, conversation } = await setup()
    const url = `/api/conversations/${conversation.id}/context`
    // No run yet is nulls, not a 404 and not zeros.
    expect((await get(alice, url)).json()).toEqual({
      used: null,
      size: null,
      model: null,
      recordedAt: null,
    })
    const insert = (used: number, size: number | null, at: string, model = 'anthropic/m') =>
      db.run(
        `INSERT INTO usage_events (id, org_id, conversation_id, user_id, model, input_tokens,
           context_used, context_size, created_at)
         VALUES ($1,$2,$3,$4,$5,10,$6,$7,$8)`,
        [newId(), alice.orgId, conversation.id, alice.id, model, used, size, at],
      )
    await insert(180000, 200000, '2026-12-18T00:00:00.000Z')
    await insert(40000, 200000, '2026-12-18T01:00:00.000Z')
    expect((await get(alice, url)).json()).toEqual({
      used: 40000,
      size: 200000,
      model: 'anthropic/m',
      recordedAt: '2026-12-18T01:00:00.000Z',
    })
    // For a local model the same number is only OpenCode's stand-in.
    await insert(18000, 200000, '2026-12-18T01:30:00.000Z', 'unsloth/m')
    expect((await get(alice, url)).json()).toMatchObject({ used: 18000, size: null })
    // The aggregate doesn't sum levels into a meaningless total.
    const aggregate = (await get(alice, `/api/usage?conversationId=${conversation.id}`)).json()
    expect(aggregate.contextUsed).toBe(0)
    expect(aggregate.inputTokens).toBe(30)
    // A later run that reported no context wins, honestly: the older
    // reading doesn't get served as the current one.
    await insert(0, null, '2026-12-18T02:00:00.000Z')
    expect((await get(alice, url)).json()).toMatchObject({ used: null, size: null })

    expect((await get(bob, url)).statusCode).toBe(404)
    await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/share`,
      headers: { cookie: alice.cookie },
      payload: { userId: bob.id },
    })
    expect((await get(bob, url)).statusCode).toBe(200)
    expect((await get(carol, url)).statusCode).toBe(404)
  })

  it('writes the compaction note once, between the segments it split', async () => {
    const { alice, conversation } = await setup()
    process.env.ACP_COMMAND = `"${process.execPath}" "${AGENT}" --scenario=compaction`
    const started = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conversation.id}/prompt`,
      headers: { cookie: alice.cookie },
      payload: { text: 'do the work' },
    })
    expect(started.statusCode).toBe(202)
    let messages: any[] = []
    for (let i = 0; i < 200; i += 1) {
      messages = (await get(alice, `/api/conversations/${conversation.id}/messages`)).json()
      if (messages.some((m) => m.content.includes('After it.'))) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'system', 'assistant'])
    expect(messages[1].content).toContain('Before the compaction.')
    expect(messages[2].content).toContain('compacted this run')
    expect(messages[2].content).toContain('180k → 40k')
    expect(JSON.stringify(messages)).not.toContain('SECRET-SUMMARY')
    // The recorded reading is the level the run ended at, window included.
    const context = (await get(alice, `/api/conversations/${conversation.id}/context`)).json()
    expect(context).toMatchObject({ used: 40000, size: 200000 })
  })
})
