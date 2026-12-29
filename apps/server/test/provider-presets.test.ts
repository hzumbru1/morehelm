import { describe, expect, it } from 'vitest'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import {
  PROVIDER_PRESETS,
  STARTER_MCP_CATALOG,
  defaultEnvVarForProviderPreset,
  findProviderPreset,
  listProviderPresets,
} from '@morehelm/shared'
import { createDb } from '../src/db.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerProviderRoutes } from '../src/routes/providers.js'
import { defaultEnvVarForProvider, isEnvVarName, isProviderId } from '../src/providers.js'
import { parseMcpUserConfigFields } from '../src/mcp.js'

describe('Unsloth-parity provider preset registry and starter MCP presets', () => {
  it('provides 25+ curated local, cloud, and gateway providers with valid metadata', () => {
    expect(PROVIDER_PRESETS.length).toBeGreaterThanOrEqual(25)
    expect(PROVIDER_PRESETS.length).toBeLessThanOrEqual(35)

    const ids = PROVIDER_PRESETS.map((p) => p.id)
    expect(new Set(ids).size).toBe(ids.length)

    const locals = listProviderPresets({ category: 'local' })
    const clouds = listProviderPresets({ category: 'cloud' })
    const gateways = listProviderPresets({ category: 'gateway' })
    expect(locals.length).toBeGreaterThanOrEqual(7)
    expect(clouds.length).toBeGreaterThanOrEqual(15)
    expect(gateways.length).toBeGreaterThanOrEqual(4)

    for (const preset of PROVIDER_PRESETS) {
      expect(isProviderId(preset.id), `invalid provider id: ${preset.id}`).toBe(true)
      expect(preset.name.trim().length).toBeGreaterThan(0)
      expect(preset.description.trim().length).toBeGreaterThan(0)
      if (preset.defaultBaseUrl) {
        const parsed = new URL(preset.defaultBaseUrl)
        expect(['http:', 'https:']).toContain(parsed.protocol)
      } else {
        expect(preset.baseUrlRequired).toBe(true)
      }
      if (preset.envVar) {
        expect(isEnvVarName(preset.envVar), `invalid env var: ${preset.envVar}`).toBe(true)
        // Server defaultEnvVarForProvider must agree with shared preset registry.
        expect(defaultEnvVarForProvider(preset.id), `env var mismatch for ${preset.id}`).toBe(
          preset.envVar,
        )
      }
      expect(typeof preset.capabilities.streaming).toBe('boolean')
      expect(typeof preset.capabilities.toolCalling).toBe('boolean')
      expect(typeof preset.capabilities.vision).toBe('boolean')
      expect(typeof preset.capabilities.reasoning).toBe('boolean')
    }

    // Spot-check key local & cloud entries.
    expect(findProviderPreset('unsloth')).toMatchObject({
      category: 'local',
      defaultBaseUrl: 'http://127.0.0.1:8888',
      localKind: 'unsloth',
      requiresApiKey: false,
    })
    expect(findProviderPreset('ollama')?.defaultBaseUrl).toBe('http://127.0.0.1:11434/v1')
    expect(findProviderPreset('anthropic')?.envVar).toBe('ANTHROPIC_API_KEY')
    expect(findProviderPreset('openai')?.envVar).toBe('OPENAI_API_KEY')
    expect(findProviderPreset('openrouter')?.category).toBe('gateway')
    expect(defaultEnvVarForProviderPreset('huggingface')).toBe('HF_TOKEN')
  })

  it('includes Context7, Hugging Face, Unsloth Docs, and Unsloth Studio in STARTER_MCP_CATALOG', () => {
    const byId = new Map(STARTER_MCP_CATALOG.map((item) => [item.id, item]))
    expect(byId.get('context7')?.mcp).toMatchObject({
      type: 'remote',
      url: 'https://mcp.context7.com/mcp',
    })
    expect(byId.get('huggingface')?.mcp).toMatchObject({
      type: 'remote',
      url: 'https://huggingface.co/mcp',
    })
    expect(byId.get('unsloth-docs')?.mcp).toMatchObject({
      type: 'remote',
      url: 'https://unsloth.ai/docs/~gitbook/mcp',
    })
    expect(byId.get('unsloth-studio')?.mcp).toMatchObject({
      type: 'remote',
      url: 'http://127.0.0.1:8888/mcp',
    })

    for (const item of STARTER_MCP_CATALOG) {
      if (item.mcp.userConfig) {
        expect(parseMcpUserConfigFields(item.mcp.userConfig, item.mcp.type), item.id).toMatchObject({
          ok: true,
        })
      }
    }
  })

  it('serves GET /api/providers/presets to authenticated users with optional category filtering', async () => {
    const db = await createDb(':memory:')
    const app = Fastify({ forceCloseConnections: true })
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerProviderRoutes(app, db)
    await app.ready()
    try {
      expect((await app.inject({ method: 'GET', url: '/api/providers/presets' })).statusCode).toBe(
        401,
      )

      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'presets@example.com',
          name: 'Presets',
          password: 'Password123!',
          orgName: 'Preset Org',
        },
      })
      const cookieHeader = `${reg.cookies[0]!.name}=${reg.cookies[0]!.value}`

      const allRes = await app.inject({
        method: 'GET',
        url: '/api/providers/presets',
        headers: { cookie: cookieHeader },
      })
      expect(allRes.statusCode).toBe(200)
      expect(allRes.json().presets).toHaveLength(PROVIDER_PRESETS.length)

      const localRes = await app.inject({
        method: 'GET',
        url: '/api/providers/presets?category=local',
        headers: { cookie: cookieHeader },
      })
      expect(localRes.statusCode).toBe(200)
      expect(localRes.json().presets.every((p: { category: string }) => p.category === 'local')).toBe(
        true,
      )

      const badRes = await app.inject({
        method: 'GET',
        url: '/api/providers/presets?category=unknown',
        headers: { cookie: cookieHeader },
      })
      expect(badRes.statusCode).toBe(400)
    } finally {
      await app.close()
      await db.close()
    }
  })
})
