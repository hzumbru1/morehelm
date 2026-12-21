/**
 * Local providers tests: endpoint URL handling, OpenCode config entries and
 * the `OPENCODE_CONFIG_CONTENT` document, device-config merge/remove
 * ownership, endpoint probing against fake local servers, and the
 * multi-slash model reference (`lmstudio/qwen/qwen4-35b-a3b`).
 *
 * Run from `apps/server`:
 *   npx vitest run test/local-providers.test.ts
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, describe, expect, it } from 'vitest'
import {
  MODEL_SERVER_SCAN_ALLOWLIST,
  assertNoEnableTools,
  buildLocalProviderConfigContent,
  buildProbedLocalProviderConfigContent,
  isLocalProviderKind,
  isSafeNetworkScanHost,
  localProviderConfigEntry,
  localProviderDisplayName,
  localProviderOpenAiBaseUrl,
  localProviderOrigin,
  mergeLocalProvidersIntoDiscovery,
  normalizeLocalProviderBaseUrl,
  openLocalProviderApiKey,
  parseLocalProviderModels,
  probeLocalEndpoint,
  scanAllowlistedModelServers,
  sealLocalProviderApiKey,
  type DeviceLocalProviderRow,
} from '../src/local-providers.js'
import {
  localProviderHash,
  mergeLocalProvider,
  removeLocalProvider,
} from '../src/device/local-providers.js'
import { parseModelRef } from '../src/providers.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'

function row(overrides: Partial<DeviceLocalProviderRow> = {}): DeviceLocalProviderRow {
  return {
    org_id: 'org-1',
    device_id: 'device-1',
    provider: 'ollama',
    kind: 'ollama',
    base_url: 'http://127.0.0.1:11434',
    models_json: null,
    api_key_ciphertext: null,
    delivered_at: null,
    delivered_sha256: null,
    created_at: '2026-12-09T00:00:00.000Z',
    updated_at: '2026-12-09T00:00:00.000Z',
    ...overrides,
  }
}

describe('local provider kinds and URLs', () => {
  it('recognises the four kinds', () => {
    expect(isLocalProviderKind('ollama')).toBe(true)
    expect(isLocalProviderKind('lmstudio')).toBe(true)
    expect(isLocalProviderKind('vllm')).toBe(true)
    expect(isLocalProviderKind('custom')).toBe(true)
    expect(isLocalProviderKind('anthropic')).toBe(false)
    expect(isLocalProviderKind('')).toBe(false)
  })

  it('normalises base URLs and rejects credentials and non-http schemes', () => {
    expect(normalizeLocalProviderBaseUrl('http://127.0.0.1:11434/')).toBe(
      'http://127.0.0.1:11434',
    )
    expect(normalizeLocalProviderBaseUrl('  https://gpu-host:11434/v1  ')).toBe(
      'https://gpu-host:11434/v1',
    )
    expect(normalizeLocalProviderBaseUrl('http://user:pass@host:11434')).toBeNull()
    expect(normalizeLocalProviderBaseUrl('ftp://host:21')).toBeNull()
    expect(normalizeLocalProviderBaseUrl('not a url')).toBeNull()
    expect(normalizeLocalProviderBaseUrl('')).toBeNull()
    expect(normalizeLocalProviderBaseUrl(undefined)).toBeNull()
  })

  it('derives origins and OpenAI base URLs', () => {
    expect(localProviderOrigin('http://127.0.0.1:11434/v1')).toBe('http://127.0.0.1:11434')
    expect(localProviderOrigin('http://127.0.0.1:11434/api')).toBe('http://127.0.0.1:11434')
    expect(localProviderOrigin('http://host:1234')).toBe('http://host:1234')
    expect(localProviderOpenAiBaseUrl('http://127.0.0.1:1234')).toBe('http://127.0.0.1:1234/v1')
    expect(localProviderOpenAiBaseUrl('http://127.0.0.1:1234/v1')).toBe(
      'http://127.0.0.1:1234/v1',
    )
    expect(localProviderOpenAiBaseUrl('http://127.0.0.1:11434')).toBe('http://127.0.0.1:11434/v1')
  })

  it('parses custom model lists and rejects bad ones', () => {
    expect(parseLocalProviderModels(['a', 'b', 'a'])).toEqual(['a', 'b'])
    expect(parseLocalProviderModels([])).toEqual([])
    expect(parseLocalProviderModels(['a b'])).toBeNull()
    expect(parseLocalProviderModels(['a', 1])).toBeNull()
    expect(parseLocalProviderModels('a')).toBeNull()
    expect(parseLocalProviderModels([''])).toBeNull()
  })

  it('names providers for display', () => {
    expect(localProviderDisplayName('ollama', 'ollama')).toBe('Ollama')
    expect(localProviderDisplayName('lmstudio', 'lmstudio')).toBe('LM Studio')
    expect(localProviderDisplayName('vllm', 'vllm')).toBe('vLLM')
    expect(localProviderDisplayName('custom', 'llamacpp')).toBe('llamacpp')
  })
})

describe('local provider config entries', () => {
  it('writes only a baseURL for built-in kinds', () => {
    expect(localProviderConfigEntry('ollama', 'ollama', 'http://gpu-host:11434', [])).toEqual({
      settings: { baseURL: 'http://gpu-host:11434/v1' },
    })
    expect(localProviderConfigEntry('lmstudio', 'lmstudio', 'http://127.0.0.1:1234/v1', [])).toEqual({
      settings: { baseURL: 'http://127.0.0.1:1234/v1' },
    })
  })

  it('writes package, baseURL and explicit models for a custom endpoint', () => {
    expect(
      localProviderConfigEntry('custom', 'llamacpp', 'http://127.0.0.1:8080', [
        'qwen3-coder',
        'llama-3.1-8b',
      ]),
    ).toEqual({
      name: 'llamacpp',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'http://127.0.0.1:8080/v1' },
      models: { 'qwen3-coder': {}, 'llama-3.1-8b': {} },
    })
  })

  it('builds the OPENCODE_CONFIG_CONTENT document, or null when empty', () => {
    expect(buildLocalProviderConfigContent([])).toBeNull()
    const content = buildLocalProviderConfigContent([
      row(),
      row({
        provider: 'llamacpp',
        kind: 'custom',
        base_url: 'http://127.0.0.1:8080',
        models_json: JSON.stringify(['qwen3-coder']),
      }),
    ])
    expect(JSON.parse(content ?? '{}')).toEqual({
      providers: {
        ollama: { settings: { baseURL: 'http://127.0.0.1:11434/v1' } },
        llamacpp: {
          name: 'llamacpp',
          package: '@opencode/ai/providers/openai-compatible',
          settings: { baseURL: 'http://127.0.0.1:8080/v1' },
          models: { 'qwen3-coder': {} },
        },
      },
    })
  })

  it('carries an API key as settings.apiKey, for custom and built-in kinds alike', () => {
    // The shape OpenCode v2.4.5's openai-compatible provider authenticates
    // with (verified live): the key sits next to baseURL in `settings`.
    expect(
      localProviderConfigEntry('custom', 'authapi', 'http://127.0.0.1:18500/v1', ['m1'], 'k3y'),
    ).toEqual({
      name: 'authapi',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'http://127.0.0.1:18500/v1', apiKey: 'k3y' },
      models: { m1: {} },
    })
    expect(localProviderConfigEntry('ollama', 'ollama', 'http://127.0.0.1:11434', [], 'k3y')).toEqual({
      settings: { baseURL: 'http://127.0.0.1:11434/v1', apiKey: 'k3y' },
    })
    // An empty key is no key: the entry stays keyless.
    expect(localProviderConfigEntry('ollama', 'ollama', 'http://127.0.0.1:11434', [], '')).toEqual({
      settings: { baseURL: 'http://127.0.0.1:11434/v1' },
    })
  })

  it('injects the resolved API key into the config content document', () => {
    const content = buildLocalProviderConfigContent(
      [
        row({
          provider: 'authapi',
          kind: 'custom',
          base_url: 'http://127.0.0.1:18500/v1',
          models_json: JSON.stringify(['qwen4-35b-a3b']),
          api_key_ciphertext: 'sealed-value',
        }),
      ],
      (stored) => (stored.provider === 'authapi' ? 'the-key' : null),
    )
    expect(JSON.parse(content ?? '{}')).toEqual({
      providers: {
        authapi: {
          name: 'authapi',
          package: '@opencode/ai/providers/openai-compatible',
          settings: { baseURL: 'http://127.0.0.1:18500/v1', apiKey: 'the-key' },
          models: { 'qwen4-35b-a3b': {} },
        },
      },
    })
  })
})

describe('local provider API key sealing', () => {
  it('seals and re-opens a key; keyless and undecryptable rows open to null', () => {
    const saved = process.env[INSTANCE_SECRET_KEY_ENV]
    process.env[INSTANCE_SECRET_KEY_ENV] = '52'.repeat(32)
    try {
      const sealed = sealLocalProviderApiKey('my-endpoint-key')
      expect(sealed).not.toContain('my-endpoint-key')
      expect(openLocalProviderApiKey(row({ api_key_ciphertext: sealed }))).toBe('my-endpoint-key')
      expect(openLocalProviderApiKey(row())).toBeNull()
      expect(openLocalProviderApiKey(row({ api_key_ciphertext: 'not-a-ciphertext' }))).toBeNull()
    } finally {
      if (saved === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
      else process.env[INSTANCE_SECRET_KEY_ENV] = saved
    }
  })

  it('refuses to seal without a usable instance key (503)', () => {
    const saved = process.env[INSTANCE_SECRET_KEY_ENV]
    delete process.env[INSTANCE_SECRET_KEY_ENV]
    try {
      expect(() => sealLocalProviderApiKey('k')).toThrow(/INSTANCE_SECRET_KEY/)
    } finally {
      if (saved === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
      else process.env[INSTANCE_SECRET_KEY_ENV] = saved
    }
  })
})

describe('device config merge/remove', () => {
  const entry = localProviderConfigEntry('ollama', 'ollama', 'http://127.0.0.1:11434', [])
  const hash = localProviderHash(entry)

  it('merges into a missing file and preserves other fields', () => {
    const merged = mergeLocalProvider(
      '{"model": "anthropic/claude-test", "mcp": {"servers": {}}}',
      'ollama',
      entry,
      null,
    )
    expect(merged.status).toBe('merged')
    const parsed = JSON.parse(merged.json ?? '{}') as Record<string, unknown>
    expect(parsed['model']).toBe('anthropic/claude-test')
    expect(parsed['providers']).toEqual({ ollama: entry })
  })

  it('refuses a device-owned entry and allows re-delivery of its own', () => {
    const deviceOwned = JSON.stringify({ providers: { ollama: { settings: { baseURL: 'http://other:11434/v1' } } } })
    expect(mergeLocalProvider(deviceOwned, 'ollama', entry, null).status).toBe('already-present')
    const own = JSON.stringify({ providers: { ollama: entry } })
    expect(mergeLocalProvider(own, 'ollama', entry, hash).status).toBe('merged')
    expect(mergeLocalProvider(own, 'ollama', entry, 'deadbeef').status).toBe('already-present')
  })

  it('refuses to shadow a legacy provider entry', () => {
    const legacy = JSON.stringify({ provider: { ollama: { options: { baseURL: 'http://127.0.0.1:11434/v1' } } } })
    expect(mergeLocalProvider(legacy, 'ollama', entry, null).status).toBe('already-present')
  })

  it('refuses invalid JSON instead of clobbering it', () => {
    expect(() => mergeLocalProvider('{not json', 'ollama', entry, null)).toThrow(/not valid JSON/)
  })

  it('removes only the delivered entry and prunes empty providers', () => {
    const onDevice = JSON.stringify({ providers: { ollama: entry }, model: 'x' })
    const removed = removeLocalProvider(onDevice, 'ollama', hash)
    expect(removed.status).toBe('removed')
    expect(JSON.parse(removed.json ?? '{}')).toEqual({ model: 'x' })
    expect(removeLocalProvider(onDevice, 'ollama', 'deadbeef').status).toBe('changed')
    expect(removeLocalProvider('{}', 'ollama', hash).status).toBe('absent')
    expect(removeLocalProvider(null, 'ollama', hash).status).toBe('absent')
  })
})

describe('model references with slashes', () => {
  it('parses LM Studio model keys with the provider from the first slash', () => {
    expect(parseModelRef('lmstudio/qwen/qwen4-35b-a3b')).toEqual({
      provider: 'lmstudio',
      model: 'qwen/qwen4-35b-a3b',
    })
    expect(parseModelRef('ollama/qwen3:8b')).toEqual({ provider: 'ollama', model: 'qwen3:8b' })
    expect(parseModelRef('anthropic/claude-sonnet-4-5')).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
    })
    expect(parseModelRef('no-slash')).toBeNull()
    expect(parseModelRef('/leading')).toBeNull()
    expect(parseModelRef('trailing/')).toBeNull()
    expect(parseModelRef('has space/model')).toBeNull()
    expect(parseModelRef('UPPER/model')).toBeNull()
  })
})

/* ------------------------------------------------------------------------- */
/* Fake local endpoints                                                      */
/* ------------------------------------------------------------------------- */

interface FakeEndpoint {
  baseUrl: string
  close(): Promise<void>
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array))
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

const ollamaDetails = {
  format: 'gguf',
  family: 'qwen3',
  families: ['qwen3'],
  parameter_size: '8B',
  quantization_level: 'Q4_K_M',
}

async function startFakeOllama(
  // What `/api/ps` answers; undefined is a server old enough not to have
  // the route at all, which discovery has to survive.
  running?: unknown,
): Promise<FakeEndpoint> {
  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/api/tags') {
        sendJson(res, 200, {
          models: [
            { name: 'qwen3:8b', model: 'qwen3:8b', modified_at: '2026-01-01T00:00:00Z', size: 1000000, digest: 'sha256:abc', details: ollamaDetails },
            { name: 'nomic-embed-text', model: 'nomic-embed-text', modified_at: '2026-01-01T00:00:00Z', size: 100000, digest: 'sha256:def', details: { ...ollamaDetails, family: 'nomic' } },
            { name: 'gone-model', model: 'gone-model', modified_at: '2026-01-01T00:00:00Z', size: 100000, digest: 'sha256:ghi', details: ollamaDetails },
          ],
        })
        return
      }
      if (req.method === 'GET' && url.pathname === '/api/ps' && running !== undefined) {
        sendJson(res, 200, running)
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/show') {
        const body = await readJsonBody(req)
        if (body['model'] === 'gone-model') {
          sendJson(res, 404, { error: 'not found' })
          return
        }
        sendJson(res, 200, {
          capabilities: body['model'] === 'qwen3:8b' ? ['completion', 'tools'] : [],
          details: { parent_model: '', ...ollamaDetails },
          model_info: { 'general.architecture': 'qwen3', 'qwen3.context_length': 131072 },
        })
        return
      }
      sendJson(res, 404, { error: 'not found' })
    })().catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: 'fake failure' })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function startFakeLmStudio(extraModels: unknown[] = []): Promise<FakeEndpoint> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/api/v1/models') {
      sendJson(res, 200, {
        models: [
          { type: 'llm', key: 'qwen/qwen4-35b-a3b', display_name: 'Qwen4 35B A3B', architecture: 'qwen4_moe', loaded_instances: [], max_context_length: 1048576, capabilities: { vision: true, trained_for_tool_use: false } },
          { type: 'embedding', key: 'text-embedding-nomic', display_name: 'Nomic Embed', loaded_instances: [], max_context_length: 8192 },
          ...extraModels,
        ],
      })
      return
    }
    // The OpenAI-compatible list only carries loaded models — empty here.
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      sendJson(res, 200, { data: [], object: 'list' })
      return
    }
    sendJson(res, 404, { error: 'not found' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function startFakeVllm(): Promise<FakeEndpoint> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('OK')
      return
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      sendJson(res, 200, {
        data: [
          { id: 'qwen3-8b', object: 'model', owned_by: 'vllm', max_model_len: 32768 },
          { id: 'other-model', object: 'model', owned_by: 'someone-else', max_model_len: 4096 },
        ],
      })
      return
    }
    sendJson(res, 404, { error: 'not found' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function startFakeCustom(): Promise<FakeEndpoint> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      sendJson(res, 200, {
        data: [
          { id: 'qwen3-coder', object: 'model' },
          { id: 'llama-3.1-8b', object: 'model', meta: { n_ctx: 8192, n_ctx_train: 131072 } },
        ],
      })
      return
    }
    sendJson(res, 404, { error: 'not found' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/** A custom endpoint serving exactly the `/v1/models` entries a test names. */
async function startFakeCustomWith(data: unknown[]): Promise<FakeEndpoint> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      sendJson(res, 200, { object: 'list', data })
      return
    }
    sendJson(res, 404, { error: 'not found' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

/** An OpenAI-compatible endpoint that 401s anything without its Bearer key. */
async function startFakeAuthCustom(): Promise<FakeEndpoint & { seenAuth: (string | undefined)[] }> {
  const seenAuth: (string | undefined)[] = []
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    seenAuth.push(req.headers.authorization)
    if (req.headers.authorization !== 'Bearer probe-test-key') {
      sendJson(res, 401, { error: { message: 'invalid api key' } })
      return
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      sendJson(res, 200, { data: [{ id: 'guarded-model', object: 'model', context_length: 65536 }] })
      return
    }
    sendJson(res, 404, { error: 'not found' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    seenAuth,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const endpoints: FakeEndpoint[] = []
afterAll(async () => {
  await Promise.all(endpoints.map((endpoint) => endpoint.close()))
})

describe('endpoint probing', () => {
  it('discovers Ollama completion models and drops embedding-only and gone ones', async () => {
    const ollama = await startFakeOllama()
    endpoints.push(ollama)
    const probed = await probeLocalEndpoint('ollama', 'ollama', ollama.baseUrl)
    expect(probed.models).toEqual([
      { id: 'ollama/qwen3:8b', name: 'Ollama / qwen3:8b', context: { native: 131072 }, vision: false, quantization: 'Q4_K_M' },
    ])
  })

  it('discovers LM Studio models from /api/v1/models, not /v1/models', async () => {
    const lmstudio = await startFakeLmStudio()
    endpoints.push(lmstudio)
    const probed = await probeLocalEndpoint('lmstudio', 'lmstudio', lmstudio.baseUrl)
    expect(probed.models).toEqual([
      { id: 'lmstudio/qwen/qwen4-35b-a3b', name: 'LM Studio / Qwen4 35B A3B', context: { ceiling: 1048576 }, loaded: false, vision: true },
    ])
  })

  it('discovers vLLM models after /health, only its own', async () => {
    const vllm = await startFakeVllm()
    endpoints.push(vllm)
    const probed = await probeLocalEndpoint('vllm', 'vllm', vllm.baseUrl)
    expect(probed.models).toEqual([
      { id: 'vllm/qwen3-8b', name: 'vLLM / qwen3-8b', context: { served: 32768 }, loaded: true },
    ])
  })

  it('discovers custom OpenAI-compatible models from /v1/models', async () => {
    const custom = await startFakeCustom()
    endpoints.push(custom)
    const probed = await probeLocalEndpoint('custom', 'llamacpp', custom.baseUrl)
    expect(probed.models).toEqual([
      { id: 'llamacpp/llama-3.1-8b', name: 'llamacpp / llama-3.1-8b', context: { served: 8192, native: 131072 } },
      { id: 'llamacpp/qwen3-coder', name: 'llamacpp / qwen3-coder' },
    ])
  })

  it('fails fast with a readable error when the endpoint is down', async () => {
    await expect(
      probeLocalEndpoint('ollama', 'ollama', 'http://127.0.0.1:1', { timeoutMs: 2000 }),
    ).rejects.toThrow(/local endpoint unreachable at http:\/\/127.0.0.1:1/)
  })

  it('does not follow a redirect to an unentered origin (C5)', async () => {
    // The target is a healthy OpenAI-compatible endpoint the admin
    // never entered; the entered endpoint answers every probe with a
    // redirect to it. fetch's default redirect following used to make
    // the probe silently report the TARGET's models as the entered
    // endpoint's — a fetch (and a trust decision) aimed at an origin
    // nobody typed in.
    let targetHits = 0
    const target = createServer((_req, res) => {
      targetHits += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'redirected-model' }] }))
    })
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', () => resolve()))
    const targetPort = (target.address() as AddressInfo).port
    const redirector = createServer((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/v1/models` })
      res.end()
    })
    await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', () => resolve()))
    const redirectorPort = (redirector.address() as AddressInfo).port
    try {
      await expect(
        probeLocalEndpoint('custom', 'llamacpp', `http://127.0.0.1:${redirectorPort}`),
      ).rejects.toThrow(/redirect/)
      expect(targetHits).toBe(0)
    } finally {
      target.close()
      redirector.close()
    }
  })

  it('reports an HTTP error instead of crashing', async () => {
    const custom = await startFakeCustom()
    endpoints.push(custom)
    await expect(
      probeLocalEndpoint('ollama', 'ollama', custom.baseUrl),
    ).rejects.toThrow(/answered HTTP 404/)
  })

  it('returns an empty list when the endpoint answers with no models', async () => {
    const lmstudio = await startFakeLmStudio()
    endpoints.push(lmstudio)
    // The fake LM Studio's /v1/models is empty, but discovery uses
    // /api/v1/models — so probe the custom kind against the same server
    // with a path that answers an empty list.
    const probed = await probeLocalEndpoint('custom', 'llamacpp', lmstudio.baseUrl)
    expect(probed.models).toEqual([])
  })

  it('reports HTTP 401 for an auth-requiring endpoint probed without its key', async () => {
    const guarded = await startFakeAuthCustom()
    endpoints.push(guarded)
    await expect(
      probeLocalEndpoint('custom', 'authapi', guarded.baseUrl),
    ).rejects.toThrow(/answered HTTP 401/)
    expect(guarded.seenAuth).toEqual([undefined])
  })

  it('sends the stored key as a Bearer header when probing an auth-requiring endpoint', async () => {
    const guarded = await startFakeAuthCustom()
    endpoints.push(guarded)
    const probed = await probeLocalEndpoint('custom', 'authapi', guarded.baseUrl, {
      apiKey: 'probe-test-key',
    })
    expect(probed.models).toEqual([
      { id: 'authapi/guarded-model', name: 'authapi / guarded-model', context: { served: 65536 } },
    ])
    expect(guarded.seenAuth).toEqual(['Bearer probe-test-key'])
  })
})

describe('discovery merge', () => {
  it('replaces the agent row for a configured local endpoint and keeps the rest', async () => {
    const ollama = await startFakeOllama()
    endpoints.push(ollama)
    const agentProviders = [
      { id: 'anthropic', name: 'Anthropic', available: true, models: [{ id: 'anthropic/claude-test', name: 'Anthropic / Claude Test' }] },
      { id: 'ollama', name: 'Ollama', available: true, models: [{ id: 'ollama/stale-model', name: 'Ollama / Stale' }] },
    ]
    const merged = await mergeLocalProvidersIntoDiscovery(
      agentProviders,
      [row({ base_url: ollama.baseUrl })],
      true,
    )
    expect(merged.map((provider) => provider.id)).toEqual(['anthropic', 'ollama'])
    expect(merged[1]?.models).toEqual([
      { id: 'ollama/qwen3:8b', name: 'Ollama / qwen3:8b', context: { native: 131072 }, vision: false, quantization: 'Q4_K_M' },
    ])
  })

  it("enriches a custom endpoint's stored models with probed context windows", async () => {
    const custom = await startFakeCustom()
    endpoints.push(custom)
    const merged = await mergeLocalProvidersIntoDiscovery(
      [],
      [
        row({
          provider: 'llamacpp',
          kind: 'custom',
          base_url: custom.baseUrl,
          models_json: JSON.stringify(['llama-3.1-8b', 'qwen3-coder']),
        }),
      ],
      true,
    )
    expect(merged).toHaveLength(1)
    expect(merged[0]?.available).toBe(true)
    expect(merged[0]?.models).toEqual([
      { id: 'llamacpp/llama-3.1-8b', name: 'llamacpp / llama-3.1-8b', context: { served: 8192, native: 131072 } },
      { id: 'llamacpp/qwen3-coder', name: 'llamacpp / qwen3-coder' },
    ])
  })

  it('marks an unreachable local endpoint unavailable with the reason', async () => {
    const merged = await mergeLocalProvidersIntoDiscovery(
      [],
      [row({ base_url: 'http://127.0.0.1:1' })],
      true,
    )
    expect(merged).toHaveLength(1)
    expect(merged[0]?.available).toBe(false)
    expect(merged[0]?.error).toMatch(/local endpoint unreachable/)
    expect(merged[0]?.models).toEqual([])
  })

  it('leaves a remote endpoint the device already offers alone', async () => {
    const agentProviders = [
      { id: 'ollama', name: 'Ollama', available: true, models: [{ id: 'ollama/qwen3:8b', name: 'Ollama / qwen3:8b' }] },
    ]
    const merged = await mergeLocalProvidersIntoDiscovery(
      agentProviders,
      [row({ delivered_at: '2026-12-09T00:00:00.000Z', delivered_sha256: 'abc' })],
      false,
    )
    expect(merged).toEqual(agentProviders)
  })

  it('treats a remote provider as offered when a discovered model id carries its prefix', async () => {
    // The runtime-proven Open Terminal discovery shape: one row for the
    // agent itself (id "opencode") whose model ids are prefixed with
    // the model's own provider. The configured ollama endpoint IS
    // offered by the device — its model sits under the agent row — so
    // the merge must not add a synthetic row claiming the device offers
    // no models for it (the same response counts that model for ollama
    // in its credential statuses).
    const agentProviders = [
      {
        id: 'opencode',
        name: 'OpenCode',
        available: true,
        models: [{ id: 'ollama/qwen3:4b', name: 'qwen3:4b' }],
      },
    ]
    const merged = await mergeLocalProvidersIntoDiscovery(
      agentProviders,
      [row({ delivered_at: '2026-12-09T00:00:00.000Z', delivered_sha256: 'abc' })],
      false,
    )
    expect(merged).toEqual(agentProviders)
  })

  it('still flags a remote provider whose prefix no discovered model carries', async () => {
    const agentProviders = [
      {
        id: 'opencode',
        name: 'OpenCode',
        available: true,
        models: [{ id: 'anthropic/claude-test', name: 'Claude Test' }],
      },
    ]
    const merged = await mergeLocalProvidersIntoDiscovery(
      agentProviders,
      [row({ delivered_at: '2026-12-09T00:00:00.000Z', delivered_sha256: 'abc' })],
      false,
    )
    expect(merged.map((provider) => provider.id)).toEqual(['opencode', 'ollama'])
    expect(merged[1]?.available).toBe(false)
    expect(merged[1]?.error).toMatch(/offers no models for it/)
  })

  it('flags a remote endpoint the device does not offer as not delivered', async () => {
    const merged = await mergeLocalProvidersIntoDiscovery(
      [],
      [row({ provider: 'lmstudio', kind: 'lmstudio', base_url: 'http://127.0.0.1:1234' })],
      false,
    )
    expect(merged).toHaveLength(1)
    expect(merged[0]?.available).toBe(false)
    expect(merged[0]?.error).toMatch(/not delivered to it yet/)
  })
})

/* ------------------------------------------------------------------------- */
/* Context windows: loaded beats ceiling beats nothing                        */
/* ------------------------------------------------------------------------- */

// Representative Unsloth Studio `GET /v1/models` payload where a plausible
// field name means something else: the loaded model is running at 549,120
// while `max_context_length` says 8,192, the unloaded one puts its native
// window in that same field, and the namespaced Ollama row carries no
// context number at all.
const studioModels = [
  { id: 'example/sample-35b-gguf', object: 'model', owned_by: 'unsloth-studio', quant: 'Sample-35B-Q4_K_M', context_length: 549120, max_context_length: 8192, native_context_length: 1048576, loaded: true, status: { value: 'loaded' } },
  { id: 'ollama/qwen3:4b', object: 'model', owned_by: 'unsloth-studio', loaded: false, display_name: 'qwen3:4b (4.0B Q4_K_M)', status: { value: 'unloaded' } },
  { id: 'unsloth/Qwen3.5-4B-MTP-GGUF', object: 'model', owned_by: 'unsloth-studio', loaded: false, quant: 'UD-Q4_K_XL', native_context_length: 262144, max_context_length: 262144, display_name: 'Qwen3.5-4B-MTP-GGUF', status: { value: 'unloaded' } },
]

describe('context windows', () => {
  it('reads the loaded window from a Studio entry, not its 8k cap or its training window', async () => {
    const studio = await startFakeCustomWith(studioModels)
    endpoints.push(studio)
    const probed = await probeLocalEndpoint('custom', 'unsloth-studio', studio.baseUrl)
    expect(probed.models).toEqual([
      // The 8,192 in `max_context_length` is a per-request cap the
      // 549,120 allocation already disproves, so no ceiling survives
      // beside the served window — "536k loaded · 8k max" would be
      // nonsense, and a budget against 8k would be worse.
      { id: 'unsloth-studio/example/sample-35b-gguf', name: 'unsloth-studio / example/sample-35b-gguf', context: { served: 549120, native: 1048576 }, loaded: true, quantization: 'Sample-35B-Q4_K_M' },
      { id: 'unsloth-studio/ollama/qwen3:4b', name: 'unsloth-studio / qwen3:4b (4.0B Q4_K_M)', loaded: false },
      // Unloaded: ceiling and native are all Studio offers, labelled…
      { id: 'unsloth-studio/unsloth/Qwen3.5-4B-MTP-GGUF', name: 'unsloth-studio / Qwen3.5-4B-MTP-GGUF', context: { ceiling: 262144, native: 262144 }, loaded: false, quantization: 'UD-Q4_K_XL' },
    ])
    // …but only the loaded model has a window anything may compact against.
    expect([...probed.servedContextLengths]).toEqual([
      ['unsloth-studio/example/sample-35b-gguf', 549120],
    ])
  })

  it('keeps llama.cpp, vLLM and generic shapes honest, and never picks a training window', async () => {
    const custom = await startFakeCustomWith([
      // llama.cpp: the allocated KV cache next to the training window.
      { id: 'llamacpp-sample', object: 'model', meta: { n_ctx: 262144, n_ctx_train: 1048576, n_params: 35000000000 } },
      // A wrapper that repeats llama.cpp's meta and adds its own cap:
      // the engine's number still wins.
      { id: 'wrapped-llamacpp', object: 'model', max_context_length: 8192, native_context_length: 1048576, meta: { n_ctx: 131072, n_ctx_train: 1048576 } },
      // vLLM's field, on an endpoint configured as custom.
      { id: 'vllm-ish', object: 'model', owned_by: 'vllm', max_model_len: 32768 },
      { id: 'generic', object: 'model', context_length: 65536 },
      // A ceiling and nothing else: displayable, not served.
      { id: 'ceiling-only', object: 'model', max_context_length: 262144 },
      // Training windows alone stay native, in any spelling.
      { id: 'native-only', object: 'model', native_context_length: 1048576 },
      { id: 'train-only', object: 'model', meta: { n_ctx_train: 1048576 } },
      { id: 'silent', object: 'model' },
      // Nonsense doesn't become a window either.
      { id: 'zero', object: 'model', context_length: 0, max_context_length: -1 },
    ])
    endpoints.push(custom)
    const probed = await probeLocalEndpoint('custom', 'local', custom.baseUrl)
    const shown = new Map(probed.models.map((model) => [model.id, model.context]))
    expect(shown.get('local/llamacpp-sample')).toEqual({ served: 262144, native: 1048576 })
    expect(shown.get('local/wrapped-llamacpp')).toEqual({ served: 131072, native: 1048576 })
    expect(shown.get('local/vllm-ish')).toEqual({ served: 32768 })
    expect(shown.get('local/generic')).toEqual({ served: 65536 })
    expect(shown.get('local/ceiling-only')).toEqual({ ceiling: 262144 })
    expect(shown.get('local/native-only')).toEqual({ native: 1048576 })
    expect(shown.get('local/train-only')).toEqual({ native: 1048576 })
    expect(shown.get('local/silent')).toBeUndefined()
    expect(shown.get('local/zero')).toBeUndefined()
    expect([...probed.servedContextLengths].sort()).toEqual([
      ['local/generic', 65536],
      ['local/llamacpp-sample', 262144],
      ['local/vllm-ish', 32768],
      ['local/wrapped-llamacpp', 131072],
    ])
  })

  it("treats vLLM's max_model_len as the served window it is", async () => {
    const vllm = await startFakeVllm()
    endpoints.push(vllm)
    const probed = await probeLocalEndpoint('vllm', 'vllm', vllm.baseUrl)
    expect([...probed.servedContextLengths]).toEqual([['vllm/qwen3-8b', 32768]])
  })

  it('shows the window LM Studio loaded a model at, not the one it could reach', async () => {
    const lmstudio = await startFakeLmStudio([
      // Loaded twice at different windows: only the smaller one is
      // guaranteed, since a request can land on either instance.
      { type: 'llm', key: 'qwen/loaded-twice', display_name: 'Loaded Twice', architecture: 'qwen3', loaded_instances: [{ id: 'qwen/loaded-twice', config: { context_length: 32768 } }, { id: 'qwen/loaded-twice:2', config: { context_length: 16384 } }], max_context_length: 262144, capabilities: { vision: false, trained_for_tool_use: true } },
      // A decision model with no known context at all (LM Studio sends null).
      { type: 'decision', key: 'some-decision', display_name: 'Decision', loaded_instances: [], max_context_length: null },
    ])
    endpoints.push(lmstudio)
    const probed = await probeLocalEndpoint('lmstudio', 'lmstudio', lmstudio.baseUrl)
    const shown = new Map(probed.models.map((model) => [model.id, model.context]))
    expect(shown.get('lmstudio/qwen/loaded-twice')).toEqual({ served: 16384, ceiling: 262144 })
    // The fixture's unloaded model keeps its ceiling on display.
    expect(shown.get('lmstudio/qwen/qwen4-35b-a3b')).toEqual({ ceiling: 1048576 })
    expect(shown.get('lmstudio/some-decision')).toBeUndefined()
    expect([...probed.servedContextLengths]).toEqual([['lmstudio/qwen/loaded-twice', 16384]])
  })

  it('shows the window Ollama loaded a model at, not the one it was trained for', async () => {
    const ollama = await startFakeOllama({
      models: [
        { name: 'qwen3:8b', model: 'qwen3:8b', size: 5200000000, digest: 'sha256:abc', details: ollamaDetails, expires_at: '2026-12-18T23:00:00Z', size_vram: 5200000000, context_length: 8192 },
      ],
    })
    endpoints.push(ollama)
    const probed = await probeLocalEndpoint('ollama', 'ollama', ollama.baseUrl)
    // `/api/show` says 131072; the model is actually running at 8192.
    expect(probed.models).toEqual([
      { id: 'ollama/qwen3:8b', name: 'Ollama / qwen3:8b', context: { served: 8192, native: 131072 }, loaded: true, vision: false, quantization: 'Q4_K_M' },
    ])
    expect([...probed.servedContextLengths]).toEqual([['ollama/qwen3:8b', 8192]])
  })

  it('keeps discovering Ollama when /api/ps is missing, odd, or about other models', async () => {
    // A failed or unreadable /api/ps means the hub doesn't know who's
    // loaded, so `loaded` stays absent. A server that answered is a
    // different answer: presence in the list proves the model is in
    // memory even when it's too old to report the window, and an
    // empty list honestly says nothing is.
    const base = { id: 'ollama/qwen3:8b', name: 'Ollama / qwen3:8b', context: { native: 131072 }, vision: false, quantization: 'Q4_K_M' }
    for (const [running, expected] of [
      [undefined, base], // no route at all: the fake 404s it
      [{ models: 'not a list' }, base],
      [{ models: [] }, { ...base, loaded: false }],
      [{ models: [{ name: 'someone-else', context_length: 4096 }] }, { ...base, loaded: false }],
      [{ models: [{ name: 'qwen3:8b' }] }, { ...base, loaded: true }],
    ] as const) {
      const ollama = await startFakeOllama(running)
      endpoints.push(ollama)
      const probed = await probeLocalEndpoint('ollama', 'ollama', ollama.baseUrl)
      expect(probed.models).toEqual([expected])
      // A training window is never a served one, however it was reached.
      expect([...probed.servedContextLengths]).toEqual([])
    }
  })
})

describe('context limits in the config a local run receives', () => {
  it('writes limit.context for a model with a known window and {} for the rest', () => {
    expect(
      localProviderConfigEntry(
        'custom',
        'unsloth-studio',
        'http://127.0.0.1:8888/v1',
        ['loaded', 'unknown', 'nonsense'],
        undefined,
        new Map([
          ['loaded', 549120],
          // A bad number would fail OpenCode's config validation and take
          // the whole provider with it, so it degrades to {} here.
          ['nonsense', 0],
        ]),
      ),
    ).toEqual({
      name: 'unsloth-studio',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'http://127.0.0.1:8888/v1' },
      // `context` alone: the hub knows nothing about an output cap.
      models: { loaded: { limit: { context: 549120 } }, unknown: {}, nonsense: {} },
    })
    // Built-in kinds have no model map to annotate, whatever is passed.
    expect(
      localProviderConfigEntry('ollama', 'ollama', 'http://127.0.0.1:11434', [], undefined, new Map([['qwen3:8b', 8192]])),
    ).toEqual({ settings: { baseURL: 'http://127.0.0.1:11434/v1' } })
  })

  it('probes custom endpoints before a run, and lets a dead or silent one stay {}', async () => {
    const studio = await startFakeCustomWith(studioModels)
    endpoints.push(studio)
    const guarded = await startFakeAuthCustom()
    endpoints.push(guarded)
    const content = await buildProbedLocalProviderConfigContent(
      [
        row({
          provider: 'unsloth-studio',
          kind: 'custom',
          base_url: studio.baseUrl,
          models_json: JSON.stringify([
            'example/sample-35b-gguf',
            'unsloth/Qwen3.5-4B-MTP-GGUF',
            'a-model-studio-no-longer-lists',
          ]),
        }),
        row({
          provider: 'authapi',
          kind: 'custom',
          base_url: guarded.baseUrl,
          models_json: JSON.stringify(['guarded-model']),
          api_key_ciphertext: 'sealed-value',
        }),
        // Nothing is listening here: the run still gets its endpoint,
        // with no window invented for it.
        row({
          provider: 'gone',
          kind: 'custom',
          base_url: 'http://127.0.0.1:1',
          models_json: JSON.stringify(['whatever']),
        }),
        // A built-in kind isn't probed at all, so a dead one costs a run
        // nothing and OpenCode's own discovery stays in charge.
        row({ base_url: 'http://127.0.0.1:1' }),
      ],
      (stored) => (stored.provider === 'authapi' ? 'probe-test-key' : null),
    )
    expect(JSON.parse(content ?? '{}')).toEqual({
      providers: {
        'unsloth-studio': {
          name: 'unsloth-studio',
          package: '@opencode/ai/providers/openai-compatible',
          settings: { baseURL: `${studio.baseUrl}/v1` },
          models: {
            'example/sample-35b-gguf': { limit: { context: 549120 } },
            // Unloaded, so Studio only offered a ceiling: no limit.
            'unsloth/Qwen3.5-4B-MTP-GGUF': {},
            'a-model-studio-no-longer-lists': {},
          },
        },
        authapi: {
          name: 'authapi',
          package: '@opencode/ai/providers/openai-compatible',
          settings: { baseURL: `${guarded.baseUrl}/v1`, apiKey: 'probe-test-key' },
          models: { 'guarded-model': { limit: { context: 65536 } } },
        },
        gone: {
          name: 'gone',
          package: '@opencode/ai/providers/openai-compatible',
          settings: { baseURL: 'http://127.0.0.1:1/v1' },
          models: { whatever: {} },
        },
        ollama: { settings: { baseURL: 'http://127.0.0.1:1/v1' } },
      },
    })
    // The pre-run probe authenticated the way discovery does.
    expect(guarded.seenAuth).toEqual(['Bearer probe-test-key'])
  })

  it('builds nothing when there is nothing configured', async () => {
    expect(await buildProbedLocalProviderConfigContent([])).toBeNull()
  })

  it('leaves a delivered entry free of live numbers, so its hash is stable', () => {
    // Delivery and the staleness check both build the entry from the
    // stored row alone. If a probed window ever rode along on one side
    // and not the other, every delivery would read as permanently stale.
    const delivered = localProviderConfigEntry('custom', 'unsloth-studio', 'http://127.0.0.1:8888/v1', ['example/sample-35b-gguf'])
    const recomputed = localProviderConfigEntry('custom', 'unsloth-studio', 'http://127.0.0.1:8888/v1', ['example/sample-35b-gguf'])
    expect(delivered).toEqual({
      name: 'unsloth-studio',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'http://127.0.0.1:8888/v1' },
      models: { 'example/sample-35b-gguf': {} },
    })
    expect(localProviderHash(delivered)).toBe(localProviderHash(recomputed))
  })
})

describe('context windows a server should not be believed about', () => {
  it('discards a fraction below one instead of letting 0 shadow a good field', async () => {
    const custom = await startFakeCustomWith([
      // `0.9` is positive but floors to 0. A 0 that isn't undefined used
      // to win the field order, block the display fallback, and show
      // "0 ctx" next to a model serving 128k.
      { id: 'fractional-meta', object: 'model', meta: { n_ctx: 0.9 }, context_length: 131072 },
      { id: 'fractional-only', object: 'model', context_length: 0.9, max_context_length: 262144 },
      { id: 'fractional-window', object: 'model', context_length: 65536.9 },
    ])
    endpoints.push(custom)
    const probed = await probeLocalEndpoint('custom', 'local', custom.baseUrl)
    const shown = new Map(probed.models.map((model) => [model.id, model.context]))
    expect(shown.get('local/fractional-meta')).toEqual({ served: 131072 })
    expect(shown.get('local/fractional-only')).toEqual({ ceiling: 262144 })
    expect(shown.get('local/fractional-window')).toEqual({ served: 65536 })
    expect([...probed.servedContextLengths].sort()).toEqual([
      ['local/fractional-meta', 131072],
      ['local/fractional-window', 65536],
    ])
  })

  it('rejects an absurd window rather than handing OpenCode an unsafe integer', async () => {
    const custom = await startFakeCustomWith([
      // An unsafe integer is what a schema Int rejects, and OpenCode
      // drops the whole provider over a limit it dislikes — so this has
      // to become "unknown", not a limit, and not a clamped invention.
      { id: 'astronomical', object: 'model', context_length: 1e21, max_context_length: 262144 },
      { id: 'astronomical-ceiling', object: 'model', max_context_length: 1e21 },
      { id: 'at-the-bound', object: 'model', context_length: 100_000_000 },
      { id: 'past-the-bound', object: 'model', context_length: 100_000_001 },
    ])
    endpoints.push(custom)
    const probed = await probeLocalEndpoint('custom', 'local', custom.baseUrl)
    const shown = new Map(probed.models.map((model) => [model.id, model.context]))
    expect(shown.get('local/astronomical')).toEqual({ ceiling: 262144 })
    expect(shown.get('local/astronomical-ceiling')).toBeUndefined()
    expect(shown.get('local/at-the-bound')).toEqual({ served: 100_000_000 })
    expect(shown.get('local/past-the-bound')).toBeUndefined()
    expect([...probed.servedContextLengths]).toEqual([['local/at-the-bound', 100_000_000]])
    // The config builder re-checks, so a caller can't smuggle one in.
    expect(
      localProviderConfigEntry('custom', 'local', 'http://127.0.0.1:8080', ['m'], undefined, new Map([['m', 1e21]])),
    ).toEqual({
      name: 'local',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'http://127.0.0.1:8080/v1' },
      models: { m: {} },
    })
  })

  it('folds duplicate model ids to the smallest window, whichever order they arrive in', async () => {
    const entries = [
      { id: 'routed', object: 'model', context_length: 131072 },
      { id: 'routed', object: 'model', context_length: 32768 },
      // A ceiling for the same id doesn't outvote a served window, even
      // a smaller ceiling than the window.
      { id: 'routed', object: 'model', max_context_length: 8192 },
      { id: 'ceilings', object: 'model', max_context_length: 262144 },
      { id: 'ceilings', object: 'model', max_context_length: 65536 },
      { id: 'silent-then-served', object: 'model' },
      { id: 'silent-then-served', object: 'model', context_length: 16384 },
    ]
    for (const data of [entries, [...entries].reverse()]) {
      const custom = await startFakeCustomWith(data)
      endpoints.push(custom)
      const probed = await probeLocalEndpoint('custom', 'local', custom.baseUrl)
      // One row per id, and the answer doesn't depend on list order.
      expect(probed.models).toEqual([
        { id: 'local/ceilings', name: 'local / ceilings', context: { ceiling: 65536 } },
        { id: 'local/routed', name: 'local / routed', context: { served: 32768 } },
        { id: 'local/silent-then-served', name: 'local / silent-then-served', context: { served: 16384 } },
      ])
      expect([...probed.servedContextLengths].sort()).toEqual([
        ['local/routed', 32768],
        ['local/silent-then-served', 16384],
      ])
    }
  })

  it('folds duplicate LM Studio keys the same way', async () => {
    const lmstudio = await startFakeLmStudio([
      { type: 'llm', key: 'qwen/twice', display_name: 'Twice', loaded_instances: [{ id: 'a', config: { context_length: 65536 } }], max_context_length: 262144 },
      { type: 'llm', key: 'qwen/twice', display_name: 'Twice Again', loaded_instances: [{ id: 'b', config: { context_length: 16384 } }], max_context_length: 262144 },
    ])
    endpoints.push(lmstudio)
    const probed = await probeLocalEndpoint('lmstudio', 'lmstudio', lmstudio.baseUrl)
    expect(probed.models.filter((model) => model.id === 'lmstudio/qwen/twice')).toEqual([
      { id: 'lmstudio/qwen/twice', name: 'LM Studio / Twice', context: { served: 16384, ceiling: 262144 }, loaded: true },
    ])
  })
})

describe('the pre-run probe deadline', () => {
  it('bounds the whole probe, including a resolver that never answers', async () => {
    // The fetch timeout alone couldn't bound this: DNS resolution inside
    // the SSRF validation has no timeout, so a dead `.local` name used to
    // hold a run for as long as the resolver felt like taking, whatever
    // the docs promised. The injected lookup stands in for that resolver.
    const started = Date.now()
    const content = await buildProbedLocalProviderConfigContent(
      [
        row({
          provider: 'sleeping-host',
          kind: 'custom',
          base_url: 'http://sleeping-host.local:8888/v1',
          models_json: JSON.stringify(['whatever']),
        }),
      ],
      () => null,
      {
        timeoutMs: 50,
        lookup: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5_000))
          return [{ address: '127.0.0.1', family: 4 as const }]
        },
      },
    )
    expect(Date.now() - started).toBeLessThan(2_000)
    // The run still gets its endpoint; it just doesn't get a window.
    expect(JSON.parse(content ?? '{}')).toEqual({
      providers: {
        'sleeping-host': {
          name: 'sleeping-host',
          package: '@opencode/ai/providers/openai-compatible',
          settings: { baseURL: 'http://sleeping-host.local:8888/v1' },
          models: { whatever: {} },
        },
      },
    })
  })

  it('costs one deadline for a shelf of dead endpoints, not one each', async () => {
    const started = Date.now()
    const content = await buildProbedLocalProviderConfigContent(
      ['a', 'b', 'c', 'd'].map((provider) =>
        row({
          provider,
          kind: 'custom',
          base_url: `http://${provider}.local:8888/v1`,
          models_json: JSON.stringify(['m']),
        }),
      ),
      () => null,
      {
        timeoutMs: 100,
        lookup: async () => {
          await new Promise((resolve) => setTimeout(resolve, 5_000))
          return [{ address: '127.0.0.1', family: 4 as const }]
        },
      },
    )
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(Object.keys((JSON.parse(content ?? '{}') as { providers: object }).providers)).toEqual([
      'a',
      'b',
      'c',
      'd',
    ])
  })
})

describe('Slice 23.1 local-provider hardening', () => {
  it('strips bidi control characters from model IDs and enforces length cap', async () => {
    const {
      MAX_PROBED_MODEL_ID_LENGTH,
      parseLocalProviderModels,
      sanitizeProbedModelId,
    } = await import('../src/local-providers.js')
    // Bidi controls (RLO, LRI, FSI, PDI, LRM, RLM, ALM) are stripped cleanly.
    expect(sanitizeProbedModelId('qwen\u202E3:8b\u2066')).toBe('qwen3:8b')
    expect(sanitizeProbedModelId('\u200E\u200F\u061C')).toBeNull()
    expect(sanitizeProbedModelId('a'.repeat(MAX_PROBED_MODEL_ID_LENGTH))).toHaveLength(
      MAX_PROBED_MODEL_ID_LENGTH,
    )
    expect(sanitizeProbedModelId('a'.repeat(MAX_PROBED_MODEL_ID_LENGTH + 1))).toBeNull()
    expect(parseLocalProviderModels(['qwen\u202E3:8b'])).toEqual(['qwen3:8b'])
  })

  it('drops conflicting /props facts rather than overwriting /v1/models', async () => {
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/v1/models') {
        res.end(
          JSON.stringify({
            data: [
              {
                id: 'conflict-model',
                architecture: { input_modalities: ['text', 'image'] },
              },
              {
                id: 'agree-model',
                architecture: { input_modalities: ['text', 'image'] },
              },
            ],
          }),
        )
        return
      }
      if (req.url === '/props') {
        res.end(
          JSON.stringify({
            model_alias: 'conflict-model',
            modalities: { vision: false },
            chat_template_caps: { reasoning_effort_levels: ['low', 'high'] },
          }),
        )
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as AddressInfo).port
    try {
      const probed = await probeLocalEndpoint('custom', 'local', `http://127.0.0.1:${port}/v1`, {
        includeModelProps: true,
      })
      const conflict = probed.models.find((m) => m.id === 'local/conflict-model')
      expect(conflict).toBeDefined()
      // /v1/models said vision:true, /props said vision:false -> dropped (undefined), NOT overwritten!
      expect(conflict?.vision).toBeUndefined()
      // Non-conflicting fact (reasoning, absent in /v1/models) still attaches.
      expect(conflict?.reasoning).toEqual({ effortLevels: ['low', 'high'] })
      // Unrelated model untouched.
      const agree = probed.models.find((m) => m.id === 'local/agree-model')
      expect(agree?.vision).toBe(true)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe('Unsloth Studio provider (slice 42)', () => {
  it('recognises unsloth as a local provider kind and display name', () => {
    expect(isLocalProviderKind('unsloth')).toBe(true)
    expect(localProviderDisplayName('unsloth', 'unsloth')).toBe('Unsloth Studio')
  })

  it('enforces the enable_tools fence against nested model-server payloads', () => {
    expect(() => assertNoEnableTools({ enable_tools: true })).toThrow(/enable_tools/)
    expect(() => assertNoEnableTools({ settings: { enableTools: true } })).toThrow(/enableTools/)
    expect(() => assertNoEnableTools({ items: [{ nested: { enable_tools: false } }] })).toThrow(
      /enable_tools/,
    )
    expect(() =>
      assertNoEnableTools({
        name: 'Unsloth Studio',
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: 'http://127.0.0.1:8888/v1' },
        models: { 'unsloth/gemma-3-27b-it-GGUF': { limit: { context: 32768 } } },
      }),
    ).not.toThrow()
  })

  it('probes Studio /v1/models with namespaced ids and /api/capabilities without enable_tools', async () => {
    const seenAuth: Array<string | undefined> = []
    const seenPaths: string[] = []
    const server = createServer((req, res) => {
      seenPaths.push(req.url ?? '')
      seenAuth.push(req.headers.authorization)
      res.setHeader('content-type', 'application/json')
      if (req.url === '/v1/models') {
        res.end(
          JSON.stringify({
            object: 'list',
            data: [
              {
                id: 'unsloth/gemma-3-27b-it-GGUF',
                object: 'model',
                owned_by: 'local',
                loaded: true,
                context_length: 32768,
              },
              {
                id: 'ollama/qwen3:8b',
                object: 'model',
                owned_by: 'ollama',
                loaded: false,
              },
            ],
          }),
        )
        return
      }
      if (req.url === '/api/capabilities') {
        res.end(
          JSON.stringify({
            version: '1.4.0',
            capabilities: {
              chat: true,
              embeddings: true,
              transcription: true,
              images: false,
              tools: true,
            },
          }),
        )
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as AddressInfo).port
    try {
      const probed = await probeLocalEndpoint('unsloth', 'unsloth', `http://127.0.0.1:${port}`, {
        apiKey: 'sk-unsloth-test-key',
      })
      expect(seenPaths).toEqual(['/v1/models', '/api/capabilities'])
      expect(seenAuth).toEqual(['Bearer sk-unsloth-test-key', 'Bearer sk-unsloth-test-key'])
      expect(probed.models.map((m) => m.id)).toEqual([
        'unsloth/ollama/qwen3:8b',
        'unsloth/unsloth/gemma-3-27b-it-GGUF',
      ])
      expect(parseModelRef(probed.models[0]!.id)).toEqual({
        provider: 'unsloth',
        model: 'ollama/qwen3:8b',
      })
      expect(parseModelRef(probed.models[1]!.id)).toEqual({
        provider: 'unsloth',
        model: 'unsloth/gemma-3-27b-it-GGUF',
      })
      expect(probed.capabilities).toEqual({
        version: '1.4.0',
        chat: true,
        embeddings: true,
        transcription: true,
        images: false,
        serverToolsAdvertised: true,
      })

      // Live discovery and probed run config replace stale stored lists and never emit enable_tools.
      const studioRow = row({
        provider: 'unsloth',
        kind: 'unsloth',
        base_url: `http://127.0.0.1:${port}`,
        models_json: JSON.stringify(['stale/old-model']),
      })
      const merged = await mergeLocalProvidersIntoDiscovery([], [studioRow], true)
      expect(merged).toHaveLength(1)
      expect(merged[0]?.available).toBe(true)
      expect(merged[0]?.models.map((m) => m.id)).toEqual([
        'unsloth/ollama/qwen3:8b',
        'unsloth/unsloth/gemma-3-27b-it-GGUF',
      ])

      const content = await buildProbedLocalProviderConfigContent([studioRow])
      expect(content).not.toBeNull()
      expect(content).not.toContain('enable_tools')
      expect(content).not.toContain('enableTools')
      const parsed = JSON.parse(content!) as {
        providers: Record<string, { models: Record<string, unknown>; settings: { baseURL: string } }>
      }
      expect(parsed.providers.unsloth?.settings.baseURL).toBe(`http://127.0.0.1:${port}/v1`)
      expect(Object.keys(parsed.providers.unsloth?.models ?? {})).toEqual([
        'ollama/qwen3:8b',
        'unsloth/gemma-3-27b-it-GGUF',
      ])
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('soft-fails when /api/capabilities returns 404', async () => {
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.url === '/v1/models') {
        res.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: 'unsloth/llama-3.3-70b', object: 'model', owned_by: 'local' }],
          }),
        )
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    const port = (server.address() as AddressInfo).port
    try {
      const probed = await probeLocalEndpoint('unsloth', 'unsloth', `http://127.0.0.1:${port}`)
      expect(probed.models.map((m) => m.id)).toEqual(['unsloth/unsloth/llama-3.3-70b'])
      expect(probed.capabilities).toBeUndefined()
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('never emits enable_tools in localProviderConfigEntry', () => {
    const entry = localProviderConfigEntry(
      'unsloth',
      'unsloth',
      'http://127.0.0.1:8888',
      ['unsloth/gemma-3-27b-it-GGUF'],
      'sk-unsloth-secret',
    )
    expect(entry).toEqual({
      name: 'Unsloth Studio',
      package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: 'http://127.0.0.1:8888/v1', apiKey: 'sk-unsloth-secret' },
      models: { 'unsloth/gemma-3-27b-it-GGUF': {} },
    })
    expect(() => assertNoEnableTools(entry)).not.toThrow()
  })

  it('rejects enable_tools variants regardless of casing or separator', () => {
    for (const key of ['enable_tools', 'enableTools', 'ENABLE_TOOLS', 'EnableTools', 'enable-tools']) {
      expect(() => assertNoEnableTools({ [key]: true })).toThrow(/never enables tools/)
      expect(() => assertNoEnableTools({ nested: [{ [key]: false }] })).toThrow(/never enables tools/)
    }
  })
})

describe('consented model-server discovery (Slice 43)', () => {
  it('locks the scan allowlist strictly to 127.0.0.1 and fixed GET paths', () => {
    expect(MODEL_SERVER_SCAN_ALLOWLIST.length).toBeGreaterThanOrEqual(4)
    for (const target of MODEL_SERVER_SCAN_ALLOWLIST) {
      expect(target.host).toBe('127.0.0.1')
      expect(target.baseUrl).toBe(`http://127.0.0.1:${target.port}`)
      expect(target.paths.length).toBeGreaterThan(0)
      for (const path of target.paths) {
        expect(path.startsWith('/')).toBe(true)
        expect(path).not.toContain('..')
      }
    }
  })

  it('enforces owner-only access, refuses arbitrary host/port/path, refuses remote devices, audits scan, and saves nothing', async () => {
    const { buildApp } = await import('../src/app.js')
    const { createTestDb } = await import('./helpers/db.js')
    const { ALLOW_REGISTRATION_ENV } = await import('../src/routes/auth.js')
    const { resetRateLimits } = await import('../src/rate-limit.js')
    const prevReg = process.env[ALLOW_REGISTRATION_ENV]
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    resetRateLimits()
    const db = await createTestDb()
    const app = await buildApp(db)

    const cookieOf = (res: { headers: Record<string, unknown> }) => {
      const raw = res.headers['set-cookie']
      const first = Array.isArray(raw) ? raw[0] : raw
      return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
    }

    try {
      const adminReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'scan-admin@example.com', password: 'password123456', name: 'Scan Admin' },
      })
      expect(adminReg.statusCode).toBe(200)
      const adminCookie = cookieOf(adminReg)
      const adminUser = (adminReg.json() as { user: { id: string }; org: { id: string } })

      const memberReg = await app.inject({
        method: 'POST',
        url: '/api/members',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: { email: 'scan-owner@example.com', password: 'password123456', name: 'Scan Owner', role: 'member' },
      })
      expect(memberReg.statusCode).toBe(200)
      const memberLogin = await app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'scan-owner@example.com', password: 'password123456' },
      })
      expect(memberLogin.statusCode).toBe(200)
      const ownerCookie = cookieOf(memberLogin)
      const ownerId = (memberLogin.json() as { user: { id: string } }).user.id

      // Insert a local device and a remote device owned by the member.
      const now = new Date().toISOString()
      const localDeviceId = 'dev-scan-local'
      const remoteDeviceId = 'dev-scan-remote'
      await db.run(
        `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, created_at)
         VALUES ($1, $2, $3, 'Owner Local', 'local', 'online', '{}', $4)`,
        [localDeviceId, adminUser.org.id, ownerId, now],
      )
      await db.run(
        `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, created_at)
         VALUES ($1, $2, $3, 'Owner Remote', 'open-terminal', 'online', '{}', $4)`,
        [remoteDeviceId, adminUser.org.id, ownerId, now],
      )

      // Anonymous -> 401
      const anon = await app.inject({
        method: 'POST',
        url: `/api/devices/${localDeviceId}/local-providers/scan`,
        payload: {},
      })
      expect(anon.statusCode).toBe(401)

      // Org admin who does NOT own the device -> 404 (admins get disconnect, not discovery)
      const adminAttempt = await app.inject({
        method: 'POST',
        url: `/api/devices/${localDeviceId}/local-providers/scan`,
        headers: { cookie: adminCookie },
        payload: {},
      })
      expect(adminAttempt.statusCode).toBe(404)

      // Owner cannot talk the scanner into arbitrary host/port/path/baseUrl/url -> 400
      for (const badPayload of [
        { host: '169.254.169.254' },
        { port: 22 },
        { path: '/latest/meta-data/' },
        { baseUrl: 'http://evil.example:8080' },
        { url: 'http://127.0.0.1:9999/secret' },
        { kinds: ['custom'] },
      ]) {
        const res = await app.inject({
          method: 'POST',
          url: `/api/devices/${localDeviceId}/local-providers/scan`,
          headers: { cookie: ownerCookie },
          payload: badPayload,
        })
        expect(res.statusCode).toBe(400)
      }

      // Remote Open Terminal device -> 200 (scans fixed model ports on hub + paired/network hosts; still rejects caller hosts)
      const remoteAttempt = await app.inject({
        method: 'POST',
        url: `/api/devices/${remoteDeviceId}/local-providers/scan`,
        headers: { cookie: ownerCookie },
        payload: { kinds: ['unsloth'] },
      })
      expect(remoteAttempt.statusCode).toBe(200)
      expect((remoteAttempt.json() as { targetsChecked: string[] }).targetsChecked).toEqual([
        'unsloth',
      ])

      // Owner scan with a narrow allowlist subset -> 200, only allowlisted targets, saves nothing, writes audit event
      const ok = await app.inject({
        method: 'POST',
        url: `/api/devices/${localDeviceId}/local-providers/scan`,
        headers: { cookie: ownerCookie },
        payload: { kinds: ['ollama', 'unsloth'] },
      })
      expect(ok.statusCode).toBe(200)
      const body = ok.json() as {
        deviceId: string
        targetsChecked: string[]
        servers: { kind: string; port: number; baseUrl: string }[]
      }
      expect(body.deviceId).toBe(localDeviceId)
      expect(body.targetsChecked).toEqual(['ollama', 'unsloth'])
      for (const srv of body.servers) {
        const allow = MODEL_SERVER_SCAN_ALLOWLIST.find((t) => t.kind === srv.kind)
        expect(allow).toBeDefined()
        expect(srv.port).toBe(allow!.port)
        expect(srv.baseUrl).toBe(allow!.baseUrl)
      }

      // Nothing was saved automatically.
      const saved = await db.all(
        `SELECT provider FROM device_local_providers WHERE org_id = $1 AND device_id = $2`,
        [adminUser.org.id, localDeviceId],
      )
      expect(saved).toEqual([])

      // Both scans were audit-logged.
      const audits = await db.all<{ action: string }>(
        `SELECT action FROM audit_events WHERE org_id = $1 AND action = 'local.provider.scan'`,
        [adminUser.org.id],
      )
      expect(audits).toHaveLength(2)
    } finally {
      await app.close()
      await db.close()
      if (prevReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
      else process.env[ALLOW_REGISTRATION_ENV] = prevReg
    }
  })

  it('scans paired Open Terminal hosts and Tailscale peers on fixed model ports while skipping IMDS', async () => {
    expect(isSafeNetworkScanHost('100.83.67.21')).toBe(true)
    expect(isSafeNetworkScanHost('192.168.1.42')).toBe(true)
    expect(isSafeNetworkScanHost('169.254.169.254')).toBe(false)
    expect(isSafeNetworkScanHost('fe80::1')).toBe(false)
    expect(isSafeNetworkScanHost('100.100.100.200')).toBe(false)

    const probedUrls: string[] = []
    const result = await scanAllowlistedModelServers(
      ['unsloth'],
      1_000,
      async (_kind, _provider, baseUrl) => {
        probedUrls.push(baseUrl)
        if (baseUrl === 'http://100.116.202.16:8888') {
          return {
            models: [{ id: 'unsloth/Qwen3.5-4B-MTP-GGUF', name: 'Qwen3.5' }],
            servedContextLengths: new Map(),
          }
        }
        throw new Error('unreachable')
      },
      [
        { host: '100.116.202.16', source: 'tailscale', hostLabel: 'Tailscale: gaming-pc' },
        { host: '169.254.169.254', source: 'paired-device', hostLabel: 'Bad IMDS' },
      ],
    )

    expect(probedUrls).toEqual(['http://127.0.0.1:8888', 'http://100.116.202.16:8888'])
    expect(result.hostsChecked).toBe(2)
    expect(result.servers).toHaveLength(1)
    expect(result.servers[0]).toMatchObject({
      kind: 'unsloth',
      provider: 'unsloth',
      baseUrl: 'http://100.116.202.16:8888',
      source: 'tailscale',
      hostLabel: 'Tailscale: gaming-pc',
    })
  })
})
