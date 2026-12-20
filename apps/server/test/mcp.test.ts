/**
 * MCP merge/remove tests: the load-bearing ownership rules of
 * `src/device/mcp.ts`, exercised as pure functions (no app, no device).
 * Route-level delivery is covered in `test/providers.test.ts`
 * ("mcp connector management").
 *
 * Run from `apps/server`:
 *   npx vitest run test/mcp.test.ts
 */
import { describe, expect, it } from 'vitest'
import {
  DeviceMcpConfigError,
  canonicalMcpServerJson,
  mcpServerHash,
  mergeMcpServer,
  removeMcpServer,
  type McpServerConfig,
} from '../src/device/mcp.js'
import { buildDeviceMcpServerConfig as buildFromDefinition } from '../src/mcp.js'

const LOCAL: McpServerConfig = {
  type: 'local',
  command: ['npx', '-y', '@example/mcp-server'],
  environment: { API_TOKEN: 'secret-value' },
}
const REMOTE: McpServerConfig = {
  type: 'remote',
  url: 'https://example.com/mcp',
  headers: { Authorization: 'Bearer secret-value' },
}

describe('mergeMcpServer', () => {
  it('creates mcp.servers under a missing config', () => {
    const merged = mergeMcpServer(null, 'files', LOCAL, null)
    expect(merged.status).toBe('merged')
    const config = JSON.parse(merged.json ?? '{}') as Record<string, any>
    expect(config.mcp.servers.files).toEqual(LOCAL)
  })

  it('preserves unrelated config and other servers', () => {
    const existing = JSON.stringify({
      provider: { anthropic: { apiKey: 'sk-ant-own' } },
      mcp: { servers: { other: { type: 'remote', url: 'https://other.example/mcp' } } },
      warming: { duration: '10 minutes' },
    })
    const merged = mergeMcpServer(existing, 'files', LOCAL, null)
    expect(merged.status).toBe('merged')
    const config = JSON.parse(merged.json ?? '{}') as Record<string, any>
    expect(config.provider).toEqual({ anthropic: { apiKey: 'sk-ant-own' } })
    expect(config.mcp.servers.other).toEqual({ type: 'remote', url: 'https://other.example/mcp' })
    expect(config.mcp.servers.files).toEqual(LOCAL)
    expect(config.warming).toEqual({ duration: '10 minutes' })
  })

  it('refuses to overwrite a device-owned server entry', () => {
    const existing = JSON.stringify({
      mcp: { servers: { files: { type: 'local', command: ['their-server'] } } },
    })
    const merged = mergeMcpServer(existing, 'files', LOCAL, null)
    expect(merged).toEqual({ status: 'already-present', json: null })
  })

  it('replaces the hub-owned entry when the hash matches (update / toggle)', () => {
    const delivered = { ...LOCAL }
    const hash = mcpServerHash(delivered)
    const existing = JSON.stringify({ mcp: { servers: { files: delivered } } })
    const updated: McpServerConfig = { type: 'local', command: ['npx', '-y', '@example/mcp-server'], disabled: true }
    const merged = mergeMcpServer(existing, 'files', updated, hash)
    expect(merged.status).toBe('merged')
    const config = JSON.parse(merged.json ?? '{}') as Record<string, any>
    expect(config.mcp.servers.files).toEqual(updated)
  })

  it('refuses a deprecated direct mcp.<name> entry', () => {
    const existing = JSON.stringify({
      mcp: { files: { type: 'local', command: ['their-server'] } },
    })
    const merged = mergeMcpServer(existing, 'files', LOCAL, null)
    expect(merged).toEqual({ status: 'already-present', json: null })
  })

  it('refuses to clobber invalid JSON or a non-object mcp / mcp.servers', () => {
    expect(() => mergeMcpServer('{not json', 'files', LOCAL, null)).toThrow(DeviceMcpConfigError)
    expect(() => mergeMcpServer(JSON.stringify({ mcp: 'nope' }), 'files', LOCAL, null)).toThrow(
      DeviceMcpConfigError,
    )
    expect(() =>
      mergeMcpServer(JSON.stringify({ mcp: { servers: 'nope' } }), 'files', LOCAL, null),
    ).toThrow(DeviceMcpConfigError)
    expect(() =>
      mergeMcpServer(
        JSON.stringify({ mcp: { servers: { files: 'nope' } } }),
        'files',
        LOCAL,
        null,
      ),
    ).toThrow(DeviceMcpConfigError)
  })
})

describe('removeMcpServer', () => {
  it('removes the delivered entry and prunes empty servers/mcp', () => {
    const hash = mcpServerHash(LOCAL)
    const existing = JSON.stringify({
      warming: { duration: '10 minutes' },
      mcp: { servers: { files: LOCAL } },
    })
    const removed = removeMcpServer(existing, 'files', hash)
    expect(removed.status).toBe('removed')
    const config = JSON.parse(removed.json ?? '{}') as Record<string, any>
    expect(config.mcp).toBeUndefined()
    expect(config.warming).toEqual({ duration: '10 minutes' })
  })

  it('keeps sibling servers and reports absent / changed', () => {
    const hash = mcpServerHash(LOCAL)
    const withSibling = JSON.stringify({
      mcp: { servers: { files: LOCAL, other: { type: 'remote', url: 'https://other.example/mcp' } } },
    })
    const removed = removeMcpServer(withSibling, 'files', hash)
    expect(removed.status).toBe('removed')
    const config = JSON.parse(removed.json ?? '{}') as Record<string, any>
    expect(config.mcp.servers).toEqual({ other: { type: 'remote', url: 'https://other.example/mcp' } })

    expect(removeMcpServer(withSibling, 'missing', hash).status).toBe('absent')
    expect(removeMcpServer(null, 'files', hash).status).toBe('absent')
    const changed = JSON.stringify({
      mcp: { servers: { files: { type: 'local', command: ['replaced-by-user'] } } },
    })
    expect(removeMcpServer(changed, 'files', hash).status).toBe('changed')
  })
})

describe('mcp entry hashing', () => {
  it('is stable across key order and formatting', () => {
    const a: McpServerConfig = { type: 'local', command: ['npx', 'x'], environment: { B: '2', A: '1' } }
    const b = JSON.parse('{"environment":{"A":"1","B":"2"},"command":["npx","x"],"type":"local"}') as McpServerConfig
    expect(mcpServerHash(a)).toBe(mcpServerHash(b))
    expect(canonicalMcpServerJson(a)).toBe(canonicalMcpServerJson(b))
  })

  it('builds the on-device entry with disabled only when off', () => {
    const enabled = buildFromDefinition({
      name: 'files',
      type: 'local',
      command: ['npx', '-y', '@example/mcp-server'],
      url: null,
      environment: { API_TOKEN: 'secret-value' },
      headers: {},
      enabled: true,
    })
    expect(enabled).toEqual(LOCAL)
    expect('disabled' in enabled).toBe(false)

    const disabled = buildFromDefinition({
      name: 'files',
      type: 'local',
      command: ['npx', '-y', '@example/mcp-server'],
      url: null,
      environment: {},
      headers: {},
      enabled: false,
    })
    expect(disabled).toEqual({
      type: 'local',
      command: ['npx', '-y', '@example/mcp-server'],
      disabled: true,
    })

    const remote = buildFromDefinition({
      name: 'remote',
      type: 'remote',
      command: null,
      url: 'https://example.com/mcp',
      environment: {},
      headers: { Authorization: 'Bearer secret-value' },
      enabled: true,
    })
    expect(remote).toEqual(REMOTE)
  })
})
