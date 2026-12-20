/**
 * Wave 2 security tests for Activepieces (#91, #92) and MCP import (#102).
 */
import { describe, expect, it } from 'vitest'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import {
  classifyActivepiecesTool,
  parseMcpServersJson,
  parseMcpbManifest,
} from '@overseeker/shared'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import { registerActivepiecesRoutes } from '../src/routes/activepieces.js'
import { resetRateLimits } from '../src/rate-limit.js'
import {
  INSTANCE_SECRET_KEY_ENV,
  SECRET_CIPHERTEXT_VERSION_AAD,
  encryptInstanceSecret,
  resolveInstanceSecretKey,
  sealedSecretVersion,
} from '../src/settings.js'
import { createTestDb } from './helpers/db.js'

const TEST_SECRET_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

describe('#91 classifyActivepiecesTool hardening', () => {
  it('splits camelCase tokens accurately', () => {
    expect(classifyActivepiecesTool('getUser')).toBe('read')
    expect(classifyActivepiecesTool('outlookListEmails')).toBe('read')
    expect(classifyActivepiecesTool('HTTPGetFile')).toBe('read')
    expect(classifyActivepiecesTool('getAndMarkAsRead')).toBe('write')
    expect(classifyActivepiecesTool('sendEmail')).toBe('write')
    expect(classifyActivepiecesTool('trashMessage')).toBe('write')
    expect(classifyActivepiecesTool('markAsRead')).toBe('write')
  })

  it('fails closed on compound and mutating verbs', () => {
    const writeTools = [
      'get_and_export',
      'list_and_mark',
      'mark_email_read',
      'trash_message',
      'replace_row',
      'truncate_table',
      'merge_contacts',
      'grant_access',
      'outlook_archive_email',
      'sharepoint_move_file',
      'sharepoint_copy_file',
      'teams_share_channel',
      'revoke_session',
      'get_and_update',
      'find_and_delete',
    ]
    for (const name of writeTools) {
      expect(classifyActivepiecesTool(name), name).toBe('write')
    }
  })

  it('classifies against the full description beyond 280 characters', () => {
    const longDesc = `${'Reads mailbox metadata carefully. '.repeat(12)}Then deletes the original message.`
    expect(longDesc.length).toBeGreaterThan(280)
    expect(classifyActivepiecesTool('outlook_get_message', longDesc)).toBe('write')
  })
})

describe('#92 Activepieces routes hardening', () => {
  it('enforces baseUrl origin match, rejects token query params, uses AAD sealing, and fails closed on bad ciphertext', async () => {
    const prevReg = process.env[ALLOW_REGISTRATION_ENV]
    const prevKey = process.env[INSTANCE_SECRET_KEY_ENV]
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_SECRET_KEY
    resetRateLimits()
    const db = await createTestDb()

    let fetchCalls = 0
    const fakeFetch: typeof fetch = async () => {
      fetchCalls += 1
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { tools: [{ name: 'outlook_list_emails', description: 'List emails' }] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }

    const app = Fastify()
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerActivepiecesRoutes(app, db, { fetchFn: fakeFetch })
    await app.ready()

    try {
      const ownerReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'w2-owner@example.com', password: 'password123456', name: 'Owner' },
      })
      const ownerCookie = cookieOf(ownerReg)
      const ownerBody = ownerReg.json() as { user: { id: string }; org: { id: string } }

      // Enable with origin http://127.0.0.1:8080
      const cfg = await app.inject({
        method: 'PUT',
        url: '/api/activepieces/config',
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        payload: { enabled: true, baseUrl: 'http://127.0.0.1:8080' },
      })
      expect(cfg.statusCode).toBe(200)

      // Origin mismatch -> 400 (host, port, scheme)
      for (const badOrigin of [
        'http://127.0.0.1:9090/api/v1/mcp/u',
        'https://127.0.0.1:8080/api/v1/mcp/u',
        'http://other.example:8080/api/v1/mcp/u',
      ]) {
        const res = await app.inject({
          method: 'PUT',
          url: '/api/activepieces/connection',
          headers: { cookie: ownerCookie, 'content-type': 'application/json' },
          payload: { mcpUrl: badOrigin },
        })
        expect(res.statusCode, badOrigin).toBe(400)
      }

      // Token-shaped query params -> 400 (case-insensitive)
      for (const param of ['token', 'key', 'secret', 'api_key', 'apikey', 'access_token', 'sig', 'signature', 'API_KEY']) {
        const res = await app.inject({
          method: 'PUT',
          url: '/api/activepieces/connection',
          headers: { cookie: ownerCookie, 'content-type': 'application/json' },
          payload: { mcpUrl: `http://127.0.0.1:8080/api/v1/mcp/u?${param}=leak` },
        })
        expect(res.statusCode, param).toBe(400)
      }

      // Matching origin saves token sealed with v2 AAD
      const saveOk = await app.inject({
        method: 'PUT',
        url: '/api/activepieces/connection',
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        payload: { mcpUrl: 'http://127.0.0.1:8080/api/v1/mcp/u', token: 'ap-aad-secret' },
      })
      expect(saveOk.statusCode).toBe(200)
      const row = await db.get<{ token_ciphertext: string }>(
        `SELECT token_ciphertext FROM user_activepieces_connections WHERE org_id = $1 AND user_id = $2`,
        [ownerBody.org.id, ownerBody.user.id],
      )
      expect(sealedSecretVersion(row!.token_ciphertext)).toBe(SECRET_CIPHERTEXT_VERSION_AAD)

      // Probe succeeds with AAD-bound token
      const probeOk = await app.inject({
        method: 'POST',
        url: '/api/activepieces/connection/probe',
        headers: { cookie: ownerCookie },
      })
      expect(probeOk.statusCode).toBe(200)
      expect(fetchCalls).toBe(1)

      // Wrong-AAD ciphertext (sealed for a different user) fails closed (409) without calling fetch
      const key = resolveInstanceSecretKey(process.env)!
      const wrongAadCiphertext = encryptInstanceSecret(
        'stolen-token',
        key,
        `activepieces:${ownerBody.org.id}:other-user`,
      )
      await db.run(
        `UPDATE user_activepieces_connections SET token_ciphertext = $1 WHERE org_id = $2 AND user_id = $3`,
        [wrongAadCiphertext, ownerBody.org.id, ownerBody.user.id],
      )
      const probeWrongAad = await app.inject({
        method: 'POST',
        url: '/api/activepieces/connection/probe',
        headers: { cookie: ownerCookie },
      })
      expect(probeWrongAad.statusCode).toBe(409)
      expect(fetchCalls).toBe(1)

      // Legacy v1 (unbound) ciphertext still decrypts cleanly
      const legacyCiphertext = encryptInstanceSecret('legacy-token', key)
      await db.run(
        `UPDATE user_activepieces_connections SET token_ciphertext = $1 WHERE org_id = $2 AND user_id = $3`,
        [legacyCiphertext, ownerBody.org.id, ownerBody.user.id],
      )
      const probeLegacy = await app.inject({
        method: 'POST',
        url: '/api/activepieces/connection/probe',
        headers: { cookie: ownerCookie },
      })
      expect(probeLegacy.statusCode).toBe(200)
      expect(fetchCalls).toBe(2)

      // Corrupted ciphertext fails closed (409) without calling fetch
      await db.run(
        `UPDATE user_activepieces_connections SET token_ciphertext = $1 WHERE org_id = $2 AND user_id = $3`,
        ['corrupted-ciphertext', ownerBody.org.id, ownerBody.user.id],
      )
      const probeBad = await app.inject({
        method: 'POST',
        url: '/api/activepieces/connection/probe',
        headers: { cookie: ownerCookie },
      })
      expect(probeBad.statusCode).toBe(409)
      expect(fetchCalls).toBe(2)

      // When org baseUrl is unset, unpinned member URLs enforce public SSRF
      // policy (blocking loopback/private targets while permitting public origins).
      await app.inject({
        method: 'PUT',
        url: '/api/activepieces/config',
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        payload: { enabled: true, baseUrl: null },
      })
      const saveLoopbackBlocked = await app.inject({
        method: 'PUT',
        url: '/api/activepieces/connection',
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        payload: { mcpUrl: 'http://127.0.0.1:9090/api/v1/mcp/u' },
      })
      expect(saveLoopbackBlocked.statusCode).toBe(400)
      const savePublicAllowed = await app.inject({
        method: 'PUT',
        url: '/api/activepieces/connection',
        headers: { cookie: ownerCookie, 'content-type': 'application/json' },
        payload: { mcpUrl: 'https://93.184.216.34/api/v1/mcp/u' },
      })
      expect(savePublicAllowed.statusCode).toBe(200)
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

describe('#102 mcp-import preview hardening', () => {
  it('redacts secret-looking args and strips query strings from remote URLs', () => {
    const res = parseMcpServersJson(
      JSON.stringify({
        mcpServers: {
          localTool: {
            command: 'node',
            args: [
              'server.js',
              '--port',
              '8080',
              '--api-key=sk-live-secret-1',
              '--token',
              'tok-live-secret-2',
              '--secret',
              'sec-live-3',
              '--password=pw-live-4',
              '--auth',
              'auth-live-5',
              'api_key=raw-live-6',
            ],
          },
          remoteTool: {
            url: 'https://docs.example.com/mcp?token=url-secret-7&foo=bar',
          },
        },
      }),
    )
    const serialized = JSON.stringify(res)
    for (const secret of [
      'sk-live-secret-1',
      'tok-live-secret-2',
      'sec-live-3',
      'pw-live-4',
      'auth-live-5',
      'raw-live-6',
      'url-secret-7',
    ]) {
      expect(serialized).not.toContain(secret)
    }
    const local = res.entries.find((e) => e.name === 'localTool')!
    expect(local.args).toEqual([
      'server.js',
      '--port',
      '8080',
      '--api-key=[REDACTED]',
      '--token',
      '[REDACTED]',
      '--secret',
      '[REDACTED]',
      '--password=[REDACTED]',
      '--auth',
      '[REDACTED]',
      'api_key=[REDACTED]',
    ])
    expect(local.warnings.some((w) => w.code === 'secret-redacted')).toBe(true)

    const remote = res.entries.find((e) => e.name === 'remoteTool')!
    expect(remote.url).toBe('https://docs.example.com/mcp')
    expect(remote.warnings.some((w) => w.code === 'secret-redacted')).toBe(true)
  })

  it('warns on shell/interpreter commands and entry_point mismatches in .mcpb manifests', () => {
    for (const shellCmd of ['sh', 'bash', '/bin/zsh', 'cmd.exe', 'powershell', 'pwsh']) {
      const res = parseMcpbManifest(
        JSON.stringify({
          name: 'shell-bundle',
          version: '1.0.0',
          server: {
            type: 'binary',
            entry_point: 'bin/server',
            mcp_config: { command: shellCmd, args: ['-c', 'echo hi'] },
          },
        }),
      )
      const msgs = res.entries[0]!.warnings.map((w) => w.message).join(' | ')
      expect(msgs, shellCmd).toMatch(/shell\/interpreter/i)
      expect(msgs, shellCmd).toMatch(/does not reference the validated entry_point/i)
    }

    // Valid node command referencing entry_point should NOT emit shell or mismatch warnings
    const clean = parseMcpbManifest(
      JSON.stringify({
        name: 'clean-bundle',
        version: '1.0.0',
        server: {
          type: 'node',
          entry_point: 'dist/index.js',
          mcp_config: { command: 'node', args: ['dist/index.js', '--token', 'mcpb-arg-secret'] },
        },
      }),
    )
    const cleanMsgs = clean.entries[0]!.warnings.map((w) => w.message).join(' | ')
    expect(cleanMsgs).not.toMatch(/shell\/interpreter/i)
    expect(cleanMsgs).not.toMatch(/does not reference the validated entry_point/i)
    expect(JSON.stringify(clean)).not.toContain('mcpb-arg-secret')
    expect(clean.entries[0]!.args).toEqual(['dist/index.js', '--token', '[REDACTED]'])
  })
})
