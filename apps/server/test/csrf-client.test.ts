/**
 * CSRF at the client level (see docs/tls-and-csrf.md): the REAL web client
 * (`apps/web/src/api.ts`) talking to the REAL production app
 * (`buildApp` from src/app.ts, security hooks included) over a real HTTP
 * socket.
 *
 * csrf.test.ts proves the server contract with a minimal app; this suite
 * proves the other half — that the SPA's own fetch path actually sends
 * the token:
 *
 *   1. A browser-provenance unsafe request WITHOUT the token is rejected
 *      403 (raw request, same cookies the client holds).
 *   2. The same request WITH the double-submit header succeeds (raw).
 *   3. The web client's own calls succeed with no manual token handling:
 *      `api.ts` lazily fetches `GET /api/auth/csrf`, caches the token and
 *      attaches `x-csrf-token` to unsafe requests (register + createDevice
 *      through the exported client functions).
 *   4. When the cookie is rotated under the client (its cached token no
 *      longer matches the cookie), the client's first attempt is rejected
 *      and its retry-once-with-a-fresh-token path recovers transparently.
 *
 * The only stub is the transport: Node's fetch cannot set the browser
 * provenance headers (`Origin` is a forbidden header name outside a
 * browser) and has no cookie jar, so the stub performs each request with
 * node:http, adding exactly what a browser adds — the `Origin` header and
 * the cookie jar (including the readable `overseeker_csrf` cookie the hub
 * sets) — and hands `api.ts` a standard `Response`. Everything above the
 * transport (token fetch/cache/attach/retry in api.ts, the security hooks
 * and routes in the hub) is the production code. The browser-driven proof
 * in a real Chrome is in tests/ui-smoke.mjs (CSRF section).
 */
import { request as httpRequest } from 'node:http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { buildApp } from '../src/app.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { CSRF_COOKIE, CSRF_ERROR, CSRF_HEADER } from '../src/security.js'
import {
  createDevice,
  getCachedCsrfToken,
  getSession,
  register as apiRegister,
} from '../../web/src/api.js'

/* ------------------------------------------------------------------ */
/* Browser-ish transport                                               */
/* ------------------------------------------------------------------ */

const jar = new Map<string, string>()

function jarHeader(): string {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
}

function absorbSetCookies(setCookie: string[] | undefined): void {
  for (const header of setCookie ?? []) {
    const pair = header.split(';')[0] ?? ''
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    if (value === '') jar.delete(name)
    else jar.set(name, value)
  }
}

interface RawResponse {
  status: number
  headers: Record<string, string | string[] | undefined>
  text: string
}

/** One real HTTP request with explicit headers (no fetch header guard). */
function rawRequest(
  baseUrl: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<RawResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    const url = new URL(path, baseUrl)
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString('utf8'),
          }),
        )
      },
    )
    req.on('error', rejectPromise)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

let baseUrl = ''

/**
 * `fetch` replacement with a browser's cookie jar + Origin. Installed only
 * around the web-client calls; the client code itself is untouched.
 */
async function browserFetch(input: unknown, init: Record<string, unknown> = {}): Promise<Response> {
  const path = typeof input === 'string' ? input : ((input as { url?: string })?.url ?? '')
  const headers: Record<string, string> = {}
  const rawHeaders = init.headers
  if (rawHeaders instanceof Headers) {
    rawHeaders.forEach((value, name) => {
      headers[name] = value
    })
  } else if (rawHeaders && typeof rawHeaders === 'object') {
    for (const [name, value] of Object.entries(rawHeaders as Record<string, string>)) {
      headers[name] = value
    }
  }
  // What the browser adds and Node's fetch will not: provenance + cookies.
  headers['origin'] = baseUrl
  const cookies = jarHeader()
  if (cookies) headers['cookie'] = cookies
  const body = typeof init.body === 'string' ? init.body : undefined
  const res = await rawRequest(baseUrl, String(init.method ?? 'GET'), path, headers, body)
  absorbSetCookies(
    Array.isArray(res.headers['set-cookie'])
      ? (res.headers['set-cookie'] as string[])
      : undefined,
  )
  const responseHeaders = new Headers()
  const contentType = res.headers['content-type']
  if (typeof contentType === 'string') responseHeaders.set('content-type', contentType)
  return new Response(res.text.length > 0 ? res.text : null, {
    status: res.status,
    headers: responseHeaders,
  })
}

/* ------------------------------------------------------------------ */
/* Suite                                                               */
/* ------------------------------------------------------------------ */

describe('web client CSRF behaviour against the production app', () => {
  let db: Db
  let app: FastifyInstance

  beforeEach(async () => {
    jar.clear()
    resetRateLimits()
    db = await createTestDb()
    app = buildApp(db)
    baseUrl = await app.listen({ port: 0, host: '127.0.0.1' })
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await app.close()
    await db.close()
  })

  it('rejects browser unsafe requests without the token, accepts them with it, and the client handles it all itself', async () => {
    // 1. Raw browser-provenance register attempt with NO token at all:
    //    the security hook rejects it before the handler runs.
    const noToken = await rawRequest(
      baseUrl,
      'POST',
      '/api/auth/register',
      { origin: baseUrl, 'content-type': 'application/json' },
      JSON.stringify({ email: 'raw@example.com', password: 'password12345', name: 'Raw' }),
    )
    expect(noToken.status).toBe(403)
    expect(JSON.parse(noToken.text)).toEqual({ error: CSRF_ERROR })

    // 2. The real web client registers with no manual token handling:
    //    api.ts fetched the token, sent it, and the session cookie landed
    //    in the jar alongside the CSRF cookie.
    vi.stubGlobal('fetch', browserFetch)
    const session = await apiRegister('client@example.com', 'password12345', 'Client')
    expect(session.user.email).toBe('client@example.com')
    expect(jar.has('wb_session')).toBe(true)
    const csrfCookie = jar.get(CSRF_COOKIE)
    expect(csrfCookie).toMatch(/^[A-Za-z0-9_-]{43}$/)
    // The client's in-memory cache is the same token the cookie carries
    // (double-submit: header value === cookie value).
    expect(getCachedCsrfToken()).toBe(csrfCookie)

    const me = await getSession()
    expect(me.user.email).toBe('client@example.com')

    // 3. Raw replay of an unsafe call with the session + CSRF cookies but
    //    NO header: still 403 — the cookie alone is not enough.
    const cookieOnly = await rawRequest(
      baseUrl,
      'POST',
      '/api/devices',
      { origin: baseUrl, 'content-type': 'application/json', cookie: jarHeader() },
      JSON.stringify({ name: 'raw-device', kind: 'local' }),
    )
    expect(cookieOnly.status).toBe(403)
    expect(JSON.parse(cookieOnly.text)).toEqual({ error: CSRF_ERROR })

    // 4. Raw replay WITH the header matching the cookie: succeeds.
    const withHeader = await rawRequest(
      baseUrl,
      'POST',
      '/api/devices',
      {
        origin: baseUrl,
        'content-type': 'application/json',
        cookie: jarHeader(),
        [CSRF_HEADER]: csrfCookie as string,
      },
      JSON.stringify({ name: 'raw-device', kind: 'local' }),
    )
    expect(withHeader.status).toBe(200)

    // 5. A mismatched header (a token from a different cookie) is rejected.
    const mismatched = await rawRequest(
      baseUrl,
      'POST',
      '/api/devices',
      {
        origin: baseUrl,
        'content-type': 'application/json',
        cookie: jarHeader(),
        [CSRF_HEADER]: 'B'.repeat(43),
      },
      JSON.stringify({ name: 'raw-device-2', kind: 'local' }),
    )
    expect(mismatched.status).toBe(403)

    // 6. The client itself creates a device — proof its unsafe calls carry
    //    the token without any of the raw plumbing above.
    const device = await createDevice({ name: 'client-device', kind: 'local' })
    expect(device.name).toBe('client-device')

    // 7. Rotate the CSRF cookie under the client (another tab refreshed
    //    it): the client's cached token no longer matches the cookie, its
    //    first attempt is rejected, and api.ts transparently refetches and
    //    retries once — the call still succeeds and the jar now holds the
    //    fresh cookie the retry used.
    const fresh = await rawRequest(baseUrl, 'GET', '/api/auth/csrf', { origin: baseUrl })
    expect(fresh.status).toBe(200)
    const freshCookies = fresh.headers['set-cookie']
    absorbSetCookies(Array.isArray(freshCookies) ? freshCookies : undefined)
    // NOTE: the GET above reuses the existing cookie, so to force a real
    // rotation, drop the cookie and fetch again — the hub issues a new one.
    jar.delete(CSRF_COOKIE)
    const rotated = await rawRequest(baseUrl, 'GET', '/api/auth/csrf', { origin: baseUrl })
    expect(rotated.status).toBe(200)
    absorbSetCookies(
      Array.isArray(rotated.headers['set-cookie']) ? rotated.headers['set-cookie'] : undefined,
    )
    const rotatedCookie = jar.get(CSRF_COOKIE)
    expect(rotatedCookie).toBeDefined()
    expect(rotatedCookie).not.toBe(csrfCookie)
    // The client still caches the OLD token at this point.
    expect(getCachedCsrfToken()).toBe(csrfCookie)

    const recovered = await createDevice({ name: 'after-rotation', kind: 'local' })
    expect(recovered.name).toBe('after-rotation')
    // After the retry the client's cache matches the rotated cookie.
    expect(getCachedCsrfToken()).toBe(rotatedCookie)
  })

  it('does not require a token from non-browser clients (no provenance headers)', async () => {
    const res = await rawRequest(
      baseUrl,
      'POST',
      '/api/auth/register',
      { 'content-type': 'application/json' },
      JSON.stringify({ email: 'script@example.com', password: 'password12345', name: 'Script' }),
    )
    expect(res.status).toBe(200)
  })
})
