/**
 * MCP OAuth 2.1 Dynamic Client Registration (RFC 9728 / RFC 8414 / RFC 7591 / RFC 8707)
 * unit and route tests — strictly mock/in-memory outbound HTTP + DNS, zero external calls.
 */
import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import Fastify, { type FastifyInstance } from 'fastify'
import cookie from '@fastify/cookie'
import { createDb, newId, nowIso, type Db } from '../src/db.js'
import { createSession, hashPassword } from '../src/auth.js'
import {
  beginOAuthConnectDb,
  exchangeOAuthCode,
  getFreshOAuthAccessToken,
  resetPendingOAuthStates,
  type OAuthConnectorAppRow,
} from '../src/oauth-connectors.js'
import {
  DCR_MAX_RESPONSE_BYTES,
  DCR_UNSUPPORTED_MESSAGE,
  DcrUnsupportedError,
  discoverAndRegisterMcpOAuth,
  parseWwwAuthenticateResourceMetadata,
} from '../src/oauth-dcr.js'
import { registerOAuthConnectorRoutes } from '../src/routes/oauth-connectors.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import { AUTH_RATE_LIMIT_MAX_ENV, resetRateLimits } from '../src/rate-limit.js'
import type { DnsLookupFn } from '../src/ssrf.js'

const TEST_SECRET_KEY = 'd'.repeat(64)
const HUB_ORIGIN = 'https://hub.example.com'
const HUB_CALLBACK_URI = `${HUB_ORIGIN}/api/oauth-connectors/callback`
const TEST_PASSWORD = 'correct-horse-battery-staple'

const publicDns: DnsLookupFn = async (host) => {
  if (host === 'private.example.com') return [{ address: '10.0.0.5', family: 4 }]
  if (host === 'imds.example.com') return [{ address: '169.254.169.254', family: 4 }]
  if (host === 'loopback.example.com') return [{ address: '127.0.0.1', family: 4 }]
  return [{ address: '93.184.216.34', family: 4 }]
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

async function seedUser(db: Db, orgId: string, role: 'owner' | 'admin' | 'member', label: string) {
  const userId = `u_${newId()}`
  await db.run(
    `INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)`,
    [userId, `${label}-${userId.slice(-4)}@example.com`, label, hashPassword(TEST_PASSWORD), nowIso()],
  )
  await db.run(`INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)`, [
    orgId,
    userId,
    role,
  ])
  const token = await createSession(db, userId, 'password')
  return { userId, cookie: `wb_session=${token}` }
}

describe('MCP OAuth 2.1 DCR discovery and registration (oauth-dcr.ts)', () => {
  it('parses resource_metadata safely from WWW-Authenticate headers', () => {
    expect(
      parseWwwAuthenticateResourceMetadata(
        'Bearer realm="mcp", resource_metadata="https://mcp.notion.com/.well-known/oauth-protected-resource"',
      ),
    ).toBe('https://mcp.notion.com/.well-known/oauth-protected-resource')
    expect(
      parseWwwAuthenticateResourceMetadata(
        'Bearer RESOURCE_METADATA=https://mcp.linear.app/.well-known/oauth-protected-resource/mcp, error="invalid_token"',
      ),
    ).toBe('https://mcp.linear.app/.well-known/oauth-protected-resource/mcp')
    expect(parseWwwAuthenticateResourceMetadata('Bearer realm="mcp"')).toBeNull()
    expect(parseWwwAuthenticateResourceMetadata(null)).toBeNull()
  })

  it('discovers via 401 WWW-Authenticate -> RFC 9728 -> RFC 8414 -> RFC 7591 public PKCE client', async () => {
    const seen: Array<{ url: string; method: string; body?: Record<string, unknown> }> = []
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      const parsedBody =
        typeof init?.body === 'string' && init.body.trim().startsWith('{')
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined
      seen.push({ url, method, ...(parsedBody ? { body: parsedBody } : {}) })

      if (url === 'https://mcp.notion.com/mcp' && method === 'GET') {
        return new Response(null, {
          status: 401,
          headers: {
            'www-authenticate':
              'Bearer resource_metadata="https://mcp.notion.com/.well-known/oauth-protected-resource/mcp"',
          },
        })
      }
      if (url === 'https://mcp.notion.com/.well-known/oauth-protected-resource/mcp') {
        return jsonResponse({
          resource: 'https://mcp.notion.com/mcp',
          authorization_servers: ['https://mcp.notion.com'],
          scopes_supported: ['mcp:read', 'mcp:write'],
        })
      }
      if (url === 'https://mcp.notion.com/.well-known/oauth-authorization-server') {
        return jsonResponse({
          issuer: 'https://mcp.notion.com',
          authorization_endpoint: 'https://mcp.notion.com/authorize',
          token_endpoint: 'https://mcp.notion.com/token',
          registration_endpoint: 'https://mcp.notion.com/register',
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        })
      }
      if (url === 'https://mcp.notion.com/register' && method === 'POST') {
        return jsonResponse(
          {
            client_id: 'dcr_notion_client_01',
            redirect_uris: [HUB_CALLBACK_URI],
            token_endpoint_auth_method: 'none',
          },
          201,
        )
      }
      return new Response('not found', { status: 404 })
    }

    const result = await discoverAndRegisterMcpOAuth({
      mcpUrl: 'https://mcp.notion.com/mcp',
      redirectUri: HUB_CALLBACK_URI,
      lookup: publicDns,
      fetchFn: mockFetch,
    })

    expect(result).toEqual({
      clientId: 'dcr_notion_client_01',
      authorizeUrl: 'https://mcp.notion.com/authorize',
      tokenUrl: 'https://mcp.notion.com/token',
      scopes: ['mcp:read', 'mcp:write'],
      mcpUrl: 'https://mcp.notion.com/mcp',
      resourceUrl: 'https://mcp.notion.com/mcp',
    })

    const regCall = seen.find((entry) => entry.url === 'https://mcp.notion.com/register')
    expect(regCall?.method).toBe('POST')
    expect(regCall?.body).toMatchObject({
      client_name: 'MoreHelm',
      redirect_uris: [HUB_CALLBACK_URI],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    })
  })

  it('falls back to path-scoped RFC 9728 and OIDC discovery metadata', async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url === 'https://mcp.atlassian.com/v1/sse') {
        return new Response(null, { status: 401 })
      }
      if (url === 'https://mcp.atlassian.com/.well-known/oauth-protected-resource/v1/sse') {
        return jsonResponse({
          resource: 'https://mcp.atlassian.com/v1/sse',
          authorization_servers: ['https://auth.atlassian.com/mcp'],
          scopes_supported: ['read:jira-work'],
        })
      }
      if (url === 'https://auth.atlassian.com/.well-known/oauth-authorization-server/mcp') {
        return new Response('not found', { status: 404 })
      }
      if (url === 'https://auth.atlassian.com/.well-known/openid-configuration/mcp') {
        return jsonResponse({
          issuer: 'https://auth.atlassian.com/mcp',
          authorization_endpoint: 'https://auth.atlassian.com/authorize',
          token_endpoint: 'https://auth.atlassian.com/oauth/token',
          registration_endpoint: 'https://auth.atlassian.com/oauth/register',
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_post'],
        })
      }
      if (url === 'https://auth.atlassian.com/oauth/register' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        expect(body.token_endpoint_auth_method).toBe('client_secret_post')
        return jsonResponse(
          {
            client_id: 'dcr_atlassian_99',
            client_secret: ['dcr', 'secret', 'value', '99'].join('_'),
            redirect_uris: [HUB_CALLBACK_URI],
          },
          201,
        )
      }
      return new Response('not found', { status: 404 })
    }

    const result = await discoverAndRegisterMcpOAuth({
      mcpUrl: 'https://mcp.atlassian.com/v1/sse',
      redirectUri: HUB_CALLBACK_URI,
      lookup: publicDns,
      fetchFn: mockFetch,
    })

    expect(result.clientId).toBe('dcr_atlassian_99')
    expect(result.clientSecret).toBe(['dcr', 'secret', 'value', '99'].join('_'))
    expect(result.authorizeUrl).toBe('https://auth.atlassian.com/authorize')
    expect(result.tokenUrl).toBe('https://auth.atlassian.com/oauth/token')
    expect(result.scopes).toEqual(['read:jira-work'])
  })

  it('blocks SSRF / non-HTTPS / private IPs / IMDS / credentials on mcpUrl and upstream metadata endpoints', async () => {
    const badUrls = [
      'http://mcp.example.com/mcp',
      'https://user:pass@mcp.example.com/mcp',
      'https://mcp.example.com/mcp?token=abc',
      'https://127.0.0.1/mcp',
      'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.1/mcp',
      'https://[::1]/mcp',
      'https://metadata.google.internal/computeMetadata/v1',
      'https://private.example.com/mcp',
      'https://imds.example.com/mcp',
    ]
    for (const mcpUrl of badUrls) {
      await expect(
        discoverAndRegisterMcpOAuth({
          mcpUrl,
          redirectUri: HUB_CALLBACK_URI,
          lookup: publicDns,
          fetchFn: async () => {
            throw new Error('fetch must not be called for blocked URL')
          },
        }),
      ).rejects.toThrow()
    }

    // Hostile AS metadata returning a private registration_endpoint must be rejected before POST.
    let regCalled = false
    await expect(
      discoverAndRegisterMcpOAuth({
        mcpUrl: 'https://mcp.example.com/mcp',
        redirectUri: HUB_CALLBACK_URI,
        lookup: publicDns,
        fetchFn: async (input) => {
          const url = String(input)
          if (url === 'https://mcp.example.com/mcp') return new Response(null, { status: 401 })
          if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp') {
            return jsonResponse({ authorization_servers: ['https://auth.example.com'] })
          }
          if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
            return jsonResponse({
              authorization_endpoint: 'https://auth.example.com/authorize',
              token_endpoint: 'https://auth.example.com/token',
              registration_endpoint: 'https://imds.example.com/register',
              code_challenge_methods_supported: ['S256'],
            })
          }
          regCalled = true
          return jsonResponse({ client_id: 'nope' })
        },
      }),
    ).rejects.toThrow()
    expect(regCalled).toBe(false)

    // Hostile AS metadata returning http:// token_endpoint must be rejected.
    await expect(
      discoverAndRegisterMcpOAuth({
        mcpUrl: 'https://mcp.example.com/mcp',
        redirectUri: HUB_CALLBACK_URI,
        lookup: publicDns,
        fetchFn: async (input) => {
          const url = String(input)
          if (url === 'https://mcp.example.com/mcp') return new Response(null, { status: 401 })
          if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp') {
            return jsonResponse({ authorization_servers: ['https://auth.example.com'] })
          }
          if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
            return jsonResponse({
              authorization_endpoint: 'https://auth.example.com/authorize',
              token_endpoint: 'http://auth.example.com/token',
              registration_endpoint: 'https://auth.example.com/register',
              code_challenge_methods_supported: ['S256'],
            })
          }
          return new Response('not found', { status: 404 })
        },
      }),
    ).rejects.toThrow(/https/i)
  })

  it('rejects redirects, oversized (>64 KiB) responses, missing PKCE S256, and mismatched redirect_uris', async () => {
    // Redirect refusal
    await expect(
      discoverAndRegisterMcpOAuth({
        mcpUrl: 'https://mcp.example.com/mcp',
        redirectUri: HUB_CALLBACK_URI,
        lookup: publicDns,
        fetchFn: async (input) => {
          const url = String(input)
          if (url === 'https://mcp.example.com/mcp') return new Response(null, { status: 401 })
          if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp') {
            return new Response(null, {
              status: 302,
              headers: { location: 'https://evil.example.com/meta' },
            })
          }
          return new Response('not found', { status: 404 })
        },
      }),
    ).rejects.toThrow(/redirect/i)

    // Oversized metadata (> 64 KiB)
    await expect(
      discoverAndRegisterMcpOAuth({
        mcpUrl: 'https://mcp.example.com/mcp',
        redirectUri: HUB_CALLBACK_URI,
        lookup: publicDns,
        fetchFn: async (input) => {
          const url = String(input)
          if (url === 'https://mcp.example.com/mcp') return new Response(null, { status: 401 })
          if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp') {
            return new Response('{"pad":"' + 'x'.repeat(DCR_MAX_RESPONSE_BYTES + 1024) + '"}', {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          }
          return new Response('not found', { status: 404 })
        },
      }),
    ).rejects.toThrow(/exceeded|too large/i)

    // Missing S256 when code_challenge_methods_supported is advertised
    await expect(
      discoverAndRegisterMcpOAuth({
        mcpUrl: 'https://mcp.example.com/mcp',
        redirectUri: HUB_CALLBACK_URI,
        lookup: publicDns,
        fetchFn: async (input) => {
          const url = String(input)
          if (url === 'https://mcp.example.com/mcp') return new Response(null, { status: 401 })
          if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp') {
            return jsonResponse({ authorization_servers: ['https://auth.example.com'] })
          }
          if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
            return jsonResponse({
              authorization_endpoint: 'https://auth.example.com/authorize',
              token_endpoint: 'https://auth.example.com/token',
              registration_endpoint: 'https://auth.example.com/register',
              code_challenge_methods_supported: ['plain'],
            })
          }
          return new Response('not found', { status: 404 })
        },
      }),
    ).rejects.toThrow(/S256/i)

    // Registration server returns wrong redirect_uris
    await expect(
      discoverAndRegisterMcpOAuth({
        mcpUrl: 'https://mcp.example.com/mcp',
        redirectUri: HUB_CALLBACK_URI,
        lookup: publicDns,
        fetchFn: async (input) => {
          const url = String(input)
          if (url === 'https://mcp.example.com/mcp') return new Response(null, { status: 401 })
          if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp') {
            return jsonResponse({ authorization_servers: ['https://auth.example.com'] })
          }
          if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
            return jsonResponse({
              authorization_endpoint: 'https://auth.example.com/authorize',
              token_endpoint: 'https://auth.example.com/token',
              registration_endpoint: 'https://auth.example.com/register',
              code_challenge_methods_supported: ['S256'],
            })
          }
          if (url === 'https://auth.example.com/register') {
            return jsonResponse({
              client_id: 'bad-redirect',
              redirect_uris: ['https://evil.example.com/callback'],
            })
          }
          return new Response('not found', { status: 404 })
        },
      }),
    ).rejects.toThrow(/redirect/i)
  })

  it('throws DcrUnsupportedError (422) when registration_endpoint is absent or returns 403/404', async () => {
    await expect(
      discoverAndRegisterMcpOAuth({
        mcpUrl: 'https://mcp.example.com/mcp',
        redirectUri: HUB_CALLBACK_URI,
        lookup: publicDns,
        fetchFn: async (input) => {
          const url = String(input)
          if (url === 'https://mcp.example.com/mcp') return new Response(null, { status: 401 })
          if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp') {
            return jsonResponse({ authorization_servers: ['https://auth.example.com'] })
          }
          if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
            return jsonResponse({
              authorization_endpoint: 'https://auth.example.com/authorize',
              token_endpoint: 'https://auth.example.com/token',
              code_challenge_methods_supported: ['S256'],
            })
          }
          return new Response('not found', { status: 404 })
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof DcrUnsupportedError && err.statusCode === 422 && err.message === DCR_UNSUPPORTED_MESSAGE,
    )

    await expect(
      discoverAndRegisterMcpOAuth({
        mcpUrl: 'https://mcp.example.com/mcp',
        redirectUri: HUB_CALLBACK_URI,
        lookup: publicDns,
        fetchFn: async (input) => {
          const url = String(input)
          if (url === 'https://mcp.example.com/mcp') return new Response(null, { status: 401 })
          if (url === 'https://mcp.example.com/.well-known/oauth-protected-resource/mcp') {
            return jsonResponse({ authorization_servers: ['https://auth.example.com'] })
          }
          if (url === 'https://auth.example.com/.well-known/oauth-authorization-server') {
            return jsonResponse({
              authorization_endpoint: 'https://auth.example.com/authorize',
              token_endpoint: 'https://auth.example.com/token',
              registration_endpoint: 'https://auth.example.com/register',
              code_challenge_methods_supported: ['S256'],
            })
          }
          if (url === 'https://auth.example.com/register') {
            return new Response('forbidden', { status: 403 })
          }
          return new Response('not found', { status: 404 })
        },
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof DcrUnsupportedError && err.statusCode === 422)
  })
})

describe('POST /api/oauth-connectors/register-mcp route + RFC 8707 resource pinning', () => {
  let db: Db
  let app: FastifyInstance
  let orgId: string
  let admin: Awaited<ReturnType<typeof seedUser>>
  let member: Awaited<ReturnType<typeof seedUser>>
  let restoring = false
  let mockFetchImpl: typeof fetch
  const prevSecret = process.env.INSTANCE_SECRET_KEY
  const prevRateMax = process.env[AUTH_RATE_LIMIT_MAX_ENV]
  const prevPriv = process.env.MOREHELM_ALLOW_PRIVATE_OAUTH

  beforeEach(async () => {
    process.env.INSTANCE_SECRET_KEY = TEST_SECRET_KEY
    delete process.env[AUTH_RATE_LIMIT_MAX_ENV]
    delete process.env.MOREHELM_ALLOW_PRIVATE_OAUTH
    resetRateLimits()
    resetPendingOAuthStates()
    restoring = false
    db = await createDb(':memory:')
    orgId = `org_${newId()}`
    await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, 'DCR Org', $2, $3)`, [
      orgId,
      `dcr-${orgId.slice(-6)}`,
      nowIso(),
    ])
    admin = await seedUser(db, orgId, 'admin', 'alice')
    member = await seedUser(db, orgId, 'member', 'bob')

    const secretVal = ['top', 'secret', 'dcr', randomBytes(4).toString('hex')].join('-')
    mockFetchImpl = async (input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url === 'https://mcp.linear.app/mcp' && method === 'GET') {
        return new Response(null, {
          status: 401,
          headers: {
            'www-authenticate':
              'Bearer resource_metadata="https://mcp.linear.app/.well-known/oauth-protected-resource"',
          },
        })
      }
      if (url === 'https://mcp.linear.app/.well-known/oauth-protected-resource') {
        return jsonResponse({
          resource: 'https://mcp.linear.app/mcp',
          authorization_servers: ['https://mcp.linear.app'],
          scopes_supported: ['read', 'write'],
        })
      }
      if (url === 'https://mcp.linear.app/.well-known/oauth-authorization-server') {
        return jsonResponse({
          issuer: 'https://mcp.linear.app',
          authorization_endpoint: 'https://linear.app/oauth/authorize',
          token_endpoint: 'https://api.linear.app/oauth/token',
          registration_endpoint: 'https://mcp.linear.app/register',
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_post'],
        })
      }
      if (url === 'https://mcp.linear.app/register' && method === 'POST') {
        const payload = JSON.parse(String(init?.body ?? '{}')) as { redirect_uris?: string[] }
        // Confirm server NEVER trusted any client-supplied redirect_uri.
        expect(payload.redirect_uris).toEqual([HUB_CALLBACK_URI])
        return jsonResponse(
          {
            client_id: 'linear_dcr_client_42',
            client_secret: secretVal,
            redirect_uris: [HUB_CALLBACK_URI],
          },
          201,
        )
      }
      return new Response('not found', { status: 404 })
    }

    app = Fastify({ forceCloseConnections: true })
    await app.register(cookie)
    registerOAuthConnectorRoutes(app, db, {
      hubOrigin: HUB_ORIGIN,
      isRestoring: () => restoring,
      dcrLookup: publicDns,
      fetchFn: (input, init) => mockFetchImpl(input, init),
    })
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    resetRateLimits()
    if (prevSecret === undefined) delete process.env.INSTANCE_SECRET_KEY
    else process.env.INSTANCE_SECRET_KEY = prevSecret
    if (prevRateMax === undefined) delete process.env[AUTH_RATE_LIMIT_MAX_ENV]
    else process.env[AUTH_RATE_LIMIT_MAX_ENV] = prevRateMax
    if (prevPriv === undefined) delete process.env.MOREHELM_ALLOW_PRIVATE_OAUTH
    else process.env.MOREHELM_ALLOW_PRIVATE_OAUTH = prevPriv
  })

  it('enforces auth, admin-only, restore guard, rate limit, secret-free audit, upsert, and RFC 8707 resource pinning', async () => {
    // Unauthenticated -> 401
    const unauth = await app.inject({
      method: 'POST',
      url: '/api/oauth-connectors/register-mcp',
      payload: { mcpUrl: 'https://mcp.linear.app/mcp' },
    })
    expect(unauth.statusCode).toBe(401)

    // Non-admin member -> 403
    const denied = await app.inject({
      method: 'POST',
      url: '/api/oauth-connectors/register-mcp',
      headers: { cookie: member.cookie },
      payload: { mcpUrl: 'https://mcp.linear.app/mcp' },
    })
    expect(denied.statusCode).toBe(403)

    // Restore in progress -> 503
    restoring = true
    const duringRestore = await app.inject({
      method: 'POST',
      url: '/api/oauth-connectors/register-mcp',
      headers: { cookie: admin.cookie },
      payload: { mcpUrl: 'https://mcp.linear.app/mcp' },
    })
    expect(duringRestore.statusCode).toBe(503)
    restoring = false

    // Missing mcpUrl -> 400
    const missingUrl = await app.inject({
      method: 'POST',
      url: '/api/oauth-connectors/register-mcp',
      headers: { cookie: admin.cookie },
      payload: {},
    })
    expect(missingUrl.statusCode).toBe(400)
    expect(missingUrl.json().error).toMatch(/mcpUrl/i)

    // Admin registers Linear MCP via 1-click DCR (even if malicious redirectUri is sent in body, server ignores it!).
    const regRes = await app.inject({
      method: 'POST',
      url: '/api/oauth-connectors/register-mcp',
      headers: { cookie: admin.cookie },
      payload: {
        mcpUrl: 'https://mcp.linear.app/mcp',
        redirectUri: 'https://evil.example.com/steal',
        redirect_uri: 'https://evil.example.com/steal',
      },
    })
    expect(regRes.statusCode).toBe(201)
    const body = regRes.json()
    expect(body.created).toBe(true)
    expect(body.app.provider).toBe('linear')
    expect(body.app.name).toBe('Linear')
    expect(body.app.clientId).toBe('linear_dcr_client_42')
    expect(body.app.hasClientSecret).toBe(true)
    expect(body.app.mcpUrl).toBe('https://mcp.linear.app/mcp')
    expect(body.app.scopes).toEqual(['read', 'write'])
    expect(body.connector).toEqual(body.app)
    expect(body.connectPath).toBe(`/api/oauth-connectors/apps/${body.app.id}/connect`)
    // Secret must NEVER appear in response.
    expect(regRes.body).not.toContain('top-secret-dcr')

    // Audit event recorded without leaking client_secret.
    const auditRows = await db.all<{ action: string; metadata_json: string }>(
      `SELECT action, metadata_json FROM audit_events WHERE org_id = $1 AND action = $2`,
      [orgId, AUDIT_ACTIONS.oauthConnectorDcrRegister],
    )
    expect(auditRows.length).toBe(1)
    expect(auditRows[0]!.metadata_json).not.toContain('top-secret-dcr')

    // Re-registering the same mcpUrl upserts cleanly (200, created: false).
    const upsertRes = await app.inject({
      method: 'POST',
      url: '/api/oauth-connectors/register-mcp',
      headers: { cookie: admin.cookie },
      payload: { mcpUrl: 'https://mcp.linear.app/mcp', name: 'Linear Workspace' },
    })
    expect(upsertRes.statusCode).toBe(200)
    expect(upsertRes.json().created).toBe(false)
    expect(upsertRes.json().app.id).toBe(body.app.id)
    expect(upsertRes.json().app.name).toBe('Linear Workspace')

    // RFC 8707 + PKCE S256 in beginOAuthConnectDb, exchangeOAuthCode, and refresh:
    const appRow = (await db.get<OAuthConnectorAppRow>(
      `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
              client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
         FROM oauth_connector_apps WHERE id = $1 AND org_id = $2`,
      [body.app.id, orgId],
    ))!
    const started = await beginOAuthConnectDb(db, {
      app: appRow,
      userId: admin.userId,
      redirectUri: HUB_CALLBACK_URI,
    })
    const authUrl = new URL(started.authorizeUrl)
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256')
    expect(authUrl.searchParams.get('code_challenge')).toBeTruthy()
    expect(authUrl.searchParams.get('resource')).toBe('https://mcp.linear.app/mcp')

    // Token exchange & refresh both send RFC 8707 `resource` parameter.
    process.env.MOREHELM_ALLOW_PRIVATE_OAUTH = '1'
    const tokenForms: URLSearchParams[] = []
    const tokenFetch: typeof fetch = async (_url, init) => {
      tokenForms.push(new URLSearchParams(String(init?.body ?? '')))
      return jsonResponse({
        access_token: 'access-tok-1',
        refresh_token: 'refresh-tok-1',
        token_type: 'Bearer',
        expires_in: 10, // inside refresh skew window so getFreshOAuthAccessToken refreshes
      })
    }

    await exchangeOAuthCode(db, {
      app: appRow,
      userId: admin.userId,
      code: 'auth-code-123',
      codeVerifier: 'verifier-123',
      redirectUri: HUB_CALLBACK_URI,
      fetchFn: tokenFetch,
    })
    expect(tokenForms[0]?.get('resource')).toBe('https://mcp.linear.app/mcp')
    expect(tokenForms[0]?.get('code_verifier')).toBe('verifier-123')
    expect(tokenForms[0]?.get('client_secret')).toContain('top-secret-dcr')

    await getFreshOAuthAccessToken(db, {
      orgId,
      appId: appRow.id,
      userId: admin.userId,
      fetchFn: tokenFetch,
    })
    expect(tokenForms[1]?.get('grant_type')).toBe('refresh_token')
    expect(tokenForms[1]?.get('resource')).toBe('https://mcp.linear.app/mcp')
  })

  it('returns 422 dcr_unsupported when upstream lacks registration_endpoint and enforces rate limit (429)', async () => {
    mockFetchImpl = async (input) => {
      const url = String(input)
      if (url === 'https://mcp.figma.com/mcp') return new Response(null, { status: 401 })
      if (url === 'https://mcp.figma.com/.well-known/oauth-protected-resource/mcp') {
        return jsonResponse({ authorization_servers: ['https://auth.figma.com'] })
      }
      if (url === 'https://auth.figma.com/.well-known/oauth-authorization-server') {
        return jsonResponse({
          authorization_endpoint: 'https://www.figma.com/oauth',
          token_endpoint: 'https://api.figma.com/v1/oauth/token',
          code_challenge_methods_supported: ['S256'],
        })
      }
      return new Response('not found', { status: 404 })
    }

    process.env[AUTH_RATE_LIMIT_MAX_ENV] = '2'
    resetRateLimits()

    const r1 = await app.inject({
      method: 'POST',
      url: '/api/oauth-connectors/register-mcp',
      headers: { cookie: admin.cookie },
      payload: { mcpUrl: 'https://mcp.figma.com/mcp' },
    })
    expect(r1.statusCode).toBe(422)
    expect(r1.json()).toEqual({
      error: DCR_UNSUPPORTED_MESSAGE,
      code: 'dcr_unsupported',
    })

    const r2 = await app.inject({
      method: 'POST',
      url: '/api/oauth-connectors/register-mcp',
      headers: { cookie: admin.cookie },
      payload: { mcpUrl: 'https://mcp.figma.com/mcp' },
    })
    expect(r2.statusCode).toBe(422)

    const r3 = await app.inject({
      method: 'POST',
      url: '/api/oauth-connectors/register-mcp',
      headers: { cookie: admin.cookie },
      payload: { mcpUrl: 'https://mcp.figma.com/mcp' },
    })
    expect(r3.statusCode).toBe(429)
    expect(r3.headers['retry-after']).toBeTruthy()
  })

  it('keeps distinct MCP URLs on the same host separate and blocks private IPs on the real ssrfSafeFetch path', async () => {
    mockFetchImpl = async (input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url === 'https://mcp.acme.example.com/a' || url === 'https://mcp.acme.example.com/b') {
        return new Response(null, { status: 401 })
      }
      if (url.startsWith('https://mcp.acme.example.com/.well-known/oauth-protected-resource')) {
        return jsonResponse({ authorization_servers: ['https://mcp.acme.example.com'] })
      }
      if (url === 'https://mcp.acme.example.com/.well-known/oauth-authorization-server') {
        return jsonResponse({
          authorization_endpoint: 'https://mcp.acme.example.com/authorize',
          token_endpoint: 'https://mcp.acme.example.com/token',
          registration_endpoint: 'https://mcp.acme.example.com/register',
          code_challenge_methods_supported: ['S256'],
        })
      }
      if (url === 'https://mcp.acme.example.com/register' && method === 'POST') {
        return jsonResponse({ client_id: `client_${randomBytes(4).toString('hex')}`, redirect_uris: [HUB_CALLBACK_URI] }, 201)
      }
      return new Response('not found', { status: 404 })
    }

    const first = await app.inject({
      method: 'POST',
      url: '/api/oauth-connectors/register-mcp',
      headers: { cookie: admin.cookie },
      payload: { mcpUrl: 'https://mcp.acme.example.com/a', name: 'Acme A' },
    })
    expect(first.statusCode).toBe(201)
    const second = await app.inject({
      method: 'POST',
      url: '/api/oauth-connectors/register-mcp',
      headers: { cookie: admin.cookie },
      payload: { mcpUrl: 'https://mcp.acme.example.com/b', name: 'Acme B' },
    })
    expect(second.statusCode).toBe(201)
    expect(second.json().app.id).not.toBe(first.json().app.id)
    expect(second.json().app.slug).not.toBe(first.json().app.slug)

    // Real production path (no custom fetchFn) must fail closed on IMDS/loopback/HTTP.
    for (const blocked of [
      'http://mcp.example.com/mcp',
      'https://127.0.0.1/mcp',
      'https://169.254.169.254/mcp',
      'https://metadata.google.internal/mcp',
    ]) {
      await expect(
        discoverAndRegisterMcpOAuth({
          mcpUrl: blocked,
          redirectUri: HUB_CALLBACK_URI,
        }),
      ).rejects.toThrow()
    }
  })

  it('persists RFC 9728 resourceUrl distinct from mcpUrl and supports client_secret_basic in DCR + token exchange/refresh', async () => {
    const basicClientId = 'basic client+id:1'
    const basicSecret = 'basic+secret:val/2'
    const seenRegistrationBodies: Array<Record<string, unknown>> = []

    mockFetchImpl = async (input, init) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url === 'https://mcp.figma.com/v1/mcp' && method === 'GET') {
        return new Response(null, { status: 401 })
      }
      // Path-scoped PRM returns 302 redirect — must NOT be followed, must fall back to root PRM!
      if (url === 'https://mcp.figma.com/.well-known/oauth-protected-resource/v1/mcp') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example.com/steal' },
        })
      }
      if (url === 'https://mcp.figma.com/.well-known/oauth-protected-resource') {
        return jsonResponse({
          resource: 'https://mcp.figma.com',
          authorization_servers: ['https://auth.figma.com/oauth'],
          scopes_supported: ['files:read', 'comments:write'],
        })
      }
      // Path-scoped RFC 8414 returns 302 — must NOT be followed, must fall back to OIDC metadata!
      if (url === 'https://auth.figma.com/.well-known/oauth-authorization-server/oauth') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example.com/as-steal' },
        })
      }
      if (url === 'https://auth.figma.com/.well-known/openid-configuration/oauth') {
        return jsonResponse({
          issuer: 'https://auth.figma.com/oauth',
          authorization_endpoint: 'https://auth.figma.com/oauth/authorize',
          token_endpoint: 'https://auth.figma.com/oauth/token',
          registration_endpoint: 'https://auth.figma.com/oauth/register',
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['client_secret_basic'],
        })
      }
      if (url === 'https://auth.figma.com/oauth/register' && method === 'POST') {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        seenRegistrationBodies.push(parsed)
        return jsonResponse(
          {
            client_id: basicClientId,
            client_secret: basicSecret,
            token_endpoint_auth_method: 'client_secret_basic',
            redirect_uris: [HUB_CALLBACK_URI],
          },
          201,
        )
      }
      if (url.includes('evil.example.com')) {
        throw new Error(`redirect must NEVER be followed: ${url}`)
      }
      return new Response('not found', { status: 404 })
    }

    const regRes = await app.inject({
      method: 'POST',
      url: '/api/oauth-connectors/register-mcp',
      headers: { cookie: admin.cookie },
      payload: { mcpUrl: 'https://mcp.figma.com/v1/mcp' },
    })
    expect(regRes.statusCode).toBe(201)
    expect(seenRegistrationBodies).toHaveLength(1)
    expect(seenRegistrationBodies[0]?.token_endpoint_auth_method).toBe('client_secret_basic')

    const appId = regRes.json().app.id as string
    expect(regRes.json().app.mcpUrl).toBe('https://mcp.figma.com/v1/mcp')
    expect(regRes.json().app.scopes).toEqual(['files:read', 'comments:write'])

    // Verify GET /api/oauth-connectors keeps clean string[] scopes without leaking storage metadata.
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/oauth-connectors',
      headers: { cookie: admin.cookie },
    })
    expect(listRes.statusCode).toBe(200)
    const listedApp = (listRes.json().apps as Array<{ id: string; scopes: string[] }>).find(
      (entry) => entry.id === appId,
    )
    expect(listedApp?.scopes).toEqual(['files:read', 'comments:write'])

    // Authorize URL must send RFC 8707 resource = validated PRM resourceUrl (`https://mcp.figma.com`),
    // NOT `https://mcp.figma.com/v1/mcp`!
    const appRow = (await db.get<OAuthConnectorAppRow>(
      `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
              client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
         FROM oauth_connector_apps WHERE id = $1 AND org_id = $2`,
      [appId, orgId],
    ))!
    const started = await beginOAuthConnectDb(db, {
      app: appRow,
      userId: admin.userId,
      redirectUri: HUB_CALLBACK_URI,
    })
    const authUrl = new URL(started.authorizeUrl)
    expect(authUrl.searchParams.get('resource')).toBe('https://mcp.figma.com')

    // Token exchange and refresh must use HTTP Basic auth (`base64(urlencode(id):urlencode(secret))`)
    // without client_secret in the form body, AND send resource = `https://mcp.figma.com`.
    process.env.MOREHELM_ALLOW_PRIVATE_OAUTH = '1'
    const tokenRequests: Array<{ auth: string | null; form: URLSearchParams }> = []
    const expectedBasic = `Basic ${Buffer.from(
      `${new URLSearchParams({ v: basicClientId }).toString().slice(2)}:${new URLSearchParams({ v: basicSecret }).toString().slice(2)}`,
      'utf8',
    ).toString('base64')}`

    const tokenFetch: typeof fetch = async (_url, init) => {
      const headers = new Headers(init?.headers)
      tokenRequests.push({
        auth: headers.get('authorization'),
        form: new URLSearchParams(String(init?.body ?? '')),
      })
      return jsonResponse({
        access_token: 'figma-access-1',
        refresh_token: 'figma-refresh-1',
        token_type: 'Bearer',
        expires_in: 10,
      })
    }

    await exchangeOAuthCode(db, {
      app: appRow,
      userId: admin.userId,
      code: 'figma-code-1',
      codeVerifier: 'figma-verifier-1',
      redirectUri: HUB_CALLBACK_URI,
      fetchFn: tokenFetch,
      lookup: publicDns,
    })
    expect(tokenRequests[0]?.auth).toBe(expectedBasic)
    expect(tokenRequests[0]?.form.get('client_secret')).toBeNull()
    expect(tokenRequests[0]?.form.get('client_id')).toBeNull()
    expect(tokenRequests[0]?.form.get('resource')).toBe('https://mcp.figma.com')

    await getFreshOAuthAccessToken(db, {
      orgId,
      appId: appRow.id,
      userId: admin.userId,
      fetchFn: tokenFetch,
      lookup: publicDns,
    })
    expect(tokenRequests[1]?.auth).toBe(expectedBasic)
    expect(tokenRequests[1]?.form.get('client_secret')).toBeNull()
    expect(tokenRequests[1]?.form.get('client_id')).toBeNull()
    expect(tokenRequests[1]?.form.get('grant_type')).toBe('refresh_token')
    expect(tokenRequests[1]?.form.get('resource')).toBe('https://mcp.figma.com')

    // Renaming the app via PUT preserves PRM resourceUrl + client_secret_basic without invalidating connections.
    const renamed = await app.inject({
      method: 'PUT',
      url: `/api/oauth-connectors/apps/${appId}`,
      headers: { cookie: admin.cookie },
      payload: { name: 'Figma Design MCP' },
    })
    expect(renamed.statusCode).toBe(200)
    const renamedRow = (await db.get<OAuthConnectorAppRow>(
      `SELECT id, org_id, slug, name, provider, authorization_url, token_url, client_id,
              client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at
         FROM oauth_connector_apps WHERE id = $1 AND org_id = $2`,
      [appId, orgId],
    ))!
    const afterRenameStart = await beginOAuthConnectDb(db, {
      app: renamedRow,
      userId: admin.userId,
      redirectUri: HUB_CALLBACK_URI,
    })
    expect(new URL(afterRenameStart.authorizeUrl).searchParams.get('resource')).toBe(
      'https://mcp.figma.com',
    )
  })
})
