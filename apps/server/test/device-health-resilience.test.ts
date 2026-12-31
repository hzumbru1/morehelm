/**
 * Device health probe resilience tests:
 * - `?fresh=1` / `?fresh=true` bypasses the 20s negative unreachable cache
 * - 1 automatic transient retry (~600ms) for previously-online open-terminal devices
 *   on `ECONNRESET` / `ETIMEDOUT` / `UND_ERR_SOCKET` / `fetch failed`
 * - Fast-fail budget (`<= 4.5s`) preserved for truly unreachable / ECONNREFUSED devices
 * - `isHubLocal` hint exposed on device responses (`true` for local hub, `false` for paired)
 *
 * Run from `apps/server`:
 *   npx vitest run --configLoader native test/device-health-resilience.test.ts
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import {
  AGENT_HEALTH_TRANSIENT_RETRY_DELAY_MS,
  checkOpenTerminalAgentHealth,
  clearAgentHealthCache,
} from '../src/device/agent-health.js'
import { OpenTerminalRequestError, isTransientOpenTerminalError } from '../src/device/open-terminal.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { ALLOW_LOCAL_TERMINAL_ENV } from '../src/device/local-execution.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { createTestDb } from './helpers/db.js'

const FAKE_TOKEN = 'fake-health-resilience-token'
const TEST_INSTANCE_SECRET_KEY = '54'.repeat(32)

let savedInstanceSecretKey: string | undefined
let savedAllowRegistration: string | undefined
let savedAllowLocalTerminal: string | undefined

beforeEach(() => {
  savedInstanceSecretKey = process.env[INSTANCE_SECRET_KEY_ENV]
  savedAllowRegistration = process.env[ALLOW_REGISTRATION_ENV]
  savedAllowLocalTerminal = process.env[ALLOW_LOCAL_TERMINAL_ENV]
  process.env[INSTANCE_SECRET_KEY_ENV] = TEST_INSTANCE_SECRET_KEY
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  clearAgentHealthCache()
  resetRateLimits()
})

afterEach(() => {
  clearAgentHealthCache()
  if (savedInstanceSecretKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
  else process.env[INSTANCE_SECRET_KEY_ENV] = savedInstanceSecretKey
  if (savedAllowRegistration === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
  else process.env[ALLOW_REGISTRATION_ENV] = savedAllowRegistration
  if (savedAllowLocalTerminal === undefined) delete process.env[ALLOW_LOCAL_TERMINAL_ENV]
  else process.env[ALLOW_LOCAL_TERMINAL_ENV] = savedAllowLocalTerminal
})

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

async function registerUser(app: FastifyInstance, email: string, name: string): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'correct-horse-battery-staple', name },
  })
  expect(res.statusCode).toBe(200)
  const setCookie = res.headers['set-cookie']
  const cookieHeader = Array.isArray(setCookie) ? setCookie[0] : setCookie
  const cookie = (cookieHeader ?? '').split(';')[0] ?? ''
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { id: body.user.id, orgId: body.org.id, cookie }
}

async function addPairedDevice(
  app: FastifyInstance,
  cookie: string,
  name: string,
  baseUrl: string,
): Promise<{ id: string; isHubLocal?: boolean }> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie },
    payload: {
      name,
      kind: 'open-terminal',
      baseUrl,
      token: FAKE_TOKEN,
    },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as { id: string; isHubLocal?: boolean }
}

async function startToggleableAgentServer(
  onRequest: (attempt: number, req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ baseUrl: string; getAttempts: () => number; close: () => Promise<void> }> {
  let attempts = 0
  const server = createServer((req, res) => {
    attempts += 1
    onRequest(attempts, req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    getAttempts: () => attempts,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

function sendHealthyAgents(res: ServerResponse): void {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(
    JSON.stringify({
      protocol_version: 1,
      agents: [
        {
          id: 'opencode',
          name: 'OpenCode',
          models: [{ id: 'openai/gpt-test', name: 'OpenAI / GPT Test' }],
          available: true,
        },
      ],
    }),
  )
}

describe('device health probe resilience', () => {
  it('classifies transient network blips separately from hard ECONNREFUSED/auth failures', () => {
    expect(AGENT_HEALTH_TRANSIENT_RETRY_DELAY_MS).toBe(600)

    expect(
      isTransientOpenTerminalError(
        new OpenTerminalRequestError(
          'upstream',
          'open-terminal is unreachable: socket hang up',
          undefined,
          true,
          'ECONNRESET',
        ),
      ),
    ).toBe(true)

    expect(
      isTransientOpenTerminalError(
        new OpenTerminalRequestError(
          'upstream',
          'open-terminal is unreachable: connect ETIMEDOUT 100.64.0.1:8000',
          undefined,
          true,
          'ETIMEDOUT',
        ),
      ),
    ).toBe(true)

    expect(
      isTransientOpenTerminalError(
        new OpenTerminalRequestError(
          'upstream',
          'open-terminal is unreachable: fetch failed',
          undefined,
          true,
          'UND_ERR_SOCKET',
        ),
      ),
    ).toBe(true)

    expect(
      isTransientOpenTerminalError(
        new OpenTerminalRequestError(
          'upstream',
          'open-terminal is unreachable: connect ECONNREFUSED 127.0.0.1:61235',
          undefined,
          true,
          'ECONNREFUSED',
        ),
      ),
    ).toBe(false)

    expect(
      isTransientOpenTerminalError(
        new OpenTerminalRequestError('upstream', 'open-terminal rejected the device token (HTTP 401)', 401, false),
      ),
    ).toBe(false)
  })

  it('bypasses the 20s negative unreachable cache when ?fresh=1 or ?fresh=true is requested', async () => {
    let healthy = false
    const upstream = await startToggleableAgentServer((_attempt, req, res) => {
      if (!healthy) {
        req.socket.destroy()
        return
      }
      sendHealthyAgents(res)
    })

    const db: Db = await createTestDb()
    const app = await buildApp(db)
    try {
      const alice = await registerUser(app, 'alice@example.com', 'Alice')
      const device = await addPairedDevice(app, alice.cookie, 'Workstation', upstream.baseUrl)

      // Initial probe sees down server -> populates 20s negative cache & marks offline.
      const first = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/health`,
        headers: { cookie: alice.cookie },
      })
      expect(first.statusCode).toBe(200)
      expect(first.json()).toMatchObject({
        deviceId: device.id,
        reachable: false,
        agentAvailable: false,
      })
      const attemptsAfterFirst = upstream.getAttempts()
      expect(attemptsAfterFirst).toBe(1)

      // Device comes back online, but a cached non-fresh probe still sees negative cache.
      healthy = true
      const cached = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/health`,
        headers: { cookie: alice.cookie },
      })
      expect(cached.statusCode).toBe(200)
      expect(cached.json()).toMatchObject({ reachable: false, agentAvailable: false })
      expect(upstream.getAttempts()).toBe(attemptsAfterFirst)

      // `?fresh=1` bypasses the 20s negative cache and runs an immediate live probe.
      const fresh = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/health?fresh=1`,
        headers: { cookie: alice.cookie },
      })
      expect(fresh.statusCode).toBe(200)
      expect(fresh.json()).toMatchObject({
        deviceId: device.id,
        reachable: true,
        agentAvailable: true,
      })
      expect(upstream.getAttempts()).toBe(attemptsAfterFirst + 1)

      // `?fresh=true` also forces a fresh live probe instead of returning the 60s cached success.
      const freshTrue = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/health?fresh=true`,
        headers: { cookie: alice.cookie },
      })
      expect(freshTrue.statusCode).toBe(200)
      expect(freshTrue.json()).toMatchObject({
        deviceId: device.id,
        reachable: true,
        agentAvailable: true,
      })
      expect(upstream.getAttempts()).toBe(attemptsAfterFirst + 2)
    } finally {
      await app.close()
      await db.close()
      await upstream.close()
    }
  })

  it('retries once automatically after a transient socket drop for a previously online device without flipping it offline', async () => {
    let phase: 'initial' | 'blip' = 'initial'
    let blipAttempts = 0
    const upstream = await startToggleableAgentServer((_attempt, req, res) => {
      if (phase === 'initial') {
        sendHealthyAgents(res)
        return
      }
      blipAttempts += 1
      if (blipAttempts === 1) {
        // Simulate a single transient TCP reset / socket hang up.
        req.socket.destroy()
        return
      }
      sendHealthyAgents(res)
    })

    const db: Db = await createTestDb()
    const app = await buildApp(db)
    try {
      const alice = await registerUser(app, 'alice@example.com', 'Alice')
      const device = await addPairedDevice(app, alice.cookie, 'Studio', upstream.baseUrl)

      // Establish the device as 'online' in the DB first.
      const online = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/health?fresh=1`,
        headers: { cookie: alice.cookie },
      })
      expect(online.statusCode).toBe(200)
      expect(online.json()).toMatchObject({ reachable: true, agentAvailable: true })

      // Trigger one transient socket drop on the next live probe.
      phase = 'blip'
      const startedAt = Date.now()
      const recovered = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/health?fresh=1`,
        headers: { cookie: alice.cookie },
      })
      const elapsedMs = Date.now() - startedAt

      expect(recovered.statusCode).toBe(200)
      expect(recovered.json()).toMatchObject({
        deviceId: device.id,
        reachable: true,
        agentAvailable: true,
      })
      expect(blipAttempts).toBe(2)
      // Must wait for the ~600ms transient backoff while staying well below the 4.5s bound.
      expect(elapsedMs).toBeGreaterThanOrEqual(450)
      expect(elapsedMs).toBeLessThan(4_500)

      // DB row must remain 'online' (never falsely flipped to 'offline').
      const row = await db.get<{ status: string }>('SELECT status FROM devices WHERE id = $1', [device.id])
      expect(row?.status).toBe('online')
    } finally {
      await app.close()
      await db.close()
      await upstream.close()
    }
  })

  it('keeps truly unreachable probes fast-fail within the timeout budget without retrying stalled timeouts or ECONNREFUSED', async () => {
    // 1. Stalled blackholed socket: budget is 450ms, must NOT sleep 600ms + another 450ms.
    const openSockets = new Set<IncomingMessage['socket']>()
    const stalledServer = await startToggleableAgentServer((_attempt, req, _res) => {
      openSockets.add(req.socket)
      // Intentionally never respond to simulate a blackholed peer.
    })

    try {
      const startedAt = Date.now()
      const health = await checkOpenTerminalAgentHealth(
        { baseUrl: stalledServer.baseUrl, token: FAKE_TOKEN },
        {
          owner: 'org-1',
          deviceId: 'dev-stalled',
          timeoutMs: 450,
          force: true,
          retryTransient: true,
          transientRetryDelayMs: 600,
        },
      )
      const elapsedMs = Date.now() - startedAt
      expect(health.reachable).toBe(false)
      expect(health.available).toBe(false)
      expect(stalledServer.getAttempts()).toBe(1)
      expect(elapsedMs).toBeLessThan(1_200)
    } finally {
      for (const sock of openSockets) sock.destroy()
      await stalledServer.close()
    }

    // 2. Closed port (ECONNREFUSED): must fail immediately in 1 attempt without waiting 600ms.
    const closedServer = await startToggleableAgentServer((_a, _req, res) => sendHealthyAgents(res))
    const closedUrl = closedServer.baseUrl
    await closedServer.close()

    const startedRefused = Date.now()
    const refusedHealth = await checkOpenTerminalAgentHealth(
      { baseUrl: closedUrl, token: FAKE_TOKEN },
      {
        owner: 'org-1',
        deviceId: 'dev-refused',
        timeoutMs: 2_500,
        force: true,
        retryTransient: true,
        transientRetryDelayMs: 600,
      },
    )
    const refusedElapsed = Date.now() - startedRefused
    expect(refusedHealth.reachable).toBe(false)
    expect(refusedHealth.available).toBe(false)
    expect(refusedElapsed).toBeLessThan(500)
  })

  it('exposes isHubLocal hint on device payloads for local hub vs paired computers', async () => {
    process.env[ALLOW_LOCAL_TERMINAL_ENV] = '1'
    const db: Db = await createTestDb()
    const app = await buildApp(db)
    try {
      const alice = await registerUser(app, 'alice@example.com', 'Alice')

      const localRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: alice.cookie },
        payload: { name: 'Hub Host', kind: 'local' },
      })
      expect(localRes.statusCode).toBe(200)
      const localDevice = localRes.json() as { id: string; kind: string; isHubLocal?: boolean }
      expect(localDevice.kind).toBe('local')
      expect(localDevice.isHubLocal).toBe(true)

      const paired = await addPairedDevice(app, alice.cookie, 'Remote Box', 'http://100.64.0.1:8000')
      expect(paired.isHubLocal).toBe(false)

      const listRes = await app.inject({
        method: 'GET',
        url: '/api/devices',
        headers: { cookie: alice.cookie },
      })
      expect(listRes.statusCode).toBe(200)
      const devices = listRes.json() as Array<{ id: string; isHubLocal?: boolean }>
      expect(devices.find((d) => d.id === localDevice.id)?.isHubLocal).toBe(true)
      expect(devices.find((d) => d.id === paired.id)?.isHubLocal).toBe(false)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('rate-limits ?fresh=1 / ?refresh=1 / ?force=1 health probes per user and device while keeping cached probes unrestricted', async () => {
    const upstream1 = await startToggleableAgentServer((_attempt, _req, res) => {
      sendHealthyAgents(res)
    })
    const upstream2 = await startToggleableAgentServer((_attempt, _req, res) => {
      sendHealthyAgents(res)
    })

    const db: Db = await createTestDb()
    const app = await buildApp(db)
    try {
      const alice = await registerUser(app, 'alice@example.com', 'Alice')
      const device1 = await addPairedDevice(app, alice.cookie, 'Node One', upstream1.baseUrl)
      const device2 = await addPairedDevice(app, alice.cookie, 'Node Two', upstream2.baseUrl)

      // First 6 fresh probes across fresh/refresh/force succeed.
      const freshQueries = ['?fresh=1', '?fresh=true', '?refresh=1', '?refresh=true', '?force=1', '?force=true']
      for (const query of freshQueries) {
        const res = await app.inject({
          method: 'GET',
          url: `/api/devices/${device1.id}/health${query}`,
          headers: { cookie: alice.cookie },
        })
        expect(res.statusCode).toBe(200)
        expect(res.json()).toMatchObject({ deviceId: device1.id, reachable: true, agentAvailable: true })
      }
      expect(upstream1.getAttempts()).toBe(6)

      // 7th fresh probe within 60s returns 429 + Retry-After and MUST NOT hit Open Terminal.
      const throttled = await app.inject({
        method: 'GET',
        url: `/api/devices/${device1.id}/health?fresh=1`,
        headers: { cookie: alice.cookie },
      })
      expect(throttled.statusCode).toBe(429)
      expect(Number(throttled.headers['retry-after'])).toBeGreaterThanOrEqual(1)
      expect(upstream1.getAttempts()).toBe(6)

      // Non-fresh cached health probes remain unrestricted even while fresh probes are throttled.
      for (let i = 0; i < 3; i += 1) {
        const cached = await app.inject({
          method: 'GET',
          url: `/api/devices/${device1.id}/health`,
          headers: { cookie: alice.cookie },
        })
        expect(cached.statusCode).toBe(200)
        expect(cached.json()).toMatchObject({ deviceId: device1.id, reachable: true, agentAvailable: true })
      }
      expect(upstream1.getAttempts()).toBe(6)

      // A different device for the same user has its own per-device fresh-probe budget.
      const otherDevice = await app.inject({
        method: 'GET',
        url: `/api/devices/${device2.id}/health?fresh=1`,
        headers: { cookie: alice.cookie },
      })
      expect(otherDevice.statusCode).toBe(200)
      expect(upstream2.getAttempts()).toBe(1)
    } finally {
      await app.close()
      await db.close()
      await upstream1.close()
      await upstream2.close()
    }
  })
})
