import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { DeviceLocalProvider, DeviceProviders } from '@morehelm/shared'
import { checkQueue, computerProblem, modelSources } from '../apps/web/src/computer-models.ts'

const model = (id: string) => ({ id, name: id })
const server = (extra: Partial<DeviceLocalProvider> = {}): DeviceLocalProvider => ({
  deviceId: 'd1',
  provider: 'ollama',
  kind: 'ollama',
  baseUrl: 'http://127.0.0.1:11434',
  models: [],
  hasApiKey: false,
  delivered: false,
  deliveredStale: false,
  defaultBaseUrl: null,
  ...extra,
})
const listed = (extra: Partial<DeviceProviders> = {}): DeviceProviders => ({
  deviceId: 'd1',
  defaultModel: null,
  providers: [
    {
      id: 'opencode',
      name: 'OpenCode',
      available: true,
      models: [model('opencode/free'), model('openai/gpt-5'), model('ollama/qwen'), model('ollama/qwen')],
    },
    { id: 'shared-lab', name: 'Lab (Shared)', available: true, models: [model('shared-lab/a/b')] },
  ],
  ...extra,
})

test("a remote computer's one agent row is split by where each model comes from", () => {
  const sources = modelSources(true, listed(), [server({ delivered: true })], [])
  assert.deepEqual(
    sources.map((s) => [s.id, s.name, s.from, s.models.length]),
    [
      ['ollama', 'Ollama', 'Model server at http://127.0.0.1:11434', 1],
      ['opencode', 'OpenCode', 'Comes with OpenCode', 1],
      ['openai', 'OpenAI', 'Set up on this computer', 1],
      ['shared-lab', 'Lab', 'Shared with the workspace', 1],
    ],
  )
})

test('a saved key is offered to a remote computer only when it has none of its own', () => {
  const credentials = [
    { provider: 'anthropic', hubStored: true, delivered: false, deviceModels: 0 },
    { provider: 'openai', hubStored: true, delivered: false, deviceModels: 1 },
    { provider: 'groq', hubStored: false, delivered: true, deviceModels: 0 },
  ]
  const keys = (remote: boolean, error?: string) =>
    modelSources(remote, listed({ credentials, error }), [], [])
      .filter((s) => s.key)
      .map((s) => s.id)
  // groq: cleared here but still on the computer, so it must stay removable.
  assert.deepEqual(keys(true), ['anthropic', 'groq'])
  assert.deepEqual(keys(true, 'open-terminal is unreachable'), ['groq'])
  assert.deepEqual(keys(false), [])
})

test('a key replaced after it was sent is marked as changed on that computer', () => {
  const sent = (updatedAt: string) =>
    modelSources(
      true,
      listed({
        credentials: [
          {
            provider: 'anthropic',
            hubStored: true,
            delivered: true,
            deliveredAt: '2026-01-02T00:00:00.000Z',
            deviceModels: 1,
          },
        ],
      }),
      [],
      [{ provider: 'anthropic', updatedAt }],
    ).find((s) => s.key)?.stale
  assert.equal(sent('2026-01-01T00:00:00.000Z'), false)
  assert.equal(sent('2026-01-03T00:00:00.000Z'), true)
})

test('a server that is not on the computer yet shows its saved models without counting them', () => {
  const custom = server({ provider: 'llamacpp', kind: 'custom', models: ['alpha', 'lab/beta'] })
  const [saved] = modelSources(true, listed(), [custom], [])
  assert.deepEqual(saved?.models.map((m) => m.id), ['llamacpp/alpha', 'llamacpp/lab/beta'])
  assert.equal(saved?.savedOnly, true)
  const [reported] = modelSources(
    true,
    listed({
      providers: [
        { id: 'opencode', name: 'OpenCode', available: true, models: [model('llamacpp/alpha')] },
      ],
    }),
    [{ ...custom, delivered: true }],
    [],
  )
  assert.deepEqual(reported?.models.map((m) => m.id), ['llamacpp/alpha'])
  assert.equal(reported?.savedOnly, false)
})

test('computers are checked a few at a time, and never twice at once', async () => {
  const started: string[] = []
  const finish = new Map<string, () => void>()
  const outdated: string[] = []
  const check = checkQueue(2, async (id, isOutdated) => {
    started.push(id)
    await new Promise<void>((resolve) => finish.set(id, resolve))
    if (isOutdated()) outdated.push(id)
  })
  const done = async (id: string) => {
    finish.get(id)!()
    await new Promise((resolve) => setImmediate(resolve))
  }
  for (const id of ['a', 'b', 'c', 'd']) check(id)
  assert.deepEqual(started, ['a', 'b'])
  check('d', true) // someone is waiting for this one: do not queue it behind slow computers
  assert.deepEqual(started, ['a', 'b', 'd'])
  check('b') // everything is checked again: the answer on its way is still worth showing
  check('a', true) // this one changed, so the answer on its way is old
  await done('a')
  assert.deepEqual(outdated, ['a'])
  assert.deepEqual(started, ['a', 'b', 'd', 'a'])
  await done('b')
  await done('d')
  assert.deepEqual(started, ['a', 'b', 'd', 'a', 'c'])
  await done('a')
  assert.deepEqual(started, ['a', 'b', 'd', 'a', 'c', 'b'])
  assert.deepEqual(outdated, ['a'])
})

test('an unreachable computer keeps its saved servers and drops what it cannot run', () => {
  const sources = modelSources(true, listed({ error: 'open-terminal is unreachable' }), [server()], [])
  assert.deepEqual(sources.map((s) => s.id), ['ollama'])
  assert.deepEqual(modelSources(true, null, [server()], []).map((s) => s.id), ['ollama'])
})

test('an agent that cannot run says so, and one with nothing to offer adds no line', () => {
  const agent = (available: boolean) =>
    modelSources(
      true,
      listed({
        providers: [
          { id: 'opencode', name: 'OpenCode', available, models: [], ...(available ? {} : { error: 'not installed' }) },
        ],
      }),
      [],
      [],
    )
  assert.deepEqual(agent(false).map((s) => [s.name, s.problem]), [['OpenCode', 'not installed']])
  assert.deepEqual(agent(true), [])
})

test('a computer problem is one plain sentence', () => {
  for (const [error, expected] of [
    ['open-terminal is unreachable: connect ECONNREFUSED 127.0.0.1:9', /can’t reach this computer/],
    ['open-terminal rejected the device token (HTTP 401)', /refused the saved token/],
    ['device is disconnected; reconnect it first', /Reconnect it in Devices/],
    ['OpenCode is not installed on the hub (opencode acp not found)', /Install it/],
    ['model discovery timed out; is OpenCode responding on the hub?', /OpenCode did not answer in time/],
    ['No models are available', /Use Add models/],
    ['something new', /couldn’t list the models/],
  ] as const) {
    assert.match(computerProblem(error), expected)
    assert.doesNotMatch(computerProblem(error), /ECONN|HTTP/)
  }
})
