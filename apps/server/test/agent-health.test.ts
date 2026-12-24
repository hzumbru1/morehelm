import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  checkOpenTerminalAgentHealth,
  clearAgentHealthCache,
} from '../src/device/agent-health.js'

/**
 * The health cache must key on the device token (via a fingerprint):
 * after an admin fixes a wrong token, the very next probe has to use the
 * new token instead of replaying the cached 401 for the rest of the TTL.
 * The stub Open Terminal answers 401 for any token but "good-token".
 */
describe('agent health probe cache', () => {
  let server: Server
  let baseUrl: string
  let hits = 0

  beforeAll(async () => {
    server = createServer((req, res) => {
      hits += 1
      if (req.headers.authorization !== 'Bearer good-token') {
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ agents: [{ id: 'opencode', available: true }] }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  beforeEach(() => {
    clearAgentHealthCache()
    hits = 0
  })

  it('reuses a cached result for the same token', async () => {
    const config = { baseUrl, token: 'good-token' }
    const first = await checkOpenTerminalAgentHealth(config, { owner: 'org-1' })
    const second = await checkOpenTerminalAgentHealth(config, { owner: 'org-1' })
    expect(first.available).toBe(true)
    expect(second.available).toBe(true)
    expect(hits).toBe(1)
  })

  it('reports a device that answered as reachable, even when its agent is missing', async () => {
    expect((await checkOpenTerminalAgentHealth({ baseUrl, token: 'good-token' })).reachable).toBe(true)
    const missing = await checkOpenTerminalAgentHealth(
      { baseUrl, token: 'good-token' },
      { provider: 'not-installed' },
    )
    expect(missing).toMatchObject({ available: false, reachable: true })
    const down = await checkOpenTerminalAgentHealth({ baseUrl: 'http://127.0.0.1:1', token: 'x' })
    expect(down).toMatchObject({ available: false, reachable: false })
  })

  it('probes again immediately when the token changes', async () => {
    const bad = await checkOpenTerminalAgentHealth(
      { baseUrl, token: 'stale-token' },
      { owner: 'org-1' },
    )
    expect(bad.available).toBe(false)
    const fixed = await checkOpenTerminalAgentHealth(
      { baseUrl, token: 'good-token' },
      { owner: 'org-1' },
    )
    expect(fixed.available).toBe(true)
    expect(hits).toBe(2)
  })
})
