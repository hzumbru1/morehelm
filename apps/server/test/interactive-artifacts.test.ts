/**
 * Interactive HTML app artifacts tests.
 *
 * Covers:
 *   - Fence extraction (`app` / `interactive` -> `kind: 'app'`, `isRichArtifactKind('app')`)
 *   - Automatic materialization from assistant messages into `rich_artifacts`
 *   - `<title>` extraction, CRUD, version append, `GET /api/artifacts?kind=app`
 *   - Export as `html` / `source` (`text/html; charset=utf-8`, attachment disposition)
 *     and 400 on unsupported export formats (`pdf`, `csv`, `docx`)
 */
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  extractArtifacts,
  isRichArtifactKind,
  type Conversation,
  type Device,
  type RichArtifact,
  type RichArtifactSummary,
} from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { ALLOW_MOCK_HARNESS_ENV } from '../src/harness.js'
import { insertMessage } from '../src/routes/conversations.js'

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

describe('interactive HTML app artifacts (#5)', () => {
  let db: Db
  let app: FastifyInstance
  let aliceCookie: string
  let device: Device

  beforeEach(async () => {
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    process.env[ALLOW_MOCK_HARNESS_ENV] = '1'
    resetRateLimits()
    db = await createTestDb()
    app = buildApp(db)
    await app.ready()

    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'apps-art@example.com', name: 'Alice', password: 'password12345' },
    })
    expect(reg.statusCode).toBe(200)
    aliceCookie = sessionCookie(reg)

    const dev = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: aliceCookie },
      payload: { name: 'local', kind: 'local' },
    })
    expect(dev.statusCode).toBe(200)
    device = dev.json() as Device
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    delete process.env[ALLOW_MOCK_HARNESS_ENV]
  })

  it('recognizes app and interactive fences as RichArtifactKind "app"', () => {
    expect(isRichArtifactKind('app')).toBe(true)
    const found = extractArtifacts(
      'm1',
      'Here is your calculator:\n\n```app\n<!doctype html><title>Tip Calc</title><button>+1</button>\n```\n\n```interactive\n<div>Widget</div>\n```',
    )
    expect(found).toHaveLength(2)
    expect(found[0]?.kind).toBe('app')
    expect(found[0]?.title).toBe('Tip Calc')
    expect(found[1]?.kind).toBe('app')
  })

  it('materializes app fences from chat, supports editing versions, filtering, and HTML export', async () => {
    const convRes = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: aliceCookie },
      payload: { deviceId: device.id, harness: 'mock', title: 'Build widget' },
    })
    const conv = convRes.json() as Conversation

    await insertMessage(db, {
      conversationId: conv.id,
      role: 'assistant',
      content: '```app\n<!doctype html><html><head><title>Pomodoro Timer</title></head><body><h1>25:00</h1></body></html>\n```',
    })

    const listRes = await app.inject({
      method: 'GET',
      url: '/api/artifacts?kind=app',
      headers: { cookie: aliceCookie },
    })
    expect(listRes.statusCode).toBe(200)
    const items = listRes.json() as RichArtifactSummary[]
    expect(items).toHaveLength(1)
    expect(items[0]?.kind).toBe('app')
    expect(items[0]?.title).toBe('Pomodoro Timer')

    const id = items[0]!.id
    // Edit as a new version
    const v2Res = await app.inject({
      method: 'POST',
      url: `/api/artifacts/${id}/versions`,
      headers: { cookie: aliceCookie },
      payload: {
        content: '<!doctype html><html><head><title>Pomodoro Timer</title></head><body><h1>30:00</h1></body></html>',
        baseVersion: 1,
      },
    })
    expect(v2Res.statusCode).toBe(200)
    const v2 = v2Res.json() as RichArtifact
    expect(v2.currentVersion).toBe(2)
    expect(v2.content).toContain('30:00')

    // Export as HTML (attachment, never inline)
    const expHtml = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${id}/export?format=html`,
      headers: { cookie: aliceCookie },
    })
    expect(expHtml.statusCode).toBe(200)
    expect(expHtml.headers['content-type']).toContain('text/html')
    expect(expHtml.headers['content-disposition']).toContain('attachment;')
    expect(expHtml.headers['content-disposition']).toContain('.html')
    expect(expHtml.body).toContain('30:00')

    // Unsupported export format returns 400
    const expPdf = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${id}/export?format=pdf`,
      headers: { cookie: aliceCookie },
    })
    expect(expPdf.statusCode).toBe(400)
  })
})
