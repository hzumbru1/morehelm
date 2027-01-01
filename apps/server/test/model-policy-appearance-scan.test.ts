/**
 * Tests covering:
 * - Org model blocklist (`blockedModels`) & `<provider>/*` wildcards (shared helper + API enforcement + picker filtering)
 * - Account-synced display preferences (`PUT /api/account/appearance` + `GET /api/auth/me`)
 * - Remote Open Terminal loopback model-server scanning (Windows `curl.exe` + Basalt `:8080`)
 */
import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'
import {
  filterDeviceProvidersByPolicy,
  firstConcreteAllowedModel,
  isModelAllowedByPolicy,
  matchesModelPattern,
} from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { scanOpenTerminalLoopbackServers } from '../src/device/remote-scan.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { registerLocalProviderRoutes } from '../src/routes/local-providers.js'
import { resetRateLimits } from '../src/rate-limit.js'

function cookieHeader(setCookie: string | string[] | undefined): string {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : []
  return list.map((c) => c.split(';')[0]!).join('; ')
}

describe('shared model policy matching', () => {
  it('supports exact IDs, provider/* wildcards, and blocklist precedence', () => {
    expect(matchesModelPattern('opencode/gpt-5-nano', 'opencode/*')).toBe(true)
    expect(matchesModelPattern('opencode-other/m1', 'opencode/*')).toBe(false)
    expect(matchesModelPattern('anthropic/claude-sonnet-4', 'anthropic/claude-sonnet-4')).toBe(true)

    const blockFree = { allowedModels: null, blockedModels: ['opencode/*'] }
    expect(isModelAllowedByPolicy('opencode/gpt-5-nano', blockFree)).toBe(false)
    expect(isModelAllowedByPolicy('anthropic/claude-sonnet-4', blockFree)).toBe(true)

    // Blocklist wins over allowlist wildcard.
    const allowAnthropicExceptHaiku = {
      allowedModels: ['anthropic/*'],
      blockedModels: ['anthropic/claude-haiku'],
    }
    expect(isModelAllowedByPolicy('anthropic/claude-sonnet-4', allowAnthropicExceptHaiku)).toBe(true)
    expect(isModelAllowedByPolicy('anthropic/claude-haiku', allowAnthropicExceptHaiku)).toBe(false)
    expect(isModelAllowedByPolicy('openai/gpt-5', allowAnthropicExceptHaiku)).toBe(false)
    expect(firstConcreteAllowedModel(allowAnthropicExceptHaiku)).toBeNull()
    expect(
      firstConcreteAllowedModel({
        allowedModels: ['opencode/*', 'anthropic/claude-sonnet-4'],
        blockedModels: ['opencode/*'],
      }),
    ).toBe('anthropic/claude-sonnet-4')
  })

  it('filters discovered provider catalogs cleanly', () => {
    const filtered = filterDeviceProvidersByPolicy(
      [
        {
          id: 'opencode',
          name: 'OpenCode',
          available: true,
          models: [{ id: 'opencode/gpt-5-nano', name: 'GPT-5 Nano' }],
        },
        {
          id: 'anthropic',
          name: 'Anthropic',
          available: true,
          models: [
            { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
            { id: 'anthropic/claude-haiku', name: 'Claude Haiku' },
          ],
        },
      ],
      { blockedModels: ['opencode/*', 'anthropic/claude-haiku'] },
    )
    expect(filtered.map((p) => p.id)).toEqual(['anthropic'])
    expect(filtered[0]!.models.map((m) => m.id)).toEqual(['anthropic/claude-sonnet-4'])
  })
})

describe('governance blockedModels, account appearance sync, and remote Basalt scan', () => {
  it('enforces blockedModels across governance, default-model, conversations, and syncs account appearance', async () => {
    const prevReg = process.env[ALLOW_REGISTRATION_ENV]
    process.env[ALLOW_REGISTRATION_ENV] = '1'
    resetRateLimits()
    const db = await createTestDb()
    const app = await buildApp(db)
    const scanApp = Fastify()
    registerLocalProviderRoutes(scanApp, db, {
      scanModelServers: async (kinds, _t, _p, _extra, opts) => ({
        targetsChecked: [...(kinds ?? ['ollama', 'lmstudio', 'vllm', 'unsloth'])],
        hostsChecked: opts?.includeHubLoopback === false ? 0 : 1,
        servers:
          opts?.includeHubLoopback === false
            ? []
            : [
                {
                  kind: 'unsloth',
                  provider: 'unsloth',
                  label: 'Unsloth Studio',
                  port: 8888,
                  baseUrl: 'http://127.0.0.1:8888',
                  models: [],
                  source: 'loopback',
                  hostLabel: 'This hub',
                },
              ],
      }),
      scanRemoteDeviceLoopback: async (_cfg, deviceName) => [
        {
          kind: 'custom',
          provider: 'basalt',
          label: 'Basalt',
          port: 8080,
          baseUrl: 'http://127.0.0.1:8080',
          models: [{ id: 'basalt/qwen4', name: 'Qwen4-35B.basalt' }],
          source: 'device-loopback',
          hostLabel: `On ${deviceName}`,
        },
      ],
      discoverNetworkHosts: async () => [],
    })

    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'owner@example.com',
          password: 'correct-horse-battery-staple',
          name: 'Owner',
        },
      })
      expect(reg.statusCode).toBe(200)
      const cookie = cookieHeader(reg.headers['set-cookie'])

      // 1. Account-synced appearance: reject invalid values, persist valid oled + hex, return on /api/auth/me.
      const badTheme = await app.inject({
        method: 'PUT',
        url: '/api/account/appearance',
        headers: { cookie },
        payload: { themeMode: 'neon', accentColor: 'sage' },
      })
      expect(badTheme.statusCode).toBe(400)

      const badHex = await app.inject({
        method: 'PUT',
        url: '/api/account/appearance',
        headers: { cookie },
        payload: { themeMode: 'oled', accentColor: 'javascript:alert(1)' },
      })
      expect(badHex.statusCode).toBe(400)

      const savedTheme = await app.inject({
        method: 'PUT',
        url: '/api/account/appearance',
        headers: { cookie },
        payload: { themeMode: 'oled', accentColor: '#3f8f5a' },
      })
      expect(savedTheme.statusCode).toBe(200)

      const me = await app.inject({
        method: 'GET',
        url: '/api/auth/me',
        headers: { cookie },
      })
      expect(me.statusCode).toBe(200)
      expect((me.json() as { appearance?: unknown }).appearance).toEqual({
        themeMode: 'oled',
        accentColor: '#3f8f5a',
      })

      // 2. Governance blockedModels: block opencode/* and verify enforcement on default-model & conversations.
      const govSave = await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers: { cookie },
        payload: { blockedModels: ['opencode/*'] },
      })
      expect(govSave.statusCode).toBe(200)
      expect((govSave.json() as { blockedModels: string[] | null }).blockedModels).toEqual([
        'opencode/*',
      ])

      const badDefault = await app.inject({
        method: 'PUT',
        url: '/api/default-model',
        headers: { cookie },
        payload: { model: 'opencode/gpt-5-nano' },
      })
      expect(badDefault.statusCode).toBe(403)

      const goodDefault = await app.inject({
        method: 'PUT',
        url: '/api/default-model',
        headers: { cookie },
        payload: { model: 'anthropic/claude-sonnet-4' },
      })
      expect(goodDefault.statusCode).toBe(200)
      expect((goodDefault.json() as { blockedModels?: string[] | null }).blockedModels).toEqual([
        'opencode/*',
      ])

      // 3. Remote Open Terminal scan probes the laptop's own loopback (Basalt :8080) and skips hub loopback.
      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie },
        payload: {
          name: 'YOGA92IN11626',
          kind: 'open-terminal',
          baseUrl: 'http://100.64.0.9:18080',
        },
      })
      expect(devRes.statusCode).toBe(200)
      const remoteDeviceId = (devRes.json() as { id: string }).id

      const blockedConvo = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie },
        payload: {
          deviceId: remoteDeviceId,
          harness: 'opencode',
          model: 'opencode/gpt-5-nano',
          title: 'Should fail',
        },
      })
      expect(blockedConvo.statusCode).toBe(403)

      const scanRes = await scanApp.inject({
        method: 'POST',
        url: `/api/devices/${remoteDeviceId}/local-providers/scan`,
        headers: { cookie },
        payload: {},
      })
      expect(scanRes.statusCode).toBe(200)
      const scanBody = scanRes.json() as {
        servers: Array<{ provider: string; kind: string; baseUrl: string; hostLabel?: string }>
      }
      expect(scanBody.servers).toEqual([
        expect.objectContaining({
          provider: 'basalt',
          kind: 'custom',
          baseUrl: 'http://127.0.0.1:8080',
          hostLabel: 'On YOGA92IN11626',
        }),
      ])
    } finally {
      await scanApp.close()
      await app.close()
      await db.close()
      if (prevReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
      else process.env[ALLOW_REGISTRATION_ENV] = prevReg
    }
  })

  it('scanOpenTerminalLoopbackServers probes port 8080 on Windows and labels Basalt cleanly', async () => {
    const seen: Array<{ url: string; isWindows: boolean | undefined }> = []
    const servers = await scanOpenTerminalLoopbackServers(
      { baseUrl: 'http://127.0.0.1:18080', token: 'tok' },
      'YOGA92IN11626',
      undefined,
      async (_cfg, url, opts) => {
        seen.push({ url, isWindows: opts?.isWindows })
        if (url === 'http://127.0.0.1:8080/v1/models') {
          return {
            object: 'list',
            data: [{ id: 'Qwen4-35B-A3B.basalt', owned_by: 'basalt' }],
          }
        }
        throw new Error('not listening')
      },
      async () => true,
    )
    expect(seen.every((call) => call.isWindows === true)).toBe(true)
    expect(seen.some((call) => call.url === 'http://127.0.0.1:8080/v1/models')).toBe(true)
    expect(servers).toHaveLength(1)
    expect(servers[0]).toMatchObject({
      kind: 'custom',
      provider: 'basalt',
      label: 'Basalt',
      port: 8080,
      baseUrl: 'http://127.0.0.1:8080',
      source: 'device-loopback',
      hostLabel: 'On YOGA92IN11626',
    })
    expect(servers[0]!.models.map((m) => m.id)).toEqual(['basalt/Qwen4-35B-A3B.basalt'])
  })
})
