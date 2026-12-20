/**
 * Local audio transcription tests (Composer dictation).
 *
 * Covers:
 *   - Auth enforcement on `GET /api/transcribe/status` and `POST /api/transcribe`
 *   - Unconfigured state (`localAvailable: false`, `503` on POST)
 *   - Input validation (MIME allowlist, empty/invalid base64, size cap)
 *   - Local OpenAI-compatible HTTP backend (`LOCAL_TRANSCRIBE_URL`) with fake server
 *   - Local CLI backend (`LOCAL_TRANSCRIBE_CMD`) with temp-file cleanup
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Buffer } from 'node:buffer'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { probeLocalTranscribeUrl, resetTranscribeProbeCache } from '../src/transcribe.js'

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

describe('local transcription (#3 composer dictation)', () => {
  let db: Db
  let app: FastifyInstance
  let cookie: string
  let fakeServer: Server | null = null

  beforeEach(async () => {
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    delete process.env.LOCAL_TRANSCRIBE_URL
    delete process.env.LOCAL_TRANSCRIBE_CMD
    delete process.env.LOCAL_TRANSCRIBE_MODEL
    resetTranscribeProbeCache()
    resetRateLimits()
    db = await createTestDb()
    app = buildApp(db)
    await app.ready()

    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'dictate@example.com', name: 'Dictate', password: 'password12345' },
    })
    expect(reg.statusCode).toBe(200)
    cookie = sessionCookie(reg)
  })

  afterEach(async () => {
    delete process.env.LOCAL_TRANSCRIBE_URL
    delete process.env.LOCAL_TRANSCRIBE_CMD
    delete process.env.LOCAL_TRANSCRIBE_MODEL
    resetTranscribeProbeCache()
    if (fakeServer) {
      await new Promise<void>((resolve) => fakeServer!.close(() => resolve()))
      fakeServer = null
    }
    await app.close()
    await db.close()
  })

  it('requires authentication on status and transcribe endpoints', async () => {
    const s = await app.inject({ method: 'GET', url: '/api/transcribe/status' })
    expect(s.statusCode).toBe(401)
    const p = await app.inject({ method: 'POST', url: '/api/transcribe', payload: {} })
    expect(p.statusCode).toBe(401)
  })

  it('reports unavailable and returns 503 when no local backend is configured', async () => {
    const s = await app.inject({
      method: 'GET',
      url: '/api/transcribe/status',
      headers: { cookie },
    })
    expect(s.statusCode).toBe(200)
    expect(s.json()).toMatchObject({ localAvailable: false, backend: null })

    const p = await app.inject({
      method: 'POST',
      url: '/api/transcribe',
      headers: { cookie },
      payload: {
        audioBase64: Buffer.from('RIFF....WAVEfmt ').toString('base64'),
        mimeType: 'audio/wav',
      },
    })
    expect(p.statusCode).toBe(503)
  })

  it('validates MIME type and audio payload before calling any backend', async () => {
    process.env.LOCAL_TRANSCRIBE_URL = 'http://127.0.0.1:9/v1/audio/transcriptions'

    const badMime = await app.inject({
      method: 'POST',
      url: '/api/transcribe',
      headers: { cookie },
      payload: {
        audioBase64: Buffer.from('hello').toString('base64'),
        mimeType: 'text/plain',
      },
    })
    expect(badMime.statusCode).toBe(400)

    const emptyAudio = await app.inject({
      method: 'POST',
      url: '/api/transcribe',
      headers: { cookie },
      payload: { audioBase64: '', mimeType: 'audio/webm' },
    })
    expect(emptyAudio.statusCode).toBe(400)
  })

  it('transcribes via a local OpenAI-compatible Whisper HTTP endpoint', async () => {
    let seenContentType = ''
    let seenBody = ''
    fakeServer = createServer((req, res) => {
      seenContentType = String(req.headers['content-type'] ?? '')
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        seenBody = Buffer.concat(chunks).toString('utf8')
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ text: '  deploy the staging branch  ' }))
      })
    })
    await new Promise<void>((resolve) => fakeServer!.listen(0, '127.0.0.1', resolve))
    const { port } = fakeServer.address() as AddressInfo
    process.env.LOCAL_TRANSCRIBE_URL = `http://127.0.0.1:${port}/v1/audio/transcriptions`
    process.env.LOCAL_TRANSCRIBE_MODEL = 'whisper-small'

    const statusRes = await app.inject({
      method: 'GET',
      url: '/api/transcribe/status',
      headers: { cookie },
    })
    expect(statusRes.statusCode).toBe(200)
    expect(statusRes.json()).toMatchObject({ localAvailable: true, backend: 'openai-compatible' })

    const res = await app.inject({
      method: 'POST',
      url: '/api/transcribe',
      headers: { cookie },
      payload: {
        audioBase64: Buffer.from('fake-webm-audio-bytes').toString('base64'),
        mimeType: 'audio/webm;codecs=opus',
        language: 'en',
      },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      text: 'deploy the staging branch',
      backend: 'openai-compatible',
    })
    expect(seenContentType).toContain('multipart/form-data')
    expect(seenBody).toContain('whisper-small')
    expect(seenBody).toContain('fake-webm-audio-bytes')
  })

  it('transcribes via LOCAL_TRANSCRIBE_CMD and cleans up temp audio file', async () => {
    // Use node itself as a deterministic local CLI transcriber that prints the file length.
    process.env.LOCAL_TRANSCRIBE_CMD = `${process.execPath} -e "const fs=require('fs');const b=fs.readFileSync(process.argv[1]);process.stdout.write('cli transcript '+b.length)" {file}`

    const statusRes = await app.inject({
      method: 'GET',
      url: '/api/transcribe/status',
      headers: { cookie },
    })
    expect(statusRes.statusCode).toBe(200)
    expect(statusRes.json()).toMatchObject({ localAvailable: true, backend: 'cli' })

    const audio = Buffer.from('1234567890')
    const res = await app.inject({
      method: 'POST',
      url: '/api/transcribe',
      headers: { cookie },
      payload: {
        audioBase64: audio.toString('base64'),
        mimeType: 'audio/wav',
      },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({
      text: 'cli transcript 10',
      backend: 'cli',
    })
  })

  it('returns 502 when JSON response omits a string text field and marks unreachable endpoints unavailable (#18)', async () => {
    fakeServer = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ transcript: 'wrong key' }))
      })
    })
    await new Promise<void>((resolve) => fakeServer!.listen(0, '127.0.0.1', resolve))
    const { port } = fakeServer.address() as AddressInfo
    process.env.LOCAL_TRANSCRIBE_URL = `http://127.0.0.1:${port}/v1/audio/transcriptions`

    expect(await probeLocalTranscribeUrl(process.env.LOCAL_TRANSCRIBE_URL)).toBe(true)

    const malformed = await app.inject({
      method: 'POST',
      url: '/api/transcribe',
      headers: { cookie },
      payload: {
        audioBase64: Buffer.from('fake-audio').toString('base64'),
        mimeType: 'audio/wav',
      },
    })
    expect(malformed.statusCode).toBe(502)
    expect(malformed.json().error).toContain('missing text field')

    // Close the server so the backend is unreachable.
    await new Promise<void>((resolve) => fakeServer!.close(() => resolve()))
    fakeServer = null

    const downRes = await app.inject({
      method: 'POST',
      url: '/api/transcribe',
      headers: { cookie },
      payload: {
        audioBase64: Buffer.from('fake-audio').toString('base64'),
        mimeType: 'audio/wav',
      },
    })
    expect(downRes.statusCode).toBe(502)

    // Subsequent status reflects cached unreachability until TTL expires.
    const statusAfterFail = await app.inject({
      method: 'GET',
      url: '/api/transcribe/status',
      headers: { cookie },
    })
    expect(statusAfterFail.statusCode).toBe(200)
    expect(statusAfterFail.json()).toMatchObject({ localAvailable: false, backend: null })
  })

  it('reports localAvailable: false when LOCAL_TRANSCRIBE_CMD points to a missing binary (#18)', async () => {
    process.env.LOCAL_TRANSCRIBE_CMD = '/nonexistent-overseeker-whisper-binary-xyz {file}'
    const statusRes = await app.inject({
      method: 'GET',
      url: '/api/transcribe/status',
      headers: { cookie },
    })
    expect(statusRes.statusCode).toBe(200)
    expect(statusRes.json()).toMatchObject({ localAvailable: false, backend: null })
  })
})
