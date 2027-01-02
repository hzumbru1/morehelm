import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { type Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { ALLOW_MOCK_HARNESS_ENV } from '../src/harness.js'

let db: Db
let app: FastifyInstance

async function registerUser(email: string, password = 'Password123!'): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password, name: email.split('@')[0] },
  })
  expect(res.statusCode).toBe(200)
  const setCookie = res.headers['set-cookie']
  const raw = Array.isArray(setCookie) ? setCookie[0] : String(setCookie ?? '')
  return raw.split(';')[0]
}

async function mintPairingCode(cookie: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices/pairing-codes',
    headers: { cookie },
    payload: {},
  })
  expect(res.statusCode).toBe(200)
  const body = res.json<{ code: string }>()
  return body.code
}

beforeEach(async () => {
  process.env[INSTANCE_SECRET_KEY_ENV] = '42'.repeat(32)
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  process.env[ALLOW_MOCK_HARNESS_ENV] = '1'
  resetRateLimits()
  db = await createTestDb()
  app = await buildApp(db, { enforceLegalAcceptance: false })
})

afterEach(async () => {
  await app.close()
  await db.close()
})

describe('POST /api/pair/claim machineId deduplication', () => {
  it('updates the existing device in place when the same owner re-pairs the same machineId', async () => {
    const cookie = await registerUser('owner@example.com')

    const code1 = await mintPairingCode(cookie)
    const claim1 = await app.inject({
      method: 'POST',
      url: '/api/pair/claim',
      payload: {
        code: code1,
        name: 'Workstation-A',
        transport: 'tunnel',
        machineId: '7c2a9f14-3b6d-4e81-a0c5-9d1e6f2b8a43',
      },
    })
    expect(claim1.statusCode).toBe(200)
    const first = claim1.json<{ ok: boolean; deviceId: string; tunnelToken: string; deduplicated?: boolean }>()
    expect(first.ok).toBe(true)
    expect(first.deviceId).toBeTruthy()
    expect(first.tunnelToken).toBeTruthy()
    expect(first.deduplicated).toBeUndefined()

    // Simulate the device being disconnected before re-pair.
    await db.run('UPDATE devices SET disconnected_at = $1 WHERE id = $2', ['2026-01-01T00:00:00.000Z', first.deviceId])

    const code2 = await mintPairingCode(cookie)
    const claim2 = await app.inject({
      method: 'POST',
      url: '/api/pair/claim',
      payload: {
        code: code2,
        name: 'Workstation-A-Renamed',
        transport: 'tunnel',
        machineId: '7c2a9f14-3b6d-4e81-a0c5-9d1e6f2b8a43',
      },
    })
    expect(claim2.statusCode).toBe(200)
    const second = claim2.json<{ ok: boolean; deviceId: string; tunnelToken: string; deduplicated?: boolean }>()
    expect(second.ok).toBe(true)
    expect(second.deviceId).toBe(first.deviceId)
    expect(second.deduplicated).toBe(true)
    expect(second.tunnelToken).toBeTruthy()
    expect(second.tunnelToken).not.toBe(first.tunnelToken)

    const rows = await db.all<{ id: string; name: string; disconnected_at: string | null }>(
      "SELECT id, name, disconnected_at FROM devices WHERE kind = 'open-terminal'",
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe(first.deviceId)
    expect(rows[0]?.name).toBe('Workstation-A-Renamed')
    expect(rows[0]?.disconnected_at).toBeNull()
  })

  it('does not collide across different owners and preserves legacy multi-device behavior without machineId', async () => {
    const owner1 = await registerUser('alice@example.com')
    const owner2 = await registerUser('bob@example.com')

    const c1 = await mintPairingCode(owner1)
    const r1 = await app.inject({
      method: 'POST',
      url: '/api/pair/claim',
      payload: { code: c1, name: 'SharedBox', transport: 'tunnel', machineId: 'b84d0e2a-51f7-4c39-8a6b-2d9c7e1f0a55' },
    })
    expect(r1.statusCode).toBe(200)

    const c2 = await mintPairingCode(owner2)
    const r2 = await app.inject({
      method: 'POST',
      url: '/api/pair/claim',
      payload: { code: c2, name: 'SharedBox', transport: 'tunnel', machineId: 'b84d0e2a-51f7-4c39-8a6b-2d9c7e1f0a55' },
    })
    expect(r2.statusCode).toBe(200)
    expect(r2.json<{ deviceId: string }>().deviceId).not.toBe(r1.json<{ deviceId: string }>().deviceId)

    // Without machineId, same owner creates a distinct device row as before.
    const c3 = await mintPairingCode(owner1)
    const r3 = await app.inject({
      method: 'POST',
      url: '/api/pair/claim',
      payload: { code: c3, name: 'SharedBox', transport: 'tunnel' },
    })
    expect(r3.statusCode).toBe(200)
    expect(r3.json<{ deviceId: string }>().deviceId).not.toBe(r1.json<{ deviceId: string }>().deviceId)
  })
})
