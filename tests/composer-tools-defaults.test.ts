import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { McpServer } from '../packages/shared/src/index.ts'
import {
  defaultEnabledMcpNames,
  isHubHostedMcp,
  isMcpServerAttachable,
  mergeDefaultSelections,
} from '../apps/web/src/composer-defaults.ts'

function makeServer(overrides: Partial<McpServer> = {}): McpServer {
  return {
    name: 'srv',
    type: 'remote',
    command: null,
    url: 'https://mcp.example.com/mcp',
    enabled: true,
    hasEnvironment: false,
    hasHeaders: false,
    updatedAt: '2026-12-31T00:00:00Z',
    deviceScope: 'all',
    allowedDeviceIds: [],
    ...overrides,
  }
}

test('defaultEnabledMcpNames auto-enables ready MCPs and skips disabled/restricted/unavailable ones', () => {
  const servers: McpServer[] = [
    makeServer({ name: 'remote-ready' }),
    makeServer({ name: 'hub-hosted', type: 'local', command: ['npx', '-y', '@example/mcp'], url: null, hostingMode: 'hub' }),
    makeServer({ name: 'disabled-srv', enabled: false }),
    makeServer({ name: 'device-scoped', deviceScope: 'selected', allowedDeviceIds: ['dev-1'] }),
    makeServer({ name: 'hub-local-blocked', type: 'local', command: ['npx'], url: null, hostingMode: 'device', hubLocalUnavailableReason: 'disabled on hub' }),
  ]

  assert.deepEqual(
    defaultEnabledMcpNames(servers, { remoteDevice: false, opencode: true }),
    ['remote-ready', 'hub-hosted'],
  )
  assert.deepEqual(
    defaultEnabledMcpNames(servers, { remoteDevice: true, opencode: true }),
    ['hub-hosted'],
  )
  assert.deepEqual(
    defaultEnabledMcpNames(servers, { remoteDevice: true, opencode: false }),
    ['hub-hosted'],
  )
})

test('mergeDefaultSelections adds new defaults while honoring user manual toggles', () => {
  const touched = new Set<string>(['github'])
  const merged = mergeDefaultSelections(['slack'], ['github', 'linear', 'slack'], touched)
  assert.deepEqual(merged, ['slack', 'linear'])

  const narrowed = mergeDefaultSelections(
    ['remote-ready', 'hub-hosted'],
    ['hub-hosted'],
    new Set(),
    new Set(['hub-hosted']),
  )
  assert.deepEqual(narrowed, ['hub-hosted'])
})

test('hub-hosted MCP servers remain attachable on remote devices and non-opencode harnesses', () => {
  const hubSrv = makeServer({
    name: 'memory-hub',
    type: 'local',
    command: ['npx', '-y', '@modelcontextprotocol/server-memory'],
    url: null,
    hostingMode: 'hub',
  })
  const deviceSrv = makeServer({
    name: 'device-only',
    type: 'local',
    command: ['npx', '-y', '@example/local'],
    url: null,
    hostingMode: 'device',
  })
  assert.equal(isHubHostedMcp(hubSrv), true)
  assert.equal(isMcpServerAttachable(hubSrv, { remoteDevice: true, opencode: false }), true)
  assert.equal(isMcpServerAttachable(deviceSrv, { remoteDevice: true, opencode: true }), false)
})
