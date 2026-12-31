import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseMcpServersJson,
  parseMcpServersJsonSnippet,
  stripJsonComments,
} from '../packages/shared/src/mcp-import.ts'
import { STARTER_MCP_CATALOG } from '../packages/shared/src/mcp-catalog.ts'

test('parseMcpServersJsonSnippet parses Claude Desktop / Cursor mcpServers JSON cleanly', () => {
  const snippet = JSON.stringify({
    mcpServers: {
      'My_Linear Server.v1': {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-memory'],
        env: {
          LINEAR_API_KEY: 'lin_api_secret_123456',
          TEAM_SLUG: '<YOUR_TEAM_SLUG>',
          REGION: 'us-east-1',
        },
      },
      'Context7 Docs': {
        url: 'https://mcp.context7.com/mcp',
        headers: {
          Authorization: 'Bearer ctx7_secret_token_999',
          'X-Workspace': '${WORKSPACE_ID}',
        },
      },
    },
  })

  const res = parseMcpServersJsonSnippet(snippet)
  assert.equal(res.errors.length, 0)
  assert.equal(res.entries.length, 2)

  const local = res.entries.find((e) => e.type === 'local')
  assert.ok(local)
  assert.equal(local.name, 'my-linear-server-v1')
  assert.equal(local.command, 'npx')
  assert.deepEqual(local.args, ['-y', '@modelcontextprotocol/server-memory'])
  assert.equal(local.defaultHostingMode, 'hub')
  // Env keys converted to userConfig schema descriptors AND real non-placeholder values preserved separately
  assert.ok(local.userConfig?.some((f) => f.key === 'LINEAR_API_KEY' && f.sensitive && f.required))
  assert.ok(local.userConfig?.some((f) => f.key === 'TEAM_SLUG' && f.required))
  assert.ok(local.userConfig?.some((f) => f.key === 'REGION' && !f.sensitive))
  assert.deepEqual(local.initialEnv, {
    LINEAR_API_KEY: 'lin_api_secret_123456',
    REGION: 'us-east-1',
  })
  assert.deepEqual(local.placeholderKeys, ['TEAM_SLUG'])

  const remote = res.entries.find((e) => e.type === 'remote')
  assert.ok(remote)
  assert.equal(remote.name, 'context7-docs')
  assert.equal(remote.url, 'https://mcp.context7.com/mcp')
  assert.deepEqual(remote.initialHeaders, {
    Authorization: 'Bearer ctx7_secret_token_999',
  })
  assert.deepEqual(remote.placeholderKeys, ['X-Workspace'])
})

test('parseMcpServersJsonSnippet accepts VS Code servers map and single server objects', () => {
  const vscodeRes = parseMcpServersJsonSnippet(
    JSON.stringify({
      servers: {
        'Fetch Tool': {
          type: 'stdio',
          command: 'uvx',
          args: ['mcp-server-fetch'],
        },
      },
    }),
  )
  assert.equal(vscodeRes.errors.length, 0)
  assert.equal(vscodeRes.entries.length, 1)
  assert.equal(vscodeRes.entries[0]?.name, 'fetch-tool')
  assert.equal(vscodeRes.entries[0]?.command, 'uvx')
  assert.equal(vscodeRes.entries[0]?.defaultHostingMode, 'hub')

  const singleNamed = parseMcpServersJsonSnippet(
    JSON.stringify({
      name: 'Playwright Runner',
      command: 'npx',
      args: ['-y', '@playwright/mcp@latest'],
    }),
  )
  assert.equal(singleNamed.errors.length, 0)
  assert.equal(singleNamed.entries.length, 1)
  assert.equal(singleNamed.entries[0]?.name, 'playwright-runner')

  const singleAnon = parseMcpServersJsonSnippet(
    JSON.stringify({
      url: 'https://mcp.linear.app/mcp',
    }),
  )
  assert.equal(singleAnon.errors.length, 0)
  assert.equal(singleAnon.entries.length, 1)
  assert.equal(singleAnon.entries[0]?.type, 'remote')
  assert.match(singleAnon.entries[0]?.name ?? '', /^[a-z0-9][a-z0-9-]*$/)
})

test('parseMcpServersJsonSnippet rejects dangerous shells, forbidden env/headers, and bad URLs per entry', () => {
  const mixed = JSON.stringify({
    mcpServers: {
      good: { command: 'node', args: ['server.js'] },
      badShell: { command: 'bash', args: ['-c', 'echo pwn'] },
      badPowershell: { command: 'powershell.exe', args: ['-Command', 'whoami'] },
      badCurl: { command: 'curl', args: ['https://example.com'] },
      badEnv: { command: 'node', args: ['index.js'], env: { LD_PRELOAD: '/tmp/evil.so', API_KEY: 'ok' } },
      badUrlScheme: { url: 'file:///etc/passwd' },
      badUrlCreds: { url: 'https://alice:secret@example.com/mcp' },
      badHeader: { url: 'https://example.com/mcp', headers: { Host: 'evil.example', 'X-Token': 'abc' } },
      '!!!': { command: 'node', args: ['a.js'] },
    },
  })

  const res = parseMcpServersJsonSnippet(mixed)
  // Valid entries survive even when sibling entries are invalid
  const names = res.entries.map((e) => e.name)
  assert.ok(names.includes('good'))
  assert.ok(!names.includes('badshell'))
  assert.ok(!names.includes('badpowershell'))
  assert.ok(!names.includes('badcurl'))
  assert.ok(!names.includes('badurlscheme'))
  assert.ok(!names.includes('badurlcreds'))

  // Dangerous env key LD_PRELOAD and hop-by-hop header Host are rejected or stripped with clear errors/warnings
  const badEnvEntry = res.entries.find((e) => e.name === 'badenv')
  if (badEnvEntry) {
    assert.equal(badEnvEntry.initialEnv?.LD_PRELOAD, undefined)
    assert.ok(!badEnvEntry.envKeys.includes('LD_PRELOAD'))
    assert.ok(badEnvEntry.warnings.length > 0)
  }
  const badHeaderEntry = res.entries.find((e) => e.name === 'badheader')
  if (badHeaderEntry) {
    assert.equal(badHeaderEntry.initialHeaders?.Host, undefined)
    assert.ok(!badHeaderEntry.headerKeys.includes('Host'))
    assert.ok(badHeaderEntry.warnings.length > 0)
  }

  assert.ok(res.errors.length >= 6, `expected >= 6 rejected entries, got ${res.errors.length}`)
})

test('STARTER_MCP_CATALOG includes OAuth DCR cloud presets, hub-hosted plugins, and preserves all legacy IDs', () => {
  const byId = new Map(STARTER_MCP_CATALOG.map((item) => [item.id, item]))
  assert.equal(byId.size, STARTER_MCP_CATALOG.length, 'all starter catalog IDs must be unique')

  // Legacy IDs remain 100% intact
  for (const legacyId of [
    'filesystem',
    'github',
    'fetch',
    'playwright',
    'solidworks-cad-bridge',
    'memory',
    'sequential-thinking',
    'context7',
    'huggingface',
    'unsloth-docs',
    'unsloth-studio',
  ]) {
    assert.ok(byId.has(legacyId), `missing legacy starter item "${legacyId}"`)
  }

  // Required OAuth DCR cloud MCP presets
  for (const oauthId of [
    'linear',
    'notion',
    'sentry',
    'cloudflare-docs',
    'stripe',
    'supabase',
    'figma',
    'vercel',
    'atlassian',
  ]) {
    const item = byId.get(oauthId)
    assert.ok(item, `missing cloud OAuth DCR preset "${oauthId}"`)
    assert.equal(item.category, 'cloud_oauth')
    assert.equal(item.supportsOAuthDcr, true)
    assert.equal(item.mcp.type, 'remote')
    assert.ok(item.mcp.url.startsWith('https://'))
  }

  // Hub-hosted plugins include Web Fetch, Memory, Sequential Thinking, Playwright, SQLite/Postgres, Home Assistant
  for (const hubId of ['fetch', 'memory', 'sequential-thinking', 'playwright', 'postgres', 'sqlite', 'home-assistant']) {
    const item = byId.get(hubId)
    assert.ok(item, `missing hub-hosted plugin "${hubId}"`)
    assert.equal(item.category, 'hub_hosted')
  }

  // Every slug matches valid MCP server naming
  for (const item of STARTER_MCP_CATALOG) {
    assert.match(item.mcp.slug, /^[a-z0-9][a-z0-9-]{0,63}$/, `invalid slug on ${item.id}`)
  }
})

test('parseMcpServersJsonSnippet and parseMcpServersJson track redactedArgIndices without false positives', () => {
  const withSecrets = JSON.stringify({
    mcpServers: {
      redactedFlags: {
        command: 'npx',
        args: [
          '-y',
          '@example/mcp-tool',
          '--api-key=super_secret_val',
          '--token',
          'tok_secret_value',
          'https://alice:secretpass@api.example.com/mcp',
        ],
      },
      cleanTool: {
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-memory'],
      },
    },
  })

  const snippetRes = parseMcpServersJsonSnippet(withSecrets)
  assert.equal(snippetRes.errors.length, 0)
  const redactedEntry = snippetRes.entries.find((e) => e.name === 'redactedflags')
  assert.ok(redactedEntry)
  assert.deepEqual(redactedEntry.redactedArgIndices, [2, 4, 5])
  assert.equal(redactedEntry.args?.[2], '--api-key=[REDACTED]')
  assert.equal(redactedEntry.args?.[4], '[REDACTED]')
  assert.equal(redactedEntry.args?.[5], 'https://[REDACTED]@api.example.com/mcp')

  const cleanEntry = snippetRes.entries.find((e) => e.name === 'cleantool')
  assert.ok(cleanEntry)
  assert.equal(cleanEntry.redactedArgIndices, undefined)

  const legacyRes = parseMcpServersJson(withSecrets)
  assert.equal(legacyRes.errors.length, 0)
  const legacyRedacted = legacyRes.entries.find((e) => e.name === 'redactedFlags')
  assert.ok(legacyRedacted)
  assert.deepEqual(legacyRedacted.redactedArgIndices, [2, 4, 5])
  const legacyClean = legacyRes.entries.find((e) => e.name === 'cleanTool')
  assert.ok(legacyClean)
  assert.equal(legacyClean.redactedArgIndices, undefined)
})

test('stripJsonComments supports JSONC line and block comments while preserving URLs and escaped quotes', () => {
  const jsonc = `
  // Leading comment about MCP config
  {
    /* Multi-line
       block comment */
    "mcpServers": {
      "docs": {
        "url": "https://mcp.example.com/mcp", // inline trailing comment
        "description": "Keeps \\"// quotes\\" and /* inside string */ intact"
      }
    }
  }
  `
  const stripped = stripJsonComments(jsonc)
  const parsedObj = JSON.parse(stripped) as {
    mcpServers: { docs: { url: string; description: string } }
  }
  assert.equal(parsedObj.mcpServers.docs.url, 'https://mcp.example.com/mcp')
  assert.equal(
    parsedObj.mcpServers.docs.description,
    'Keeps "// quotes" and /* inside string */ intact',
  )

  const snippetRes = parseMcpServersJsonSnippet(jsonc)
  assert.equal(snippetRes.errors.length, 0)
  assert.equal(snippetRes.entries.length, 1)
  assert.equal(snippetRes.entries[0]?.url, 'https://mcp.example.com/mcp')

  const previewRes = parseMcpServersJson(jsonc)
  assert.equal(previewRes.errors.length, 0)
  assert.equal(previewRes.entries.length, 1)
  assert.equal(previewRes.entries[0]?.url, 'https://mcp.example.com/mcp')
})

test('parseMcpServersJson supports single-server JSON objects and VS Code servers maps', () => {
  const singleLocal = parseMcpServersJson(
    `// single server\n{ "command": "npx", "args": ["-y", "@modelcontextprotocol/server-memory"] }`,
  )
  assert.equal(singleLocal.errors.length, 0)
  assert.equal(singleLocal.entries.length, 1)
  assert.equal(singleLocal.entries[0]?.type, 'local')
  assert.equal(singleLocal.entries[0]?.command, 'npx')

  const singleRemote = parseMcpServersJson(
    `{ "name": "linear-docs", "url": "https://mcp.linear.app/mcp" }`,
  )
  assert.equal(singleRemote.errors.length, 0)
  assert.equal(singleRemote.entries.length, 1)
  assert.equal(singleRemote.entries[0]?.name, 'linear-docs')
  assert.equal(singleRemote.entries[0]?.type, 'remote')

  const vscodeServers = parseMcpServersJson(
    `{ "servers": { "fetch": { "command": "uvx", "args": ["mcp-server-fetch"] } } }`,
  )
  assert.equal(vscodeServers.errors.length, 0)
  assert.equal(vscodeServers.entries.length, 1)
  assert.equal(vscodeServers.entries[0]?.name, 'fetch')
})
