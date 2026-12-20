/**
 * Focused regression tests for High/Medium security audit remediations:
 * - Normalized private/credential field stripping in assistant bundles
 * - Activepieces probe origin re-verification & broadened secret query param rejection
 * - Activepieces fail-closed classifier compound tokens & expanded write verbs
 * - MCP import URL fragment stripping & inline URL redaction in CLI args
 * - Context inspector token/delta recomputation for non-creators
 */
import { describe, expect, it } from 'vitest'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import {
  classifyActivepiecesTool,
  exportAssistantBundle,
  parseMcpServersJson,
  parseMcpbManifest,
  previewAssistantImport,
} from '@overseeker/shared'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import { createSession, hashPassword, SESSION_COOKIE } from '../src/auth.js'
import { registerActivepiecesRoutes } from '../src/routes/activepieces.js'
import { registerContextInspectorRoutes } from '../src/routes/context-inspector.js'
import { registerConversationRoutes } from '../src/routes/conversations.js'
import { saveContextSnapshot } from '../src/context-blocks.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { createTestDb } from './helpers/db.js'

const TEST_SECRET_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

describe('assistants normalized private field stripping', () => {
  it('strips case/separator variants and secret-patterned keys while preserving safe fields', () => {
    const bundle = {
      version: 1,
      name: 'Ops Helper',
      instructions: 'Be helpful.',
      tags: ['ops'],
      customMeta: { sortKey: 'alpha', primaryKey: 'id', environment: 'prod', author: 'team' },
      OWNER_USER_ID: 'u-1',
      device_id: 'd-1',
      Credentials: { nested: true },
      Token: 'tok',
      api_key: 'sk-1',
      'X-API-KEY': 'sk-2',
      openai_api_key: 'sk-3',
      webhookSecret: 'whsec-1',
      Headers: { Authorization: 'Bearer xyz' },
      ENV: { FOO: 'bar' },
      db_password: 'pw',
      passwd: 'pw2',
      auth: 'basic',
      private_key: 'pk',
      access_token: 'at',
      refreshToken: 'rt',
      client_secret: 'cs',
      bearer: 'b',
      signing_key: 'sigk',
      mcpServers: [
        {
          name: 'srv',
          type: 'remote' as const,
          url: 'https://example.com/mcp',
          service_token: 'secret-tok',
          auth_header: 'Bearer secret',
          tools: ['list_items'],
        },
      ],
    }

    const exported = exportAssistantBundle(bundle)
    for (const secretKey of [
      'OWNER_USER_ID',
      'device_id',
      'Credentials',
      'Token',
      'api_key',
      'X-API-KEY',
      'openai_api_key',
      'webhookSecret',
      'Headers',
      'ENV',
      'db_password',
      'passwd',
      'auth',
      'private_key',
      'access_token',
      'refreshToken',
      'client_secret',
      'bearer',
      'signing_key',
    ]) {
      expect(exported).not.toHaveProperty(secretKey)
    }
    expect(exported.mcpServers?.[0]).not.toHaveProperty('service_token')
    expect(exported.customMeta).toEqual({
      sortKey: 'alpha',
      primaryKey: 'id',
      environment: 'prod',
      author: 'team',
    })
    expect(exported.tags).toEqual(['ops'])

    const preview = previewAssistantImport(JSON.stringify(bundle))
    expect(preview.ok).toBe(true)
    expect(preview.strippedPrivateFields).toContain('OWNER_USER_ID')
    expect(preview.strippedPrivateFields).toContain('openai_api_key')
    expect(preview.strippedPrivateFields).toContain('mcpServers[0].service_token')
    expect(preview.bundle?.customMeta).toEqual(bundle.customMeta)
  })
})

describe('activepieces classifier expansion', () => {
  it('fails closed on expanded compound tokens and mutating verbs/descriptions', () => {
    for (const name of [
      'get_then_delete',
      'list_or_create',
      'read_also_notify',
      'get_after_sync',
      'fetch_before_close',
      'view_plus_export',
      'marked_as_read',
      'updated_record',
      'deleted_items',
      'sent_messages',
      'upsert_contact',
      'restore_backup',
      'rotate_credentials',
      'regenerate_link',
      'reopen_issue',
      'lock_document',
      'unlock_account',
      'subscribe_webhook',
      'unsubscribe_user',
      'deploy_service',
      'rollback_release',
      'enable_feature',
      'activate_user',
      'deactivate_user',
      'assign_owner',
      'resolve_ticket',
      'save_draft',
      'apply_patch',
      'attach_file',
      'detach_volume',
      'install_package',
      'uninstall_plugin',
      'flag_message',
      'tag_contact',
      'invoke_function',
      'exec_command',
      'commit_changes',
      'push_branch',
      'fork_repo',
      'clone_repo',
    ]) {
      expect(classifyActivepiecesTool(name), name).toBe('write')
    }

    expect(classifyActivepiecesTool('get_item', 'Restores the archived item')).toBe('write')
    expect(classifyActivepiecesTool('list_jobs', 'Deploys pending jobs when invoked')).toBe('write')
    expect(classifyActivepiecesTool('read_email', 'Marks the email as read')).toBe('write')
    expect(classifyActivepiecesTool('fetch_data', 'Rotates keys automatically')).toBe('write')
    expect(classifyActivepiecesTool('outlook_list_emails', 'List recent emails')).toBe('read')
  })
})

describe('activepieces route origin re-verification & query param hardening', () => {
  it('rejects secret query params on baseUrl/mcpUrl and refuses probe on origin mismatch before decrypting', async () => {
    const prevReg = process.env[ALLOW_REGISTRATION_ENV]
    const prevKey = process.env[INSTANCE_SECRET_KEY_ENV]
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_SECRET_KEY
    resetRateLimits()
    const db = await createTestDb()

    let fetchCalled = false
    const app = Fastify()
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerActivepiecesRoutes(app, db, {
      fetchFn: async () => {
        fetchCalled = true
        return new Response('{}', { status: 200 })
      },
    })
    await app.ready()

    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'ap-sec@example.com', password: 'password123456', name: 'Owner' },
      })
      const ownerCookie = cookieOf(reg)

      // Broadened query param checks on baseUrl
      for (const badBase of [
        'http://127.0.0.1:8080?auth=123',
        'http://127.0.0.1:8080?x-api-key=abc',
        'http://127.0.0.1:8080?client_secret=xyz',
        'http://127.0.0.1:8080?JWT=aaa',
        'http://127.0.0.1:8080?access-token=bbb',
      ]) {
        const res = await app.inject({
          method: 'PUT',
          url: '/api/activepieces/config',
          headers: { cookie: ownerCookie, 'content-type': 'application/json' },
          payload: { enabled: true, baseUrl: badBase },
        })
        expect(res.statusCode, badBase).toBe(400)
      }

      // Enable with origin A
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: '/api/activepieces/config',
            headers: { cookie: ownerCookie, 'content-type': 'application/json' },
            payload: { enabled: true, baseUrl: 'http://127.0.0.1:8080' },
          })
        ).statusCode,
      ).toBe(200)

      // Broadened query param checks on mcpUrl
      for (const badMcp of [
        'http://127.0.0.1:8080/mcp?authorization=bearer',
        'http://127.0.0.1:8080/mcp?password=pw',
        'http://127.0.0.1:8080/mcp?passwd=pw',
        'http://127.0.0.1:8080/mcp?pwd=pw',
        'http://127.0.0.1:8080/mcp?credential=c',
        'http://127.0.0.1:8080/mcp?bearer=b',
        'http://127.0.0.1:8080/mcp?api-key=k',
        'http://127.0.0.1:8080/mcp?refresh_token=rt',
        'http://127.0.0.1:8080/mcp?id_token=id',
        'http://127.0.0.1:8080/mcp?auth_token=at',
        'http://127.0.0.1:8080/mcp?session=s',
        'http://127.0.0.1:8080/mcp?pat=p',
      ]) {
        const res = await app.inject({
          method: 'PUT',
          url: '/api/activepieces/connection',
          headers: { cookie: ownerCookie, 'content-type': 'application/json' },
          payload: { mcpUrl: badMcp },
        })
        expect(res.statusCode, badMcp).toBe(400)
      }

      // Save valid connection pointing to origin A with a token
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: '/api/activepieces/connection',
            headers: { cookie: ownerCookie, 'content-type': 'application/json' },
            payload: { mcpUrl: 'http://127.0.0.1:8080/api/v1/mcp/test', token: 'ap-tok' },
          })
        ).statusCode,
      ).toBe(200)

      // Admin later changes org baseUrl to origin B
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: '/api/activepieces/config',
            headers: { cookie: ownerCookie, 'content-type': 'application/json' },
            payload: { enabled: true, baseUrl: 'http://127.0.0.1:9090' },
          })
        ).statusCode,
      ).toBe(200)

      // Even if INSTANCE_SECRET_KEY is removed, probe must return 400 on origin mismatch BEFORE decrypting!
      delete process.env[INSTANCE_SECRET_KEY_ENV]
      const probeMismatch = await app.inject({
        method: 'POST',
        url: '/api/activepieces/connection/probe',
        headers: { cookie: ownerCookie },
      })
      expect(probeMismatch.statusCode).toBe(400)
      expect(fetchCalled).toBe(false)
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

describe('mcp-import URL fragment & inline arg URL redaction', () => {
  it('strips URL fragments with secret-redacted warning and redacts inline URLs in args', () => {
    const res = parseMcpServersJson(
      JSON.stringify({
        mcpServers: {
          remoteFrag: {
            url: 'https://mcp.example.com/sse#access_token=supersecret',
          },
          localArgs: {
            command: 'node',
            args: [
              'server.js',
              'https://user:pass@api.example.com/v1/hook?token=abc#frag',
              '--endpoint=https://hooks.example.com/in?key=xyz',
              'https://clean.example.com/api',
            ],
          },
        },
      }),
    )

    const serialized = JSON.stringify(res)
    expect(serialized).not.toContain('supersecret')
    expect(serialized).not.toContain('user:pass')
    expect(serialized).not.toContain('token=abc')
    expect(serialized).not.toContain('#frag')
    expect(serialized).not.toContain('key=xyz')

    const remote = res.entries.find((e) => e.name === 'remoteFrag')!
    expect(remote.url).toBe('https://mcp.example.com/sse')
    expect(remote.warnings.some((w) => w.code === 'secret-redacted')).toBe(true)

    const local = res.entries.find((e) => e.name === 'localArgs')!
    expect(local.warnings.some((w) => w.code === 'secret-redacted')).toBe(true)
    expect(local.args?.[1]).toBe('https://[REDACTED]@api.example.com/v1/hook')
    expect(local.args?.[2]).toBe('--endpoint=https://hooks.example.com/in')
    expect(local.args?.[3]).toBe('https://clean.example.com/api')

    const mcpb = parseMcpbManifest(
      JSON.stringify({
        name: 'url-bundle',
        version: '1.0.0',
        server: {
          type: 'node',
          entry_point: 'index.js',
          mcp_config: {
            command: 'node',
            args: ['index.js', 'https://u:p@svc.example.com/mcp?sig=123#hash'],
          },
        },
      }),
    )
    expect(JSON.stringify(mcpb)).not.toContain('u:p')
    expect(JSON.stringify(mcpb)).not.toContain('sig=123')
    expect(JSON.stringify(mcpb)).not.toContain('#hash')
    expect(mcpb.entries[0]?.warnings.some((w) => w.code === 'secret-redacted')).toBe(true)
  })
})

describe('context inspector non-creator token/delta sanitization', () => {
  it('recomputes totalEstimatedTokens and totalDeltaTokens without hidden steering-note', async () => {
    const prevReg = process.env[ALLOW_REGISTRATION_ENV]
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    resetRateLimits()
    const db = await createTestDb()
    const app = Fastify()
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerConversationRoutes(app, db)
    registerContextInspectorRoutes(app, db)
    await app.ready()

    try {
      const ownerReg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'ci-owner@example.com', password: 'password123456', name: 'Owner' },
      })
      const ownerCookie = cookieOf(ownerReg)
      const ownerJsonBody = ownerReg.json() as { org: { id: string }; user: { id: string } }
      const orgId = ownerJsonBody.org.id
      const ownerId = ownerJsonBody.user.id

      const now = new Date().toISOString()
      const viewerId = 'usr_ci_viewer'
      await db.run(
        `INSERT INTO users (id, email, name, password_hash, created_at)
         VALUES ($1, 'ci-viewer@example.com', 'Viewer', $2, $3)`,
        [viewerId, await hashPassword('password123456'), now],
      )
      await db.run(
        `INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, 'member')`,
        [orgId, viewerId],
      )
      const viewerToken = await createSession(db, viewerId)
      const viewerCookie = `${SESSION_COOKIE}=${viewerToken}`

      const deviceId = 'dev_ci_test'
      const convId = 'conv_ci_test'
      await db.run(
        `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, requestable, created_at)
         VALUES ($1, $2, $3, 'Owner Mac', 'paired', 'online', '[]', 0, $4)`,
        [deviceId, orgId, ownerId, now],
      )
      await db.run(
        `INSERT INTO conversations
           (id, org_id, device_id, user_id, title, harness, steering_note, steering_note_budget_tokens, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'Shared Conv', 'opencode', 'Secret steering', 250, $5, $5)`,
        [convId, orgId, deviceId, ownerId, now],
      )
      await db.run(
        `INSERT INTO conversation_shares (conversation_id, org_id, shared_with_user_id, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [convId, orgId, viewerId, ownerId, now],
      )

      await saveContextSnapshot(db, {
        orgId,
        conversationId: convId,
        runId: null,
        model: 'test-model',
        promptBudgetTokens: null,
        totalEstimatedTokens: 100,
        blocks: [
          {
            id: 'user-message',
            label: 'Message',
            kind: 'message',
            placement: 'body',
            order: 10,
            status: 'included',
            chars: 400,
            estimatedTokens: 100,
            originalEstimatedTokens: 100,
            tokenSource: 'estimate',
          },
        ],
        dropped: [],
      })

      await new Promise((resolve) => setTimeout(resolve, 5))

      await saveContextSnapshot(db, {
        orgId,
        conversationId: convId,
        runId: null,
        model: 'test-model',
        promptBudgetTokens: null,
        totalEstimatedTokens: 170,
        blocks: [
          {
            id: 'user-message',
            label: 'Message',
            kind: 'message',
            placement: 'body',
            order: 10,
            status: 'included',
            chars: 480,
            estimatedTokens: 120,
            originalEstimatedTokens: 120,
            tokenSource: 'estimate',
          },
          {
            id: 'steering-note',
            label: 'Steering note',
            kind: 'steering',
            placement: 'end',
            order: 10,
            status: 'included',
            chars: 200,
            estimatedTokens: 50,
            originalEstimatedTokens: 50,
            tokenSource: 'estimate',
          },
        ],
        dropped: [],
      })

      const ownerInspect = await app.inject({
        method: 'GET',
        url: `/api/conversations/${convId}/context/inspector`,
        headers: { cookie: ownerCookie },
      })
      expect(ownerInspect.statusCode).toBe(200)
      const ownerJson = ownerInspect.json() as {
        latest: { totalEstimatedTokens: number; blocks: { id: string }[] }
        diff: { totalDeltaTokens: number; items: { id: string }[] }
      }
      expect(ownerJson.latest.totalEstimatedTokens).toBe(170)
      expect(ownerJson.diff.totalDeltaTokens).toBe(70)

      const viewerInspect = await app.inject({
        method: 'GET',
        url: `/api/conversations/${convId}/context/inspector`,
        headers: { cookie: viewerCookie },
      })
      expect(viewerInspect.statusCode).toBe(200)
      const viewerJson = viewerInspect.json() as {
        latest: { totalEstimatedTokens: number; blocks: { id: string }[] }
        diff: { totalDeltaTokens: number; items: { id: string }[] }
      }
      expect(viewerJson.latest.blocks.some((b) => b.id === 'steering-note')).toBe(false)
      expect(viewerJson.latest.totalEstimatedTokens).toBe(120)
      expect(viewerJson.diff.items.some((i) => i.id === 'steering-note')).toBe(false)
      expect(viewerJson.diff.totalDeltaTokens).toBe(20)
    } finally {
      await app.close()
      await db.close()
      if (prevReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
      else process.env[ALLOW_REGISTRATION_ENV] = prevReg
    }
  })
})
