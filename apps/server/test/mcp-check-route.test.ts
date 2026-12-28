/** Who may check an MCP server: the same gates as turning it on, and nothing gets switched on. */
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'

describe('POST /api/devices/:deviceId/mcp/servers/:name/check', () => {
  let db: Db
  let app: FastifyInstance
  let headers: { cookie: string }
  const previous = { ...process.env }

  beforeAll(async () => {
    process.env.INSTANCE_SECRET_KEY = 'c'.repeat(64)
    process.env.MOREHELM_TEST_ALLOW_LOCAL_EXECUTION = '1'
    delete process.env.MOREHELM_ALLOW_HUB_LOCAL_ORG_MCP
    db = await createTestDb()
    app = buildApp(db)
    await app.ready()
    resetRateLimits()
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'alice@example.com', name: 'Alice', password: 'Password123!', orgName: 'Check' },
    })
    const raw = res.headers['set-cookie']
    headers = { cookie: (Array.isArray(raw) ? raw[0]! : String(raw)).split(';')[0]! }
    const put = await app.inject({
      method: 'PUT',
      url: '/api/mcp/servers/demo',
      headers,
      payload: { type: 'local', command: [process.execPath, '-e', 'process.exit(3)'], enabled: true },
    })
    expect(put.statusCode).toBe(200)
  })
  afterAll(async () => {
    await app.close()
    process.env = previous
  })

  it('refuses an unknown computer, and a command the hub is not allowed to run', async () => {
    const check = (device: string, name = 'demo') =>
      app.inject({ method: 'POST', url: `/api/devices/${device}/mcp/servers/${name}/check`, headers, payload: {} })
    expect((await check('nope')).statusCode).toBe(404)

    const made = await app.inject({ method: 'POST', url: '/api/devices', headers, payload: { name: 'Hub', kind: 'local' } })
    expect(made.statusCode).toBeLessThan(300)
    const id = (made.json() as { id: string }).id
    expect((await check(id, 'missing')).statusCode).toBe(404)
    const refused = await check(id)
    expect(refused.statusCode).toBe(409)
    expect(refused.json().error).toContain('MOREHELM_ALLOW_HUB_LOCAL_ORG_MCP')

    process.env.MOREHELM_ALLOW_HUB_LOCAL_ORG_MCP = '1'
    const ran = await check(id)
    expect(ran.statusCode).toBe(200)
    expect(ran.json()).toMatchObject({ ok: false, tools: [] })
    const audit = await db.get<{ metadata_json: string }>(
      `SELECT metadata_json FROM audit_events WHERE action = 'mcp.server.check'`,
    )
    expect(audit).toBeTruthy()
  })
})
