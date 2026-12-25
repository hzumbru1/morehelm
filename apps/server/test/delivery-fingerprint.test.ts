/**
 * What the hub stores about a key it delivered to a device must not let
 * somebody holding a copy of the database guess a short, hand-made key.
 */
import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  deliveryFingerprint,
  matchesDeliveryFingerprint,
  upgradeDeliveryFingerprints,
} from '../src/device/delivery-fingerprint.js'
import { mergeProviderApiKey, removeProviderApiKey } from '../src/device/credentials.js'
import { mcpServerHash, removeMcpServer } from '../src/device/mcp.js'
import { localProviderHash } from '../src/device/local-providers.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { createTestDb } from './helpers/db.js'

const KEY = '63'.repeat(32)
const plain = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

let saved: string | undefined
beforeEach(() => {
  saved = process.env[INSTANCE_SECRET_KEY_ENV]
  process.env[INSTANCE_SECRET_KEY_ENV] = KEY
})
afterEach(() => {
  if (saved === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
  else process.env[INSTANCE_SECRET_KEY_ENV] = saved
})

describe('delivery fingerprints', () => {
  it('depend on the hub key, for provider keys, MCP servers and local models', () => {
    const mcp = { type: 'remote' as const, url: 'https://example.com', headers: { 'x-key': 'short' } }
    const make = () => [
      deliveryFingerprint('short'),
      mcpServerHash(mcp),
      localProviderHash({ settings: { apiKey: 'short' } } as never),
    ]
    const first = make()
    process.env[INSTANCE_SECRET_KEY_ENV] = '64'.repeat(32)
    const second = make()
    first.forEach((value, i) => expect(value).not.toBe(second[i]))
    expect(first[0]).not.toContain(plain('short'))
  })

  it('still recognise a delivery recorded by an older version', () => {
    const file = JSON.stringify({ provider: { openai: { apiKey: 'old' } } })
    expect(mergeProviderApiKey(file, 'openai', 'new', plain('old')).status).toBe('merged')
    expect(removeProviderApiKey(file, 'openai', plain('old')).status).toBe('removed')
    expect(removeProviderApiKey(file, 'openai', plain('other')).status).toBe('changed')
  })

  it('work without a hub key, and never match a keyed value without one', () => {
    const keyed = deliveryFingerprint('short')
    delete process.env[INSTANCE_SECRET_KEY_ENV]
    expect(matchesDeliveryFingerprint('short', deliveryFingerprint('short'))).toBe(true)
    expect(matchesDeliveryFingerprint('short', keyed)).toBe(false)
  })

  it('replace the plain hashes already in the database, once', async () => {
    const db = await createTestDb()
    try {
      const now = '2026-12-25T00:00:00.000Z'
      const entry = { type: 'local' as const, command: ['x'], environment: { TOKEN: 'short' } }
      const canonical = JSON.stringify({ command: ['x'], environment: { TOKEN: 'short' }, type: 'local' })
      await db.run(
        `INSERT INTO device_provider_credentials (org_id, device_id, provider, env_var, secret_sha256, delivered_at, updated_at)
         VALUES ('o', 'd', 'openai', 'OPENAI_API_KEY', $1, $2, $2)`,
        [plain('short'), now],
      )
      await db.run(
        `INSERT INTO device_mcp_servers (org_id, device_id, name, type, config_sha256, enabled, delivered_at, updated_at)
         VALUES ('o', 'd', 'files', 'local', $1, 1, $2, $2)`,
        [plain(canonical), now],
      )
      await db.run(
        `INSERT INTO device_local_providers (org_id, device_id, provider, kind, base_url, delivered_at, delivered_sha256, created_at, updated_at)
         VALUES ('o', 'd', 'ollama', 'ollama', 'http://127.0.0.1:11434', $2, $1, $2, $2),
                ('o', 'd', 'vllm', 'vllm', 'http://127.0.0.1:8000', NULL, NULL, $2, $2)`,
        [plain('entry'), now],
      )
      const read = async () => ({
        key: (await db.get<{ v: string }>('SELECT secret_sha256 AS v FROM device_provider_credentials'))!.v,
        mcp: (await db.get<{ v: string }>('SELECT config_sha256 AS v FROM device_mcp_servers'))!.v,
        local: (await db.all<{ v: string | null }>(
          'SELECT delivered_sha256 AS v FROM device_local_providers ORDER BY provider',
        )).map((r) => r.v),
      })
      await upgradeDeliveryFingerprints(db)
      const after = await read()
      expect(after.key).toBe(deliveryFingerprint('short'))
      expect(after.mcp).toBe(mcpServerHash(entry))
      expect(after.local).toEqual([deliveryFingerprint('entry'), null])
      const file = JSON.stringify({ mcp: { servers: { files: entry } } })
      expect(removeMcpServer(file, 'files', after.mcp).status).toBe('removed')

      await upgradeDeliveryFingerprints(db)
      expect(await read()).toEqual(after)
    } finally {
      await db.close()
    }
  })
})
