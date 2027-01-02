/** Re-pairing replaces a device, so the machine id must be a secret only that machine holds. */
import { readFileSync } from 'node:fs'
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { parseMachineId } from '../src/routes/pair-claim.js'
import { createTestDb } from './helpers/db.js'

const ID = '2f1b6c9e-7a34-4d0b-9c55-1e8a4b7d2f60'
let db: Db
let app: FastifyInstance
let dropped: string[]
let saved: string | undefined

beforeEach(async () => {
  saved = process.env[ALLOW_REGISTRATION_ENV]
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  resetRateLimits()
  db = await createTestDb()
  app = Fastify()
  await app.register(cookie)
  registerAuthRoutes(app, db)
  dropped = []
  registerDeviceRoutes(app, db, {
    nodeTunnels: { disconnectDevice: (id: string) => void dropped.push(id), isConnected: () => false } as never,
  })
  await app.ready()
})
afterEach(async () => {
  await app.close()
  await db.close()
  if (saved === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
  else process.env[ALLOW_REGISTRATION_ENV] = saved
})

async function pairTwice() {
  const reg = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'alice@example.com', password: 'correct-horse-battery', name: 'A', acceptLegal: true },
  })
  const headers = { cookie: String([reg.headers['set-cookie']].flat()[0]).split(';')[0]! }
  const claim = async () => {
    const minted = await app.inject({ method: 'POST', url: '/api/devices/pairing-codes', headers, payload: {} })
    const res = await app.inject({
      method: 'POST',
      url: '/api/pair/claim',
      payload: { code: (minted.json() as { code: string }).code, name: 'Box', transport: 'tunnel', machineId: ID },
    })
    return (res.json() as { deviceId: string }).deviceId
  }
  return [await claim(), await claim()] as const
}

describe('re-pairing by machine id', () => {
  it('stores only a hash and drops the replaced tunnel', async () => {
    const [first, second] = await pairTwice()
    expect(second).toBe(first)
    const row = await db.get<{ config_json: string }>('SELECT config_json FROM devices WHERE id = $1', [first])
    expect(row!.config_json).not.toContain(ID)
    expect(dropped).toEqual([first])
  })

  it('ignores an id too short to be a secret', () => {
    expect(parseMachineId('machine-uuid-1234-5678')).toBeNull()
    expect(parseMachineId(ID)).toBe(ID)
  })

  it('is random, never a hardware id other software can read', () => {
    for (const file of ['install.sh', 'install.ps1']) {
      const source = readFileSync(new URL(`../../../scripts/install/${file}`, import.meta.url), 'utf8')
      expect(source).not.toMatch(/IOPlatformUUID|\/etc\/machine-id|MachineGuid/)
    }
  })
})
