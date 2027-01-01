/**
 * GitHub OAuth 2.0 Device Authorization Grant (RFC 8628) tests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import { registerOAuthConnectorRoutes } from '../src/routes/oauth-connectors.js'
import type { Db } from '../src/db.js'
import {
  openOAuthUserToken,
  serializeOAuthAppStoredConfig,
  type OAuthConnectorAppRow,
} from '../src/oauth-connectors.js'
import {
  GITHUB_DEVICE_CLIENT_ID_ENV,
  pollGitHubDeviceFlow,
  resetPendingOAuthDeviceFlows,
  startGitHubDeviceFlow,
} from '../src/oauth-device-flow.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { createTestDb } from './helpers/db.js'

const TEST_SECRET_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

describe('GitHub OAuth Device Flow', () => {
  it('completes start -> pending -> slow_down -> connected, seals token, and enforces user/app isolation', async () => {
    const prevReg = process.env[ALLOW_REGISTRATION_ENV]
    const prevKey = process.env[INSTANCE_SECRET_KEY_ENV]
    const prevAllowPrivate = process.env.MOREHELM_ALLOW_PRIVATE_OAUTH
    const prevEnvClient = process.env[GITHUB_DEVICE_CLIENT_ID_ENV]
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_SECRET_KEY
    process.env.MOREHELM_ALLOW_PRIVATE_OAUTH = '1'
    process.env[GITHUB_DEVICE_CLIENT_ID_ENV] = 'Ov23liTestPublicClientId'
    resetRateLimits()
    resetPendingOAuthDeviceFlows()

    let pollCount = 0
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      const body = String(init?.body ?? '')
      if (url.endsWith('/login/device/code')) {
        expect(body).toContain('client_id=Ov23liTestPublicClientId')
        return new Response(
          JSON.stringify({
            device_code: 'gh_secret_device_code_never_returned',
            user_code: 'ABCD-1234',
            verification_uri: 'https://github.com/login/device',
            expires_in: 900,
            interval: 5,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/login/oauth/access_token')) {
        expect(body).toContain('device_code=gh_secret_device_code_never_returned')
        pollCount += 1
        if (pollCount === 1) {
          return new Response(JSON.stringify({ error: 'authorization_pending' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (pollCount === 2) {
          return new Response(JSON.stringify({ error: 'slow_down' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(
          JSON.stringify({
            access_token: 'gho_device_flow_token_xyz',
            token_type: 'bearer',
            scope: 'repo read:user',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('not found', { status: 404 })
    }

    const db = await createTestDb()
    const app = Fastify()
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerOAuthConnectorRoutes(app, db, { fetchFn: mockFetch, hubOrigin: 'https://hub.example.com' })

    try {
      const regA = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'owner@example.com', password: 'password1234', name: 'Owner' },
      })
      expect(regA.statusCode).toBe(200)
      const cookieA = String(regA.headers['set-cookie']).split(';')[0]!
      const { user: userA, org: orgA } = regA.json() as { user: { id: string }; org: { id: string } }

      const regB = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'other@example.com', password: 'password1234', name: 'Other' },
      })
      expect(regB.statusCode).toBe(200)
      const cookieB = String(regB.headers['set-cookie']).split(';')[0]!

      // GET /api/oauth-connectors reports githubDeviceClientConfigured=true
      const listBefore = await app.inject({
        method: 'GET',
        url: '/api/oauth-connectors',
        headers: { cookie: cookieA },
      })
      expect(listBefore.statusCode).toBe(200)
      expect(listBefore.json().githubDeviceClientConfigured).toBe(true)

      // Quick-start auto-creates the GitHub OAuth app and starts Device Flow
      const startedRes = await app.inject({
        method: 'POST',
        url: '/api/oauth-connectors/github/device/quick-start',
        headers: { cookie: cookieA },
        payload: {},
      })
      expect(startedRes.statusCode).toBe(200)
      const started = startedRes.json() as {
        appId: string
        flowId: string
        userCode: string
        verificationUri: string
        interval: number
      }
      expect(started.userCode).toBe('ABCD-1234')
      expect(started.verificationUri).toBe('https://github.com/login/device')
      // device_code must NEVER leak to the client
      expect(JSON.stringify(started)).not.toContain('gh_secret_device_code_never_returned')

      // Another user cannot poll Owner's device flow
      const crossUser = await app.inject({
        method: 'POST',
        url: `/api/oauth-connectors/apps/${started.appId}/device/poll`,
        headers: { cookie: cookieB },
        payload: { flowId: started.flowId },
      })
      expect(crossUser.statusCode).toBe(404)

      // Poll 1: authorization_pending (advance synthetic clock past initial interval)
      const p1 = await pollGitHubDeviceFlow(db, {
        orgId: orgA.id,
        userId: userA.id,
        appId: started.appId,
        flowId: started.flowId,
        fetchFn: mockFetch,
        nowMs: Date.now() + 10_000,
      })
      expect(p1).toEqual({ status: 'pending', interval: 5 })

      // Poll 2: slow_down increases interval by 5s
      const p2 = await pollGitHubDeviceFlow(db, {
        orgId: orgA.id,
        userId: userA.id,
        appId: started.appId,
        flowId: started.flowId,
        fetchFn: mockFetch,
        nowMs: Date.now() + 20_000,
      })
      expect(p2).toEqual({ status: 'pending', interval: 10 })

      // Poll 3: approved -> seals token in oauth_user_connections
      const p3 = await pollGitHubDeviceFlow(db, {
        orgId: orgA.id,
        userId: userA.id,
        appId: started.appId,
        flowId: started.flowId,
        fetchFn: mockFetch,
        nowMs: Date.now() + 40_000,
      })
      expect(p3).toMatchObject({ status: 'connected', appId: started.appId, scope: 'repo read:user' })

      const row = await db.get<{ access_token_ciphertext: string }>(
        `SELECT access_token_ciphertext FROM oauth_user_connections
          WHERE org_id = $1 AND app_id = $2 AND user_id = $3`,
        [orgA.id, started.appId, userA.id],
      )
      expect(row?.access_token_ciphertext).toBeTruthy()
      expect(
        openOAuthUserToken(row!.access_token_ciphertext, orgA.id, started.appId, userA.id, 'access_token'),
      ).toBe('gho_device_flow_token_xyz')
    } finally {
      resetPendingOAuthDeviceFlows()
      await app.close()
      await db.close()
      if (prevReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
      else process.env[ALLOW_REGISTRATION_ENV] = prevReg
      if (prevKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
      else process.env[INSTANCE_SECRET_KEY_ENV] = prevKey
      if (prevAllowPrivate === undefined) delete process.env.MOREHELM_ALLOW_PRIVATE_OAUTH
      else process.env.MOREHELM_ALLOW_PRIVATE_OAUTH = prevAllowPrivate
      if (prevEnvClient === undefined) delete process.env[GITHUB_DEVICE_CLIENT_ID_ENV]
      else process.env[GITHUB_DEVICE_CLIENT_ID_ENV] = prevEnvClient
    }
  })

  it('people starting quick sign-in at once share one GitHub connector', async () => {
    const env = {
      [ALLOW_REGISTRATION_ENV]: 'true',
      [INSTANCE_SECRET_KEY_ENV]: TEST_SECRET_KEY,
      MOREHELM_ALLOW_PRIVATE_OAUTH: '1',
      [GITHUB_DEVICE_CLIENT_ID_ENV]: 'Ov23liTestPublicClientId',
    }
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
    resetRateLimits()
    resetPendingOAuthDeviceFlows()
    const fetchFn: typeof fetch = async () =>
      Response.json({
        device_code: 'dc', user_code: 'ABCD-1234',
        verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5,
      })
    const db = await createTestDb()
    // Hold every "is there one yet?" answer briefly, as a busy database would.
    const get = db.get.bind(db)
    db.get = (async (sql: string, params?: unknown[]) => {
      const row = await get(sql, params)
      if (sql.includes("provider = 'github' AND enabled = 1")) await new Promise((r) => setTimeout(r, 50))
      return row
    }) as typeof db.get
    const app = Fastify()
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerOAuthConnectorRoutes(app, db, { fetchFn, hubOrigin: 'https://hub.example.com' })
    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'owner@example.com', password: 'password1234', name: 'Owner' },
      })
      const session = String(reg.headers['set-cookie']).split(';')[0]!
      const start = () =>
        app.inject({
          method: 'POST',
          url: '/api/oauth-connectors/github/device/quick-start',
          headers: { cookie: session },
          payload: {},
        })
      const results = await Promise.all([start(), start(), start(), start()])
      expect(results.map((r) => r.statusCode)).toEqual([200, 200, 200, 200])
      expect(new Set(results.map((r) => (r.json() as { appId: string }).appId)).size).toBe(1)
    } finally {
      vi.unstubAllEnvs()
      resetPendingOAuthDeviceFlows()
      await app.close()
      await db.close()
    }
  })

  describe('polling GitHub', () => {
    const saved: Record<string, string | undefined> = {}
    const env = { [INSTANCE_SECRET_KEY_ENV]: TEST_SECRET_KEY, MOREHELM_ALLOW_PRIVATE_OAUTH: '1' }
    let db: Db
    beforeEach(async () => {
      for (const [k, v] of Object.entries(env)) {
        saved[k] = process.env[k]
        process.env[k] = v
      }
      resetPendingOAuthDeviceFlows()
      db = await createTestDb()
    })
    afterEach(async () => {
      resetPendingOAuthDeviceFlows()
      for (const k of Object.keys(env)) {
        if (saved[k] === undefined) delete process.env[k]
        else process.env[k] = saved[k]
      }
      await db.close()
    })

    /** Start one sign-in whose token endpoint answers with `answers`, one per poll. */
    async function startFlow(answers: Array<() => Response | Promise<Response>>) {
      const now = new Date().toISOString()
      await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ('org-1', 'Org', 'org', $1)`, [now])
      await db.run(
        `INSERT INTO users (id, email, password_hash, name, created_at) VALUES ('user-1', 'a@example.com', 'x', 'A', $1)`,
        [now],
      )
      await db.run(
        `INSERT INTO oauth_connector_apps
           (id, org_id, slug, name, provider, authorization_url, token_url, client_id,
            client_secret_ciphertext, scopes_json, mcp_url, enabled, created_by, created_at, updated_at)
         VALUES ('app-1', 'org-1', 'github', 'GitHub', 'github', 'https://github.com/login/oauth/authorize',
                 'https://github.com/login/oauth/access_token', 'Ov23liTest', NULL, $1, NULL, 1, 'user-1', $2, $2)`,
        [serializeOAuthAppStoredConfig({ scopes: ['repo'] }), now],
      )
      const row = (await db.get<OAuthConnectorAppRow>(`SELECT * FROM oauth_connector_apps WHERE id = 'app-1'`))!
      let polls = 0
      const fetchFn: typeof fetch = async (input) => {
        if (String(input).endsWith('/login/device/code')) {
          return Response.json({
            device_code: 'dc', user_code: 'ABCD-1234',
            verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5,
          })
        }
        return answers[Math.min(polls++, answers.length - 1)]!()
      }
      const { flowId } = await startGitHubDeviceFlow({ app: row, userId: 'user-1', fetchFn })
      const t0 = Date.now()
      return {
        polls: () => polls,
        poll: (afterSec: number) =>
          pollGitHubDeviceFlow(db, {
            orgId: 'org-1', userId: 'user-1', appId: 'app-1', flowId, fetchFn, nowMs: t0 + afterSec * 1000,
          }),
      }
    }

    const approved = () => Response.json({ access_token: 'gho_ok', token_type: 'bearer', scope: 'repo' })

    it.each([
      ['a 503 page', () => new Response('<html>unavailable</html>', { status: 503 })],
      ['a 502 with JSON', () => Response.json({ message: 'bad gateway' }, { status: 502 })],
      ['a 429', () => Response.json({ message: 'slow' }, { status: 429 })],
      ['a dropped connection', () => Promise.reject(new TypeError('fetch failed'))],
    ])('keeps the sign-in code alive through %s', async (_name, failure) => {
      const flow = await startFlow([failure, approved])
      await expect(flow.poll(10)).resolves.toMatchObject({ status: 'pending' })
      await expect(flow.poll(60)).resolves.toMatchObject({ status: 'connected' })
    })

    it('still ends the sign-in on a definite refusal', async () => {
      const flow = await startFlow([() => Response.json({ error: 'incorrect_client_credentials' })])
      await expect(flow.poll(10)).rejects.toThrow(/incorrect_client_credentials/)
      await expect(flow.poll(60)).rejects.toThrow(/start again/)
    })

    it('asks GitHub once when two polls overlap', async () => {
      const flow = await startFlow([approved, () => Response.json({ error: 'bad_verification_code' })])
      const results = await Promise.all([flow.poll(10), flow.poll(10)])
      expect(results.map((r) => r.status).sort()).toEqual(['connected', 'pending'])
      expect(flow.polls()).toBe(1)
    })
  })
})
