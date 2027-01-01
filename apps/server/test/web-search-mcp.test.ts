/**
 * Hub-hosted web-search MCP endpoint & per-user daily quota tests.
 */
import { describe, expect, it } from 'vitest'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import {
  WEB_SEARCH_MCP_PATH,
  WEB_SEARCH_MCP_SERVER_NAME,
  issueWebSearchGrant,
  registerWebSearchRoutes,
} from '../src/routes/web-search.js'
import {
  WEB_SEARCH_DAILY_QUOTA_ENV,
  executeWebSearch,
  parseWebSearchTimeRange,
  sealWebSearchKey,
} from '../src/web-search.js'
import { parseDuckDuckGoHtmlResults, unwrapDuckDuckGoUrl } from '../src/web-search-ddg.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { createTestDb } from './helpers/db.js'

const TEST_SECRET_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

describe('web-search MCP endpoint and daily quota', () => {
  it('supports initialize, tools/list, tools/call with mocked results, revocation, disabled settings, and daily quota', async () => {
    const prevReg = process.env[ALLOW_REGISTRATION_ENV]
    const prevKey = process.env[INSTANCE_SECRET_KEY_ENV]
    const prevQuota = process.env[WEB_SEARCH_DAILY_QUOTA_ENV]
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_SECRET_KEY
    process.env[WEB_SEARCH_DAILY_QUOTA_ENV] = '2'
    resetRateLimits()

    const db = await createTestDb()

    const fakeFetch: typeof fetch = async (url, init) => {
      expect(init?.redirect).toBe('manual')
      const urlStr = String(url)
      if (urlStr.includes('127.0.0.1:8899')) {
        return new Response(
          JSON.stringify({
            results: [
              { title: 'MCP Hit', url: 'https://example.com/mcp', content: 'Result snippet' },
            ],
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
      // Missing bearer -> 401
      const noAuth = await app.inject({
        method: 'POST',
        url: WEB_SEARCH_MCP_PATH,
        payload: { jsonrpc: '2.0', id: 1, method: 'initialize' },
      })
      expect(noAuth.statusCode).toBe(401)

      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'mcp-ws@example.com', password: 'password123456', name: 'Owner' },
      })
      const adminCookie = cookieOf(reg)
      const { org, user } = reg.json() as { org: { id: string }; user: { id: string } }

      const grant = issueWebSearchGrant({
        orgId: org.id,
        userId: user.id,
        conversationId: 'conv-1',
        runId: 'run-1',
      })
      const authHeader = { authorization: `Bearer ${grant.token}` }

      // initialize
      const initRes = await app.inject({
        method: 'POST',
        url: WEB_SEARCH_MCP_PATH,
        headers: authHeader,
        payload: { jsonrpc: '2.0', id: 1, method: 'initialize' },
      })
      expect(initRes.statusCode).toBe(200)
      expect(initRes.json()).toMatchObject({
        jsonrpc: '2.0',
        id: 1,
        result: {
          capabilities: { tools: {} },
          serverInfo: { name: WEB_SEARCH_MCP_SERVER_NAME },
        },
      })

      // notifications/initialized -> 202
      const notifRes = await app.inject({
        method: 'POST',
        url: WEB_SEARCH_MCP_PATH,
        headers: authHeader,
        payload: { jsonrpc: '2.0', method: 'notifications/initialized' },
      })
      expect(notifRes.statusCode).toBe(202)

      // tools/list
      const listRes = await app.inject({
        method: 'POST',
        url: WEB_SEARCH_MCP_PATH,
        headers: authHeader,
        payload: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      })
      expect(listRes.statusCode).toBe(200)
      const listBody = listRes.json() as { result: { tools: { name: string }[] } }
      expect(listBody.result.tools.map((t) => t.name)).toEqual(['web_search'])

      // Disabled settings -> tools/call returns isError: true without burning quota
      const disabledCall = await app.inject({
        method: 'POST',
        url: WEB_SEARCH_MCP_PATH,
        headers: authHeader,
        payload: {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'web_search', arguments: { query: 'hello' } },
        },
      })
      expect(disabledCall.statusCode).toBe(200)
      expect(disabledCall.json()).toMatchObject({
        result: { isError: true },
      })

      // Enable SearXNG
      const cfg = await app.inject({
        method: 'PUT',
        url: '/api/web-search/settings',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: { provider: 'searxng', baseUrl: 'http://127.0.0.1:8899' },
      })
      expect(cfg.statusCode).toBe(200)

      // Quota #1 via MCP tools/call -> mocked result returned
      const call1 = await app.inject({
        method: 'POST',
        url: WEB_SEARCH_MCP_PATH,
        headers: authHeader,
        payload: {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'web_search', arguments: { query: 'secret-mcp-query', limit: 3 } },
        },
      })
      expect(call1.statusCode).toBe(200)
      const call1Body = call1.json() as {
        result: { isError?: boolean; content: { type: string; text: string }[] }
      }
      expect(call1Body.result.isError).toBeUndefined()
      const parsed = JSON.parse(call1Body.result.content[0]!.text) as {
        provider: string
        results: { title: string }[]
      }
      expect(parsed.provider).toBe('searxng')
      expect(parsed.results.map((r) => r.title)).toEqual(['MCP Hit'])

      // Audit must be query-free
      const audits = await db.all<{ metadata_json: string }>(
        `SELECT metadata_json FROM audit_events WHERE org_id = $1 AND action = 'web_search.query'`,
        [org.id],
      )
      expect(audits).toHaveLength(1)
      expect(audits[0]!.metadata_json).not.toContain('secret-mcp-query')
      expect(audits[0]!.metadata_json).toContain('"surface":"mcp"')

      // Quota #2 via POST /api/web-search -> 200
      const restOk = await app.inject({
        method: 'POST',
        url: '/api/web-search',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: { query: 'second search' },
      })
      expect(restOk.statusCode).toBe(200)

      // Quota #3 via POST /api/web-search -> 429
      const restQuota = await app.inject({
        method: 'POST',
        url: '/api/web-search',
        headers: { cookie: adminCookie, 'content-type': 'application/json' },
        payload: { query: 'over quota' },
      })
      expect(restQuota.statusCode).toBe(429)
      expect(restQuota.json()).toMatchObject({
        error: expect.stringMatching(/quota/i),
      })

      // Quota #4 via MCP tools/call -> isError: true with quota message
      const mcpQuota = await app.inject({
        method: 'POST',
        url: WEB_SEARCH_MCP_PATH,
        headers: authHeader,
        payload: {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: { name: 'web_search', arguments: { query: 'over quota mcp' } },
        },
      })
      expect(mcpQuota.statusCode).toBe(200)
      const mcpQuotaBody = mcpQuota.json() as {
        result: { isError: boolean; content: { text: string }[] }
      }
      expect(mcpQuotaBody.result.isError).toBe(true)
      expect(mcpQuotaBody.result.content[0]!.text).toMatch(/quota/i)

      // Revoked token via DELETE -> 204, then rejected with 401
      const delRes = await app.inject({
        method: 'DELETE',
        url: WEB_SEARCH_MCP_PATH,
        headers: authHeader,
      })
      expect(delRes.statusCode).toBe(204)

      const afterDelete = await app.inject({
        method: 'POST',
        url: WEB_SEARCH_MCP_PATH,
        headers: authHeader,
        payload: { jsonrpc: '2.0', id: 6, method: 'ping' },
      })
      expect(afterDelete.statusCode).toBe(401)

      // Revoked token via grant.revoke() -> rejected with 401
      const grant2 = issueWebSearchGrant({
        orgId: org.id,
        userId: user.id,
        conversationId: 'conv-2',
        runId: 'run-2',
      })
      grant2.revoke()
      const afterRevoke = await app.inject({
        method: 'POST',
        url: WEB_SEARCH_MCP_PATH,
        headers: { authorization: `Bearer ${grant2.token}` },
        payload: { jsonrpc: '2.0', id: 7, method: 'tools/list' },
      })
      expect(afterRevoke.statusCode).toBe(401)
    } finally {
      await app.close()
      await db.close()
      if (prevReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
      else process.env[ALLOW_REGISTRATION_ENV] = prevReg
      if (prevKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
      else process.env[INSTANCE_SECRET_KEY_ENV] = prevKey
      if (prevQuota === undefined) delete process.env[WEB_SEARCH_DAILY_QUOTA_ENV]
      else process.env[WEB_SEARCH_DAILY_QUOTA_ENV] = prevQuota
    }
  })

  it('forwards timeRange freshness filters and preserves publishedDate across SearXNG, Brave, and Tavily', async () => {
    const prevKey = process.env[INSTANCE_SECRET_KEY_ENV]
    process.env[INSTANCE_SECRET_KEY_ENV] = 'd'.repeat(64)
    try {
      expect(parseWebSearchTimeRange('month')).toBe('month')
      expect(parseWebSearchTimeRange(undefined)).toBeUndefined()
      expect(() => parseWebSearchTimeRange('decade')).toThrow(/timeRange/)

      const seen: Array<{ url: string; body?: string }> = []
      const fakeFetch: typeof fetch = async (input, init) => {
        const url = String(input)
        const body = typeof init?.body === 'string' ? init.body : undefined
        seen.push({ url, body })
        if (url.includes('127.0.0.1:8899')) {
          return new Response(
            JSON.stringify({
              results: [{ title: 'SearX Hit', url: 'https://example.com/s', content: 'Fresh', publishedDate: '2026-12-20' }],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.includes('api.search.brave.com')) {
          return new Response(
            JSON.stringify({
              web: {
                results: [{ title: 'Brave Hit', url: 'https://example.com/b', description: 'Fresh', page_age: '2026-12-28T00:00:00Z' }],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        return new Response(
          JSON.stringify({
            results: [{ title: 'Tavily Hit', url: 'https://example.com/t', content: 'Fresh', published_date: '2026-12-30' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }

      const searx = await executeWebSearch(
        { org_id: 'o1', provider: 'searxng', base_url: 'http://127.0.0.1:8899', api_key_ciphertext: null, updated_at: '' },
        'best local LLM 2026',
        3,
        fakeFetch,
        'month',
      )
      expect(seen[0]!.url).toContain('time_range=month')
      expect(searx.results[0]!.publishedDate).toBe('2026-12-20')

      const brave = await executeWebSearch(
        { org_id: 'o1', provider: 'brave', base_url: null, api_key_ciphertext: sealWebSearchKey('brave-key', 'o1'), updated_at: '' },
        'best local LLM 2026',
        3,
        fakeFetch,
        'week',
      )
      expect(seen[1]!.url).toContain('freshness=pw')
      expect(brave.results[0]!.publishedDate).toBe('2026-12-28T00:00:00Z')

      const tavily = await executeWebSearch(
        { org_id: 'o1', provider: 'tavily', base_url: null, api_key_ciphertext: sealWebSearchKey('tavily-key', 'o1'), updated_at: '' },
        'best local LLM 2026',
        3,
        fakeFetch,
        'year',
      )
      expect(JSON.parse(seen[2]!.body!)).toMatchObject({ time_range: 'year' })
      expect(tavily.results[0]!.publishedDate).toBe('2026-12-30')
    } finally {
      if (prevKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
      else process.env[INSTANCE_SECRET_KEY_ENV] = prevKey
    }
  })

  it('supports keyless built-in DuckDuckGo search, unwraps uddg links, forwards df timeRange, and surfaces rate limits', async () => {
    expect(unwrapDuckDuckGoUrl('//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa%3Fx%3D1&rut=abc')).toBe(
      'https://example.com/a?x=1',
    )
    expect(unwrapDuckDuckGoUrl('https://duckduckgo.com/y.js?ad=1')).toBeNull()
    expect(unwrapDuckDuckGoUrl('javascript:alert(1)')).toBeNull()

    const sampleHtml = `
      <div class="result">
        <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fqwen.example.com%2Frelease">Qwen4 &amp; Local LLM Guide</a>
        <a class="result__snippet">Benchmarks &quot;December 2026&quot; for <b>32GB</b> GPUs.</a>
      </div>
      <div class="result">
        <a class="result__a" href="https://duckduckgo.com/y.js?ad_provider=test">Sponsored Ad</a>
        <div class="result__snippet">Should be skipped.</div>
      </div>
      <div class="result">
        <a class="result__a" href="https://docs.example.org/models">Direct Result</a>
        <div class="result__snippet">Second hit.</div>
      </div>
    `
    const parsed = parseDuckDuckGoHtmlResults(sampleHtml, 5)
    expect(parsed).toEqual([
      {
        title: 'Qwen4 & Local LLM Guide',
        url: 'https://qwen.example.com/release',
        snippet: 'Benchmarks "December 2026" for 32GB GPUs.',
      },
      {
        title: 'Direct Result',
        url: 'https://docs.example.org/models',
        snippet: 'Second hit.',
      },
    ])

    let capturedBody = ''
    const ddgFetch: typeof fetch = async (_input, init) => {
      capturedBody = String(init?.body ?? '')
      return new Response(sampleHtml, { status: 200, headers: { 'content-type': 'text/html' } })
    }
    const res = await executeWebSearch(
      { org_id: 'o1', provider: 'duckduckgo', base_url: null, api_key_ciphertext: null, updated_at: '' },
      'best local llm 2026',
      2,
      ddgFetch,
      'month',
    )
    expect(capturedBody).toContain('q=best+local+llm+2026')
    expect(capturedBody).toContain('df=m')
    expect(res.provider).toBe('duckduckgo')
    expect(res.results).toHaveLength(2)

    const challengeFetch: typeof fetch = async () =>
      new Response('<div class="anomaly-modal">Unfortunately, bots use DuckDuckGo too.</div>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })
    await expect(
      executeWebSearch(
        { org_id: 'o1', provider: 'duckduckgo', base_url: null, api_key_ciphertext: null, updated_at: '' },
        'test',
        3,
        challengeFetch,
      ),
    ).rejects.toThrow(/rate-limited/)
  })
})
