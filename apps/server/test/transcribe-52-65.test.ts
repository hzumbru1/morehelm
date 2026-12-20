/**
 * Transcription budget, child environment and health-check tests
 * (#52, #65). The fake HTTP backend can hang, fail, or return empty
 * text on demand; the CLI backend is Node itself, printing the
 * environment it was actually given.
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildTranscribeChildEnv,
  getLocalTranscribeStatus,
  resetTranscribeProbeCache,
  resolveTranscribeConcurrency,
  transcribeAudioLocal,
  transcribeConcurrencyInFlight,
} from '../src/transcribe.js'

const AUDIO = { bytes: Buffer.from('fake-audio'), mimeType: 'audio/wav', ext: 'wav' }

let server: Server | null = null
let release: Array<() => void> = []

async function startBackend(
  handler: (finish: (status: number, body: unknown) => void) => void,
): Promise<string> {
  server = createServer((req, res) => {
    req.resume()
    req.on('end', () =>
      handler((status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(typeof body === 'string' ? body : JSON.stringify(body))
      }),
    )
  })
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  return `http://127.0.0.1:${port}/v1/audio/transcriptions`
}

afterEach(async () => {
  release.forEach((fn) => fn())
  release = []
  resetTranscribeProbeCache()
  if (server) {
    server.closeAllConnections?.()
    await new Promise<void>((r) => server!.close(() => r()))
    server = null
  }
})

describe('transcription concurrency budget (#52)', () => {
  it('refuses a second request from the same user and a third overall, then recovers', async () => {
    const url = await startBackend((finish) => {
      release.push(() => finish(200, { text: 'done' }))
    })
    const env = { LOCAL_TRANSCRIBE_URL: url }
    const first = transcribeAudioLocal({ ...AUDIO, userId: 'alice' }, env)
    const second = transcribeAudioLocal({ ...AUDIO, userId: 'bob' }, env)
    // Let both reach the backend and hang there.
    await vi.waitFor(() => expect(release).toHaveLength(2))
    expect(transcribeConcurrencyInFlight()).toEqual({ global: 2, users: 2 })

    await expect(transcribeAudioLocal({ ...AUDIO, userId: 'alice' }, env)).rejects.toMatchObject({
      statusCode: 429,
    })
    await expect(transcribeAudioLocal({ ...AUDIO, userId: 'carol' }, env)).rejects.toMatchObject({
      statusCode: 429,
    })

    release.forEach((fn) => fn())
    release = []
    await expect(first).resolves.toMatchObject({ text: 'done' })
    await expect(second).resolves.toMatchObject({ text: 'done' })
    expect(transcribeConcurrencyInFlight()).toEqual({ global: 0, users: 0 })
  })

  it('releases the slot when the backend fails, so failures cannot shrink the budget', async () => {
    const url = await startBackend((finish) => finish(500, { error: 'model died' }))
    const env = { LOCAL_TRANSCRIBE_URL: url }
    for (let i = 0; i < 3; i += 1) {
      await expect(transcribeAudioLocal({ ...AUDIO, userId: 'alice' }, env)).rejects.toMatchObject({
        statusCode: 502,
      })
    }
    expect(transcribeConcurrencyInFlight()).toEqual({ global: 0, users: 0 })
  })

  it('honours env caps and ignores malformed ones', () => {
    expect(resolveTranscribeConcurrency({})).toEqual({ global: 2, perUser: 1 })
    expect(
      resolveTranscribeConcurrency({
        LOCAL_TRANSCRIBE_MAX_CONCURRENT: '4',
        LOCAL_TRANSCRIBE_MAX_CONCURRENT_PER_USER: '2',
      }),
    ).toEqual({ global: 4, perUser: 2 })
    expect(
      resolveTranscribeConcurrency({
        LOCAL_TRANSCRIBE_MAX_CONCURRENT: 'lots',
        LOCAL_TRANSCRIBE_MAX_CONCURRENT_PER_USER: '0',
      }),
    ).toEqual({ global: 2, perUser: 1 })
    // A per-user cap above the global cap could never bind.
    expect(
      resolveTranscribeConcurrency({
        LOCAL_TRANSCRIBE_MAX_CONCURRENT: '2',
        LOCAL_TRANSCRIBE_MAX_CONCURRENT_PER_USER: '9',
      }),
    ).toEqual({ global: 2, perUser: 2 })
  })
})

describe('transcription CLI environment (#52)', () => {
  it('never hands the CLI the hub secrets', async () => {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      HOME: '/home/tester',
      DATABASE_URL: 'postgres://secret',
      INSTANCE_SECRET_KEY: 'f'.repeat(64),
      OIDC_CLIENT_SECRET: 'oidc-secret',
      OPENAI_API_KEY: 'provider-secret',
      LOCAL_TRANSCRIBE_API_KEY: 'http-backend-secret',
      LOCAL_TRANSCRIBE_CMD: `${process.execPath} -e "process.stdout.write(JSON.stringify(process.env))" {file}`,
    }
    const result = await transcribeAudioLocal({ ...AUDIO, userId: 'alice' }, env)
    const childEnv = JSON.parse(result.text) as Record<string, string>
    for (const secret of [
      'DATABASE_URL',
      'INSTANCE_SECRET_KEY',
      'OIDC_CLIENT_SECRET',
      'OPENAI_API_KEY',
      'LOCAL_TRANSCRIBE_API_KEY',
      'LOCAL_TRANSCRIBE_CMD',
    ]) {
      expect(childEnv, secret).not.toHaveProperty(secret)
    }
    expect(result.text).not.toContain('secret')
    expect(childEnv.HOME).toBe('/home/tester')
    expect(childEnv.PATH).toBe(process.env.PATH)
    expect(buildTranscribeChildEnv(env)).not.toHaveProperty('INSTANCE_SECRET_KEY')
  })
})

describe('dictation health check (#65)', () => {
  it('probes on first status load instead of calling a dead backend available', async () => {
    // A port nothing listens on: bind, learn it, close it.
    const probe = createServer()
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r))
    const { port } = probe.address() as AddressInfo
    await new Promise<void>((r) => probe.close(() => r()))
    const status = await getLocalTranscribeStatus({
      LOCAL_TRANSCRIBE_URL: `http://127.0.0.1:${port}/v1/audio/transcriptions`,
    })
    expect(status).toEqual({ localAvailable: false, backend: null })
  })

  it('reports a live backend, then stops after a non-2xx until the cache is reset', async () => {
    let failing = false
    const url = await startBackend((finish) =>
      failing ? finish(503, { error: 'loading' }) : finish(200, { text: 'hi' }),
    )
    const env = { LOCAL_TRANSCRIBE_URL: url }
    expect(await getLocalTranscribeStatus(env)).toMatchObject({ localAvailable: true })

    failing = true
    await expect(transcribeAudioLocal({ ...AUDIO, userId: 'alice' }, env)).rejects.toMatchObject({
      statusCode: 502,
    })
    // The socket still accepts connections; only the recorded failure
    // knows the backend isn't usable.
    expect(await getLocalTranscribeStatus(env)).toEqual({ localAvailable: false, backend: null })

    resetTranscribeProbeCache()
    expect(await getLocalTranscribeStatus(env)).toMatchObject({ localAvailable: true })
  })

  it('records malformed answers as failures too', async () => {
    const url = await startBackend((finish) => finish(200, { transcript: 'wrong key' }))
    const env = { LOCAL_TRANSCRIBE_URL: url }
    await expect(transcribeAudioLocal({ ...AUDIO, userId: 'alice' }, env)).rejects.toMatchObject({
      statusCode: 502,
    })
    expect(await getLocalTranscribeStatus(env)).toEqual({ localAvailable: false, backend: null })
  })

  it('keeps an empty transcript a successful, available answer for the UI fallback', async () => {
    const url = await startBackend((finish) => finish(200, { text: '   ' }))
    const env = { LOCAL_TRANSCRIBE_URL: url }
    await expect(transcribeAudioLocal({ ...AUDIO, userId: 'alice' }, env)).resolves.toEqual({
      text: '',
      backend: 'openai-compatible',
    })
    expect(await getLocalTranscribeStatus(env)).toMatchObject({ localAvailable: true })
  })
})

describe('empty transcript fallback in the composer (#65)', () => {
  it('offers browser dictation when local transcription hears nothing', async () => {
    const { readFile } = await import('node:fs/promises')
    const source = await readFile(
      new URL('../../web/src/components/DictationButton.tsx', import.meta.url),
      'utf8',
    )
    // The empty-text branch must set the same flag a hard failure sets,
    // because that flag is what renders "Use browser dictation".
    const emptyBranch = source.slice(source.indexOf('No speech recognized locally') - 600)
    expect(emptyBranch).toContain('setLocalFailed(true)')
    expect(source).toContain('showBrowserFallbackAction')
  })
})

describe('HTTP backend body bounds', () => {
  /** A backend whose handler gets the raw response, for stalls and floods. */
  async function startRawBackend(handler: (res: import('node:http').ServerResponse) => void) {
    server = createServer((req, res) => {
      req.resume()
      req.on('end', () => handler(res))
    })
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
    const { port } = server.address() as AddressInfo
    return `http://127.0.0.1:${port}/v1/audio/transcriptions`
  }

  it('cuts off a backend that stalls after headers, and gives the slot back', async () => {
    // Headers and half a JSON body, then silence. The abort timer used
    // to be cleared when headers arrived, so this held a concurrency
    // slot until the hub restarted.
    const url = await startRawBackend((res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.write('{"text":"half')
    })
    const env = { LOCAL_TRANSCRIBE_URL: url, LOCAL_TRANSCRIBE_TIMEOUT_MS: '250' }
    const started = Date.now()
    await expect(transcribeAudioLocal({ ...AUDIO, userId: 'alice' }, env)).rejects.toThrow(
      /stalled mid-response/,
    )
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(transcribeConcurrencyInFlight()).toEqual({ global: 0, users: 0 })
  })

  it('refuses a response past the byte cap instead of buffering it', async () => {
    const timers: ReturnType<typeof setInterval>[] = []
    release.push(() => timers.forEach(clearInterval))
    const url = await startRawBackend((res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      timers.push(setInterval(() => res.write('x'.repeat(256 * 1024)), 5))
    })
    const env = { LOCAL_TRANSCRIBE_URL: url, LOCAL_TRANSCRIBE_TIMEOUT_MS: '10000' }
    const started = Date.now()
    await expect(transcribeAudioLocal({ ...AUDIO, userId: 'alice' }, env)).rejects.toThrow(
      /more than .* bytes/,
    )
    expect(Date.now() - started).toBeLessThan(3_000)
    expect(transcribeConcurrencyInFlight()).toEqual({ global: 0, users: 0 })
  })

  it('still reads an ordinary transcript whole', async () => {
    const url = await startRawBackend((res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ text: 'a normal dictation' }))
    })
    await expect(
      transcribeAudioLocal({ ...AUDIO, userId: 'alice' }, { LOCAL_TRANSCRIBE_URL: url }),
    ).resolves.toMatchObject({ text: 'a normal dictation' })
  })
})
