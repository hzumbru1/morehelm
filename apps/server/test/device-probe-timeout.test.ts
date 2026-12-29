/**
 * Fail-fast device probe timeouts & short unreachable-device negative cache tests.
 *
 * Ensures that an offline / TCP-blackholed / stalled Open Terminal device:
 *   1. Fails fast (~4.5s, strictly <5s) on discovery, agent, and health probes
 *      without weakening long streaming/exec/desktop timeouts.
 *   2. Checks reachability ONCE before probing Claude/Codex/Gemini on
 *      `GET /api/devices/:id/agents` (default & `?includeAll=1`).
 *   3. Deduplicates concurrent probe bursts (`/health`, `/providers`, `/agents`)
 *      and caches unreachability briefly (~20s) per `(orgId, deviceId, baseUrl, token)`
 *      so subsequent Settings tab navigation returns immediately without
 *      exhausting the browser connection pool.
 *   4. Bypasses the negative cache on `?refresh=1` / `?force=1` and clears it
 *      immediately once the device answers again.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Socket } from 'node:net'
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Device, DeviceAgentHealth, DeviceAgentStatus, DeviceProviders, SessionUser } from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerOrgOidcRoutes } from '../src/routes/org-oidc.js'
import { registerProviderRoutes } from '../src/routes/providers.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import {
  AGENT_DISCOVERY_TIMEOUT_MS,
  AGENT_SESSION_OPEN_TIMEOUT_MS,
  DESKTOP_TIMEOUT_MS,
  DEVICE_PROBE_TIMEOUT_MS,
  OPEN_TERMINAL_TIMEOUT_MS,
  TERMINAL_OPEN_TIMEOUT_MS,
  isOpenTerminalUnreachableError,
  listOpenTerminalAgents,
} from '../src/device/open-terminal.js'
import {
  AGENT_HEALTH_PROBE_TIMEOUT_MS,
  DEVICE_UNREACHABLE_CACHE_TTL_MS,
  checkOpenTerminalAgentHealth,
  clearAgentHealthCache,
  clearDeviceUnreachableCache,
  getCachedDeviceUnreachable,
  markDeviceUnreachable,
} from '../src/device/agent-health.js'
import { createTestDb } from './helpers/db.js'

const TEST_SECRET = '71'.repeat(32)
const FAKE_TOKEN = 'probe-timeout-test-token'

interface ControlledStubServer {
  baseUrl: string
  mode: 'hang' | 'online' | 'opencode-400'
  hits: Array<{ path: string; provider: string | null }>
  close(): Promise<void>
}

async function startControlledStubServer(initialMode: ControlledStubServer['mode'] = 'hang'): Promise<ControlledStubServer> {
  const sockets = new Set<Socket>()
  const state: ControlledStubServer = {
    baseUrl: '',
    mode: initialMode,
    hits: [],
    close: async () => {
      for (const sock of sockets) sock.destroy()
      sockets.clear()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    state.hits.push({ path: url.pathname, provider: url.searchParams.get('provider') })

    if (state.mode === 'hang') {
      // Simulate a blackholed/stalled device: never send headers or end response.
      return
    }

    if (req.headers.authorization !== `Bearer ${FAKE_TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ detail: 'Invalid API key' }))
      return
    }

    if (req.method === 'GET' && url.pathname === '/agents') {
      const provider = url.searchParams.get('provider') ?? 'opencode'
      if (state.mode === 'opencode-400' && provider === 'opencode') {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ detail: 'Unknown agent provider' }))
        return
      }
      if (provider === 'acp-claude') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            agents: [
              {
                id: 'acp-claude',
                name: 'Claude',
                available: true,
                models: [{ id: 'sonnet', name: 'Sonnet' }],
              },
            ],
          }),
        )
        return
      }
      if (provider === 'opencode') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            agents: [
              {
                id: 'opencode',
                name: 'OpenCode',
                available: true,
                models: [{ id: 'anthropic/claude-test', name: 'Claude Test' }],
              },
            ],
          }),
        )
        return
      }
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ detail: 'Unknown agent provider' }))
      return
    }

    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ detail: 'Not Found' }))
  })

  server.on('connection', (sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  state.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return state
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

describe('device probe fail-fast timeouts and unreachable negative cache', () => {
  let savedKey: string | undefined
  let savedReg: string | undefined
  const servers: ControlledStubServer[] = []

  beforeEach(() => {
    savedKey = process.env[INSTANCE_SECRET_KEY_ENV]
    savedReg = process.env[ALLOW_REGISTRATION_ENV]
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_SECRET
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    resetRateLimits()
    clearAgentHealthCache()
    clearDeviceUnreachableCache()
  })

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close()
    }
    if (savedKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = savedKey
    if (savedReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = savedReg
  })

  it('caps discovery/health probe timeouts to <= 5s without reducing streaming/exec/desktop timeouts', () => {
    expect(DEVICE_PROBE_TIMEOUT_MS).toBeGreaterThanOrEqual(3_000)
    expect(DEVICE_PROBE_TIMEOUT_MS).toBeLessThanOrEqual(5_000)
    expect(AGENT_DISCOVERY_TIMEOUT_MS).toBeLessThanOrEqual(5_000)
    expect(AGENT_HEALTH_PROBE_TIMEOUT_MS).toBeLessThanOrEqual(5_000)
    expect(DEVICE_UNREACHABLE_CACHE_TTL_MS).toBeGreaterThanOrEqual(15_000)
    expect(DEVICE_UNREACHABLE_CACHE_TTL_MS).toBeLessThanOrEqual(25_000)

    // Streaming/exec/desktop timeouts remain generous for real runs.
    expect(OPEN_TERMINAL_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000)
    expect(AGENT_SESSION_OPEN_TIMEOUT_MS).toBeGreaterThanOrEqual(15_000)
    expect(TERMINAL_OPEN_TIMEOUT_MS).toBeGreaterThanOrEqual(15_000)
    expect(DESKTOP_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000)
  })

  it('aborts hanging listOpenTerminalAgents immediately on AbortSignal and classifies transport failures as unreachable', async () => {
    const stub = await startControlledStubServer('hang')
    servers.push(stub)

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 80)
    const startedAt = Date.now()
    let caught: unknown
    try {
      await listOpenTerminalAgents(
        { baseUrl: stub.baseUrl, token: FAKE_TOKEN },
        { provider: 'opencode', signal: controller.signal },
      )
    } catch (err) {
      caught = err
    } finally {
      clearTimeout(timer)
    }

    expect(Date.now() - startedAt).toBeLessThan(1_000)
    expect(isOpenTerminalUnreachableError(caught)).toBe(true)
  })

  it('scopes the unreachable negative cache by orgId, deviceId, baseUrl, and token fingerprint with TTL expiry', () => {
    const t0 = 1_000_000
    const keyA = { orgId: 'org-1', deviceId: 'dev-1', baseUrl: 'http://100.64.0.1:18080', token: 'tok-1' }
    const keyOtherOrg = { ...keyA, orgId: 'org-2' }
    const keyOtherToken = { ...keyA, token: 'tok-2' }
    const keyOtherUrl = { ...keyA, baseUrl: 'http://100.64.0.2:18080' }

    markDeviceUnreachable(keyA, 'open-terminal is unreachable: timed out', t0)
    expect(getCachedDeviceUnreachable(keyA, t0 + 5_000)?.error).toContain('timed out')
    expect(getCachedDeviceUnreachable(keyOtherOrg, t0 + 5_000)).toBeNull()
    expect(getCachedDeviceUnreachable(keyOtherToken, t0 + 5_000)).toBeNull()
    expect(getCachedDeviceUnreachable(keyOtherUrl, t0 + 5_000)).toBeNull()

    // Expires after TTL window.
    expect(getCachedDeviceUnreachable(keyA, t0 + DEVICE_UNREACHABLE_CACHE_TTL_MS + 1)).toBeNull()
  })

  it('deduplicates concurrent probe bursts against a blackholed host, fails fast with 1 socket, caches unreachability across routes, and recovers on ?refresh=1', async () => {
    const stub = await startControlledStubServer('hang')
    servers.push(stub)

    const db: Db = await createTestDb()
    const app: FastifyInstance = Fastify({ forceCloseConnections: true })
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerDeviceRoutes(app, db)
    registerOrgOidcRoutes(app, db)
    registerProviderRoutes(app, db, { probeTimeoutMs: 250 })

    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'alice-probe@example.com', name: 'Alice', password: 'Password123!' },
      })
      expect(reg.statusCode).toBe(200)
      const user = reg.json() as SessionUser
      const cookieHeader = sessionCookie(reg)

      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: cookieHeader },
        payload: {
          name: 'Sleeping Windows PC',
          kind: 'open-terminal',
          baseUrl: stub.baseUrl,
          token: FAKE_TOKEN,
        },
      })
      expect(devRes.statusCode).toBe(200)
      const device = devRes.json() as Device

      // Fire simultaneous Settings/Sidebar probe burst against the blackholed host.
      const burstStart = Date.now()
      const [healthRes, providersRes, agentsAllRes, agentsDefaultRes] = await Promise.all([
        app.inject({ method: 'GET', url: `/api/devices/${device.id}/health`, headers: { cookie: cookieHeader } }),
        app.inject({ method: 'GET', url: `/api/devices/${device.id}/providers`, headers: { cookie: cookieHeader } }),
        app.inject({ method: 'GET', url: `/api/devices/${device.id}/agents?includeAll=1`, headers: { cookie: cookieHeader } }),
        app.inject({ method: 'GET', url: `/api/devices/${device.id}/agents`, headers: { cookie: cookieHeader } }),
      ])
      const burstMs = Date.now() - burstStart

      // Bounded by probeTimeoutMs (250ms) and shares ONE single upstream probe (never 3x owner-agent probes!).
      expect(burstMs).toBeLessThan(3_000)
      expect(stub.hits.length).toBe(1)

      expect(healthRes.statusCode).toBe(200)
      expect(healthRes.json() as DeviceAgentHealth).toMatchObject({
        deviceId: device.id,
        agentAvailable: false,
        reachable: false,
      })

      expect(providersRes.statusCode).toBe(200)
      expect((providersRes.json() as DeviceProviders).error).toMatch(/unreachable|timed out/i)

      expect(agentsDefaultRes.statusCode).toBe(200)
      expect(agentsDefaultRes.json()).toEqual({ agents: [] })

      expect(agentsAllRes.statusCode).toBe(200)
      const allAgents = (agentsAllRes.json() as { agents: DeviceAgentStatus[] }).agents
      expect(allAgents.map((a) => a.id)).toEqual(['claude', 'codex', 'gemini'])
      for (const a of allAgents) {
        expect(a.configured).toBe(false)
        expect(a.available).toBe(false)
        expect(a.error).toMatch(/unreachable|timed out/i)
      }

      // Subsequent probes across ALL probe endpoints within the negative-cache window MUST return immediately with ZERO new upstream hits!
      const cachedStart = Date.now()
      const [cHealth, cProviders, cClaude, cAgentsAll, cOidc] = await Promise.all([
        app.inject({ method: 'GET', url: `/api/devices/${device.id}/health`, headers: { cookie: cookieHeader } }),
        app.inject({ method: 'GET', url: `/api/devices/${device.id}/providers`, headers: { cookie: cookieHeader } }),
        app.inject({ method: 'GET', url: `/api/devices/${device.id}/providers?harness=claude`, headers: { cookie: cookieHeader } }),
        app.inject({ method: 'GET', url: `/api/devices/${device.id}/agents?includeAll=1`, headers: { cookie: cookieHeader } }),
        app.inject({ method: 'GET', url: '/api/org/oidc', headers: { cookie: cookieHeader } }),
      ])
      expect(Date.now() - cachedStart).toBeLessThan(1_000)
      expect(stub.hits.length).toBe(1)
      expect(cHealth.statusCode).toBe(200)
      expect(cProviders.statusCode).toBe(200)
      expect(cClaude.statusCode).toBe(200)
      expect((cClaude.json() as DeviceProviders).error).toMatch(/unreachable|timed out/i)
      expect(cAgentsAll.statusCode).toBe(200)
      expect(cOidc.statusCode).toBe(200)

      // Now the computer wakes up! ?refresh=1 MUST bypass the negative cache, succeed, and clear it!
      stub.mode = 'online'
      const refreshedHealth = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/health?refresh=1`,
        headers: { cookie: cookieHeader },
      })
      expect(refreshedHealth.statusCode).toBe(200)
      expect(refreshedHealth.json() as DeviceAgentHealth).toMatchObject({
        deviceId: device.id,
        agentAvailable: true,
        reachable: true,
      })
      expect(
        getCachedDeviceUnreachable({
          orgId: user.org.id,
          deviceId: device.id,
          baseUrl: stub.baseUrl,
          token: FAKE_TOKEN,
        }),
      ).toBeNull()

      // Immediately after recovery, /providers and /agents?includeAll=1 work live without waiting for TTL!
      const recoveredProviders = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/providers`,
        headers: { cookie: cookieHeader },
      })
      expect(recoveredProviders.statusCode).toBe(200)
      expect((recoveredProviders.json() as DeviceProviders).providers.some((p) => p.id === 'opencode')).toBe(true)

      const recoveredAgents = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/agents?includeAll=1`,
        headers: { cookie: cookieHeader },
      })
      expect(recoveredAgents.statusCode).toBe(200)
      const recoveredList = (recoveredAgents.json() as { agents: DeviceAgentStatus[] }).agents
      expect(recoveredList.find((a) => a.id === 'claude')).toMatchObject({
        configured: true,
        available: true,
        signedIn: true,
      })
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('bounds the real production default buildApp() probe timeout well below the old 30s hang', async () => {
    const stub = await startControlledStubServer('hang')
    servers.push(stub)

    const db: Db = await createTestDb()
    const app: FastifyInstance = await buildApp(db, {
      scheduledTasksScheduler: false,
      offlineQueueScheduler: false,
    })

    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'alice-real-default@example.com', name: 'Alice', password: 'Password123!' },
      })
      const cookieHeader = sessionCookie(reg)
      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie: cookieHeader },
        payload: {
          name: 'Blackholed Laptop',
          kind: 'open-terminal',
          baseUrl: stub.baseUrl,
          token: FAKE_TOKEN,
        },
      })
      const device = devRes.json() as Device

      const started = Date.now()
      const res = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/agents?includeAll=1`,
        headers: { cookie: cookieHeader },
      })
      const elapsed = Date.now() - started

      expect(res.statusCode).toBe(200)
      // Real production default (4.5s) finishes well under 15s even on busy CI runners (never 30s), with 1 probe hit!
      expect(elapsed).toBeLessThan(15_000)
      expect(stub.hits.length).toBe(1)
    } finally {
      await app.close()
      await db.close()
    }
  }, 25_000)

  it('does not treat a reachable host without opencode (HTTP 400) as unreachable when listing owner agents', async () => {
    const stub = await startControlledStubServer('opencode-400')
    servers.push(stub)

    const db: Db = await createTestDb()
    const app: FastifyInstance = await buildApp(db, {
      scheduledTasksScheduler: false,
      offlineQueueScheduler: false,
    })

    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'alice-claude-only@example.com', name: 'Alice', password: 'Password123!' },
      })
      const cookie = sessionCookie(reg)
      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie },
        payload: {
          name: 'Claude-Only Machine',
          kind: 'open-terminal',
          baseUrl: stub.baseUrl,
          token: FAKE_TOKEN,
        },
      })
      const device = devRes.json() as Device

      const res = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/agents?includeAll=1`,
        headers: { cookie },
      })
      expect(res.statusCode).toBe(200)
      const agents = (res.json() as { agents: DeviceAgentStatus[] }).agents
      expect(agents.find((a) => a.id === 'claude')).toMatchObject({
        configured: true,
        available: true,
        signedIn: true,
      })
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('honors checkOpenTerminalAgentHealth timeoutMs override for fast deterministic unit timing', async () => {
    const stub = await startControlledStubServer('hang')
    servers.push(stub)

    const started = Date.now()
    const result = await checkOpenTerminalAgentHealth(
      { baseUrl: stub.baseUrl, token: FAKE_TOKEN },
      { owner: 'org-fast', deviceId: 'dev-fast', timeoutMs: 120 },
    )
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(result).toMatchObject({ available: false, reachable: false })
    expect(stub.hits.length).toBe(1)

    // Negative cache populated immediately for that device.
    expect(
      getCachedDeviceUnreachable({
        orgId: 'org-fast',
        deviceId: 'dev-fast',
        baseUrl: stub.baseUrl,
        token: FAKE_TOKEN,
      }),
    ).not.toBeNull()
  })
})
