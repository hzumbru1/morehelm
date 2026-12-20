/**
 * Built-in configurable web search tests (SearXNG / Brave Search / Tavily).
 */
import { describe, expect, it } from 'vitest'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import { registerWebSearchRoutes } from '../src/routes/web-search.js'
import { executeWebSearch } from '../src/web-search.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { createTestDb } from './helpers/db.js'

const TEST_SECRET_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

describe('built-in configurable web search', () => {
  it('enforces auth/RBAC, returns 503 when disabled, supports SearXNG/Brave/Tavily, and never leaks keys or raw queries to audit', async () => {
    const prevReg = process.env[ALLOW_REGISTRATION_ENV]
    const prevKey = process.env[INSTANCE_SECRET_KEY_ENV]
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_SECRET_KEY
    resetRateLimits()
    const db = await createTestDb()

    const fakeFetch: typeof fetch = async (url, init) => {
      expect(init?.redirect).toBe('manual')
      const urlStr = String(url)
      if (urlStr.includes('127.0.0.1:8899')) {
        return new Response(
          JSON.stringify({
            results: [
              { title: 'SearX Hit', url: 'https://example.com/searx', content: 'Snippet from SearXNG' },
              { title: 'Bad Scheme', url: 'javascript:alert(1)', content: 'Should be dropped' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (urlStr.includes('api.search.brave.com')) {
        const headers = init?.headers as Record<string, string>
        expect(headers['x-subscription-token']).toBe('brave-secret-key')
        return new Response(
          JSON.stringify({
            web: {
              results: [{ title: 'Brave Hit', url: 'https://example.com/brave', description: 'Brave snippet' }],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (urlStr.includes('api.tavily.com')) {
        const parsed = JSON.parse(String(init?.body)) as { api_key: string }
        expect(parsed.api_key).toBe('tavily-secret-key')
        return new Response(
          JSON.stringify({
            results: [{ title: 'Tavily Hit', url: 'https://example.com/tavily', content: 'Tavily snippet' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('', { status: 404 })
    }

    const app = Fastify()
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerWebSearchRoutes(app, db, { fetchFn: fakeFetch })
    await app.ready()

    try {
      // Anonymous -> 401
      expect((await app.inject({ method: 'GET', url: '/api/web-search/settings' })).statusCode).toBe(401)
      expect((await app.inject({ method: 'POST', url: '/api/web-search', payload: { query: 'hi' } })).statusCode).toBe(401)

      const adminReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'ws-admin@example.com', password: 'password123456', name: 'Admin' },
      })
      const adminCookie = cookieOf(adminReg)
      const adminBody = adminReg.json() as { org: { id: string } }

      // Disabled by default -> 503
      const disabled = await app.inject({
        method: 'POST',
        url: '/api/web-search',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: { query: 'overseeker' },
      })
      expect(disabled.statusCode).toBe(503)

      // 1) SearXNG (no key needed)
      const sxCfg = await app.inject({
        method: 'PUT',
        url: '/api/web-search/settings',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: { provider: 'searxng', baseUrl: 'http://127.0.0.1:8899' },
      })
      expect(sxCfg.statusCode).toBe(200)
      const sxRes = await app.inject({
        method: 'POST',
        url: '/api/web-search',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: { query: 'private-query-should-not-audit' },
      })
      expect(sxRes.statusCode).toBe(200)
      expect((sxRes.json() as { results: { title: string }[] }).results.map((r) => r.title)).toEqual([
        'SearX Hit',
      ])

      // 2) Brave Search (sealed key never returned)
      const brCfg = await app.inject({
        method: 'PUT',
        url: '/api/web-search/settings',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: { provider: 'brave', apiKey: 'brave-secret-key' },
      })
      expect(brCfg.statusCode).toBe(200)
      expect(brCfg.body).not.toContain('brave-secret-key')
      expect(brCfg.json()).toMatchObject({ provider: 'brave', enabled: true, hasApiKey: true })
      const brRes = await app.inject({
        method: 'POST',
        url: '/api/web-search',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: { query: 'brave test' },
      })
      expect(brRes.statusCode).toBe(200)
      expect((brRes.json() as { results: { title: string }[] }).results[0]?.title).toBe('Brave Hit')

      // 3) Tavily (sealed key never returned)
      const tvCfg = await app.inject({
        method: 'PUT',
        url: '/api/web-search/settings',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: { provider: 'tavily', apiKey: 'tavily-secret-key' },
      })
      expect(tvCfg.statusCode).toBe(200)
      expect(tvCfg.body).not.toContain('tavily-secret-key')
      const tvRes = await app.inject({
        method: 'POST',
        url: '/api/web-search',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: { query: 'tavily test' },
      })
      expect(tvRes.statusCode).toBe(200)
      expect((tvRes.json() as { results: { title: string }[] }).results[0]?.title).toBe('Tavily Hit')

      // Switching provider without supplying a new apiKey clears the old key
      const switchProvider = await app.inject({
        method: 'PUT',
        url: '/api/web-search/settings',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: { provider: 'brave' },
      })
      expect(switchProvider.statusCode).toBe(200)
      expect(switchProvider.json()).toMatchObject({ provider: 'brave', hasApiKey: false })

      // Changing baseUrl without supplying a new apiKey clears the old key
      const sxWithKey = await app.inject({
        method: 'PUT',
        url: '/api/web-search/settings',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: { provider: 'searxng', baseUrl: 'http://127.0.0.1:8899', apiKey: 'sx-secret' },
      })
      expect(sxWithKey.statusCode).toBe(200)
      expect(sxWithKey.json()).toMatchObject({ provider: 'searxng', hasApiKey: true })
      const sxChangedUrl = await app.inject({
        method: 'PUT',
        url: '/api/web-search/settings',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: { provider: 'searxng', baseUrl: 'http://127.0.0.1:8900' },
      })
      expect(sxChangedUrl.statusCode).toBe(200)
      expect(sxChangedUrl.json()).toMatchObject({
        provider: 'searxng',
        baseUrl: 'http://127.0.0.1:8900',
        hasApiKey: false,
      })

      // Cloud metadata IMDS endpoint rejected by save route and executeWebSearch
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: '/api/web-search/settings',
            headers: { cookie: adminCookie, 'content-type': 'application/json' },
            payload: { provider: 'searxng', baseUrl: 'http://169.254.169.254/latest/meta-data/' },
          })
        ).statusCode,
      ).toBe(400)

      let imdsFetchCalled = false
      await expect(
        executeWebSearch(
          {
            org_id: adminBody.org.id,
            provider: 'searxng',
            base_url: 'http://169.254.169.254/latest/meta-data',
            api_key_ciphertext: null,
            updated_at: new Date().toISOString(),
          },
          'test',
          5,
          async () => {
            imdsFetchCalled = true
            return new Response('{}', { status: 200 })
          },
        ),
      ).rejects.toThrow(/metadata|link-local/i)
      expect(imdsFetchCalled).toBe(false)

      // Audit events contain neither API keys nor raw search queries.
      const audits = await db.all<{ metadata_json: string }>(
        `SELECT metadata_json FROM audit_events WHERE org_id = $1 AND action LIKE 'web_search.%'`,
        [adminBody.org.id],
      )
      expect(audits.length).toBeGreaterThanOrEqual(4)
      for (const row of audits) {
        expect(row.metadata_json).not.toContain('brave-secret-key')
        expect(row.metadata_json).not.toContain('tavily-secret-key')
        expect(row.metadata_json).not.toContain('private-query-should-not-audit')
      }
    } finally {
      await app.close()
      await db.close()
      if (prevReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
      else process.env[ALLOW_REGISTRATION_ENV] = prevReg
      if (prevKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
      else process.env[INSTANCE_SECRET_KEY_ENV] = prevKey
    }
  })
})
