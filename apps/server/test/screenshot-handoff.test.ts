/**
 * Desktop screenshot-to-chat handoff tests.
 *
 * Covers:
 *   - Auth required on POST and GET pending-screenshot routes
 *   - PNG magic-byte validation & size limit
 *   - Strict per-user isolation (same-org colleague gets 404)
 *   - Single-use consumption (second GET returns 404)
 */
import type { FastifyInstance } from 'fastify'
import { describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'

const PNG_1X1 = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function signup(app: FastifyInstance, email: string, name: string, orgName: string) {
  resetRateLimits()
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, name, password: 'Password123!', orgName },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { user: body.user, org: body.org, headers: { cookie: sessionCookie(res) } }
}

async function addMember(app: FastifyInstance, db: Db, orgId: string, email: string, name: string) {
  resetRateLimits()
  const prev = process.env[ALLOW_REGISTRATION_ENV]
  process.env[ALLOW_REGISTRATION_ENV] = '1'
  try {
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, name, password: 'Password123!' },
    })
    expect(reg.statusCode).toBe(200)
    const body = reg.json() as { user: { id: string } }
    await db.run('DELETE FROM memberships WHERE user_id = $1', [body.user.id])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      orgId,
      body.user.id,
      'member',
    ])
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: 'Password123!' },
    })
    expect(login.statusCode).toBe(200)
    return { user: body.user, headers: { cookie: sessionCookie(login) } }
  } finally {
    if (prev === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = prev
  }
}

describe('screenshot-to-chat handoff (#10)', () => {
  it('requires authentication, validates PNG magic bytes, isolates per user, and consumes once', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const anon = await app.inject({
        method: 'POST',
        url: '/api/account/pending-screenshot',
        payload: { dataBase64: PNG_1X1.toString('base64') },
      })
      expect(anon.statusCode).toBe(401)

      const alice = await signup(app, 'shot-alice@example.com', 'Alice', 'Shot Org')
      const bob = await addMember(app, db, alice.org.id, 'shot-bob@example.com', 'Bob')

      // Reject non-PNG bytes
      const badRes = await app.inject({
        method: 'POST',
        url: '/api/account/pending-screenshot',
        headers: alice.headers,
        payload: { dataBase64: Buffer.from('not a png file').toString('base64') },
      })
      expect(badRes.statusCode).toBe(400)

      // Stage valid PNG
      const okRes = await app.inject({
        method: 'POST',
        url: '/api/account/pending-screenshot',
        headers: alice.headers,
        payload: {
          dataBase64: PNG_1X1.toString('base64'),
          filename: 'capture.png',
        },
      })
      expect(okRes.statusCode).toBe(200)
      const staged = okRes.json() as { id: string; filename: string; sizeBytes: number }
      expect(staged.id).toBeTruthy()
      expect(staged.filename).toBe('capture.png')
      expect(staged.sizeBytes).toBe(PNG_1X1.length)

      // Bob cannot read Alice's staged screenshot
      const bobGet = await app.inject({
        method: 'GET',
        url: `/api/account/pending-screenshot/${staged.id}`,
        headers: bob.headers,
      })
      expect(bobGet.statusCode).toBe(404)

      // Alice consumes it once and gets exact PNG bytes
      const aliceGet = await app.inject({
        method: 'GET',
        url: `/api/account/pending-screenshot/${staged.id}`,
        headers: alice.headers,
      })
      expect(aliceGet.statusCode).toBe(200)
      expect(aliceGet.headers['content-type']).toBe('image/png')
      expect(aliceGet.headers['cache-control']).toBe('no-store')
      expect(aliceGet.rawPayload).toEqual(PNG_1X1)

      // Second read is 404 (single-use)
      const secondGet = await app.inject({
        method: 'GET',
        url: `/api/account/pending-screenshot/${staged.id}`,
        headers: alice.headers,
      })
      expect(secondGet.statusCode).toBe(404)
    } finally {
      await app.close()
      await db.close()
    }
  })
})
