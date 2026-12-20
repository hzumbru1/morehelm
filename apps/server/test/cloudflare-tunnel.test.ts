/**
 * Cloudflare Tunnel (cloudflared) deployment-shape tests.
 *
 * cloudflared is a user-managed tunnel: Cloudflare terminates the public
 * HTTPS connection and cloudflared re-issues the request to the hub over
 * loopback, preserving the public `Host` header and adding
 * `X-Forwarded-Host` / `X-Forwarded-Proto: https` (plus `X-Forwarded-For`
 * with the visitor's address). The recommended hub configuration for that
 * shape is the same one `tailscale serve` uses: bind loopback,
 * `PUBLIC_URL=https://<tunnel hostname>`, `TRUST_PROXY=loopback`.
 *
 * These tests build the real app factory with `trustProxy` on and drive it
 * over real HTTP with exactly the header shape cloudflared produces — once
 * for a named tunnel (the operator's own domain) and once for a quick
 * tunnel (`*.trycloudflare.com`) — proving the browser flow (CSRF token →
 * register → `Secure` session cookie), device pairing (mint in the
 * browser, claim by the node installer) and a full mock-harness chat turn
 * all work over a tunnel hostname. A third case drops `trustProxy` and
 * shows the sign-in leg still works because `PUBLIC_URL` is an allowed
 * origin in its own right: forwarded headers are then ignored, so the
 * operator loses real client IPs for rate limits/audit, not access.
 */
import { request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Conversation, Device, SessionUser, StreamEvent } from '@overseeker/shared'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { CSRF_HEADER } from '../src/security.js'
import { INSTANCE_SECRET_KEY_ENV, PUBLIC_URL_ENV } from '../src/settings.js'
import { createTestDb } from './helpers/db.js'

const TEST_INSTANCE_SECRET_KEY = '42'.repeat(32)

interface TunnelResponse {
  status: number
  setCookies: string[]
  text: string
  json<T>(): T
}

interface SseStream {
  events: StreamEvent[]
  close(): void
}

/**
 * An HTTP client that delivers every request the way cloudflared would:
 * the socket goes to the hub's loopback listener, but the request carries
 * the tunnel's public hostname and its forwarded headers.
 */
class TunnelClient {
  private readonly cookies = new Map<string, string>()

  constructor(
    private readonly port: number,
    private readonly hostname: string,
  ) {}

  private baseHeaders(browser: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      host: this.hostname,
      'x-forwarded-host': this.hostname,
      'x-forwarded-proto': 'https',
      'x-forwarded-for': '203.0.113.7',
    }
    if (browser) headers.origin = `https://${this.hostname}`
    const cookie = [...this.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
    if (cookie) headers.cookie = cookie
    return headers
  }

  private storeCookies(setCookies: string[]): void {
    for (const entry of setCookies) {
      const pair = entry.split(';')[0] ?? ''
      const eq = pair.indexOf('=')
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
    }
  }

  async request(options: {
    method: string
    path: string
    browser?: boolean
    csrfToken?: string
    payload?: unknown
  }): Promise<TunnelResponse> {
    const headers = this.baseHeaders(options.browser ?? false)
    let body: string | undefined
    if (options.payload !== undefined) {
      headers['content-type'] = 'application/json'
      body = JSON.stringify(options.payload)
    }
    if (options.csrfToken) headers[CSRF_HEADER] = options.csrfToken
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port: this.port, path: options.path, method: options.method, headers },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => {
            const raw = res.headers['set-cookie']
            const setCookies = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw]
            this.storeCookies(setCookies)
            const text = Buffer.concat(chunks).toString('utf8')
            resolve({
              status: res.statusCode ?? 0,
              setCookies,
              text,
              json<T>() {
                return JSON.parse(text) as T
              },
            })
          })
        },
      )
      req.on('error', reject)
      if (body !== undefined) req.write(body)
      req.end()
    })
  }

  /** Open the conversation event stream with the tunnel header shape. */
  async openEvents(path: string): Promise<SseStream & { status: number }> {
    const headers = this.baseHeaders(true)
    headers.accept = 'text/event-stream'
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        { host: '127.0.0.1', port: this.port, path, method: 'GET', headers },
        (res) => {
          const stream: SseStream & { status: number } = {
            status: res.statusCode ?? 0,
            events: [],
            close: () => req.destroy(),
          }
          let buffer = ''
          res.setEncoding('utf8')
          res.on('data', (chunk: string) => {
            buffer += chunk
            let boundary: number
            while ((boundary = buffer.indexOf('\n\n')) !== -1) {
              const block = buffer.slice(0, boundary)
              buffer = buffer.slice(boundary + 2)
              for (const line of block.split('\n')) {
                if (!line.startsWith('data:')) continue
                stream.events.push(JSON.parse(line.slice('data:'.length).trim()) as StreamEvent)
              }
            }
          })
          resolve(stream)
        },
      )
      req.on('error', reject)
      req.end()
    })
  }
}

/** Poll until `getValue` returns something truthy (SSE delivery is async). */
async function waitFor<T>(getValue: () => T | undefined | null, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = getValue()
    if (value !== undefined && value !== null) return value
    if (Date.now() > deadline) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

interface TunnelRun {
  app: FastifyInstance
  db: Db
  client: TunnelClient
}

let savedPublicUrl: string | undefined
let savedInstanceSecretKey: string | undefined
let savedAllowRegistration: string | undefined
const runs: TunnelRun[] = []

beforeEach(() => {
  savedPublicUrl = process.env[PUBLIC_URL_ENV]
  savedInstanceSecretKey = process.env[INSTANCE_SECRET_KEY_ENV]
  savedAllowRegistration = process.env[ALLOW_REGISTRATION_ENV]
  process.env[INSTANCE_SECRET_KEY_ENV] = TEST_INSTANCE_SECRET_KEY
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  resetRateLimits()
})

afterEach(async () => {
  while (runs.length > 0) {
    const run = runs.pop()!
    await run.app.close()
    await run.db.close()
  }
  restoreEnv(PUBLIC_URL_ENV, savedPublicUrl)
  restoreEnv(INSTANCE_SECRET_KEY_ENV, savedInstanceSecretKey)
  restoreEnv(ALLOW_REGISTRATION_ENV, savedAllowRegistration)
})

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
}

/** Build the real app the way a tunnel-fronted hub runs: PUBLIC_URL is the tunnel origin. */
async function startTunnelApp(hostname: string, trustProxy: boolean): Promise<TunnelRun> {
  process.env[PUBLIC_URL_ENV] = `https://${hostname}`
  const db = await createTestDb()
  const app = buildApp(db, { trustProxy })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const address = app.server.address() as AddressInfo
  const run: TunnelRun = { app, db, client: new TunnelClient(address.port, hostname) }
  runs.push(run)
  return run
}

/** CSRF token + register over the tunnel shape; asserts the Secure session cookie. */
async function registerOverTunnel(run: TunnelRun, email: string): Promise<SessionUser> {
  const csrf = await run.client.request({ method: 'GET', path: '/api/auth/csrf' })
  expect(csrf.status).toBe(200)
  const { csrfToken } = csrf.json<{ csrfToken: string }>()

  const registered = await run.client.request({
    method: 'POST',
    path: '/api/auth/register',
    browser: true,
    csrfToken,
    payload: { email, password: 'password12345', name: 'Tunnel User' },
  })
  expect(registered.status).toBe(200)
  // PUBLIC_URL is the https tunnel origin, so the session cookie is Secure
  // even though the hub itself only ever sees a loopback HTTP socket.
  const sessionCookie = registered.setCookies.find((value) => value.includes('HttpOnly'))
  expect(sessionCookie).toBeDefined()
  expect(sessionCookie).toContain('Secure')
  return registered.json<SessionUser>()
}

/** A fresh CSRF token for an already-registered client (the jar keeps the cookie). */
async function freshCsrfToken(run: TunnelRun): Promise<string> {
  const csrf = await run.client.request({ method: 'GET', path: '/api/auth/csrf' })
  expect(csrf.status).toBe(200)
  return csrf.json<{ csrfToken: string }>().csrfToken
}

async function authedPost<T>(run: TunnelRun, path: string, payload: unknown): Promise<T> {
  const csrfToken = await freshCsrfToken(run)
  const res = await run.client.request({
    method: 'POST',
    path,
    browser: true,
    csrfToken,
    payload,
  })
  expect(res.status).toBe(200)
  return res.json<T>()
}

/** The full tunnel story: sign in, pair a node, and run a mock chat turn. */
async function driveTunnelFlow(hostname: string): Promise<void> {
  const run = await startTunnelApp(hostname, true)
  await registerOverTunnel(run, 'owner@example.com')

  const device = await authedPost<Device>(run, '/api/devices', {
    name: 'Hub machine',
    kind: 'local',
  })
  expect(device.kind).toBe('local')

  // Pairing: the wizard (browser) mints a code; the node installer claims
  // it with a plain non-browser POST through the same tunnel hostname.
  const minted = await authedPost<{ code: string }>(run, '/api/devices/pairing-codes', {})
  const claim = await run.client.request({
    method: 'POST',
    path: '/api/pair/claim',
    payload: {
      code: minted.code,
      name: 'Tunnel node',
      baseUrl: 'http://100.64.0.9:18080',
      token: 'ot-secret-value',
    },
  })
  expect(claim.status).toBe(200)
  expect(claim.json<{ ok: boolean }>().ok).toBe(true)

  // A mock-harness chat turn, streamed over the tunnel hostname.
  const conversation = await authedPost<Conversation>(run, '/api/conversations', {
    deviceId: device.id,
    harness: 'mock',
    title: 'tunnel chat',
  })
  const stream = await run.client.openEvents(`/api/conversations/${conversation.id}/events`)
  expect(stream.status).toBe(200)
  try {
    const prompt = await run.client.request({
      method: 'POST',
      path: `/api/conversations/${conversation.id}/prompt`,
      browser: true,
      csrfToken: await freshCsrfToken(run),
      payload: { text: 'hello over the tunnel' },
    })
    expect(prompt.status).toBe(202)

    const permission = await waitFor(() =>
      stream.events.find(
        (event): event is Extract<StreamEvent, { type: 'permission.request' }> =>
          event.type === 'permission.request',
      ),
    )
    const approval = await run.client.request({
      method: 'POST',
      path: `/api/conversations/${conversation.id}/permissions/${permission.id}`,
      browser: true,
      csrfToken: await freshCsrfToken(run),
      payload: { optionId: 'allow' },
    })
    expect(approval.status).toBe(200)
    await waitFor(() => stream.events.some((event) => event.type === 'done') || undefined)
  } finally {
    stream.close()
  }

  const messages = await run.client.request({
    method: 'GET',
    path: `/api/conversations/${conversation.id}/messages`,
    browser: true,
  })
  expect(messages.status).toBe(200)
  const contents = messages
    .json<Array<{ role: string; content: string }>>()
    .map((message) => message.content)
    .join('\n')
  expect(contents).toContain('mock harness')
}

describe('cloudflare tunnel deployment shape', () => {
  it('named tunnel: sign-in, pairing and a chat turn over the operator domain', async () => {
    await driveTunnelFlow('hub.example.com')
  })

  it('quick tunnel: the same flow over a *.trycloudflare.com hostname', async () => {
    await driveTunnelFlow('brave-otter-1234.trycloudflare.com')
  })

  it('without TRUST_PROXY the sign-in leg still works via PUBLIC_URL', async () => {
    const run = await startTunnelApp('hub.example.com', false)
    const user = await registerOverTunnel(run, 'owner@example.com')
    expect(user.user.email).toBe('owner@example.com')
    const device = await authedPost<Device>(run, '/api/devices', {
      name: 'Hub machine',
      kind: 'local',
    })
    expect(device.kind).toBe('local')
  })
})
