import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  CATALOG_FILTER_TABS,
  detectPluginPasteInput,
  filterStarterCatalog,
  isStandardHubRuntime,
  resolveCatalogHostingDefaults,
  resolveCatalogItemCategory,
  resolveSnippetDefaultHostingMode,
} from '../apps/web/src/hosted-mcp-api.ts'
import { STARTER_MCP_CATALOG } from '../packages/shared/src/mcp-catalog.ts'
import { parseMcpServersJsonSnippet } from '../packages/shared/src/mcp-import.ts'

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url))
const WEB_SRC = join(PROJECT_ROOT, 'apps/web/src')

function readWeb(rel: string): string {
  return readFileSync(join(WEB_SRC, rel), 'utf8')
}

/* ------------------------------------------- Paste auto-detection tests -- */

test('detectPluginPasteInput classifies GitHub repos, .mcpb release links, and bare github.com links', () => {
  assert.deepEqual(detectPluginPasteInput('   \n\t  '), { kind: 'empty' })

  const repo = detectPluginPasteInput('https://github.com/example-org/morehelm-skills')
  assert.equal(repo.kind, 'github_link')
  assert.equal(repo.isMcpbRelease, false)
  assert.equal(repo.url, 'https://github.com/example-org/morehelm-skills')

  const bareRepo = detectPluginPasteInput('github.com/example-org/plugin-pack/tree/main/skills')
  assert.equal(bareRepo.kind, 'github_link')
  assert.equal(bareRepo.isMcpbRelease, false)
  assert.equal(bareRepo.url, 'https://github.com/example-org/plugin-pack/tree/main/skills')

  const releaseMcpb = detectPluginPasteInput(
    'https://github.com/example-org/tool/releases/download/v1.0.0/tool.mcpb',
  )
  assert.equal(releaseMcpb.kind, 'github_link')
  assert.equal(releaseMcpb.isMcpbRelease, true)

  const directMcpb = detectPluginPasteInput('https://downloads.example.com/bundles/demo.mcpb')
  assert.equal(directMcpb.kind, 'github_link')
  assert.equal(directMcpb.isMcpbRelease, true)
})

test('detectPluginPasteInput classifies https Remote MCP URLs and derives clean slug/name', () => {
  const linear = detectPluginPasteInput('https://mcp.linear.app/mcp')
  assert.equal(linear.kind, 'remote_mcp_url')
  assert.equal(linear.url, 'https://mcp.linear.app/mcp')
  assert.equal(linear.suggestedSlug, 'linear')
  assert.equal(linear.suggestedName, 'Linear')

  const cfDocs = detectPluginPasteInput('https://docs.mcp.cloudflare.com/mcp')
  assert.equal(cfDocs.kind, 'remote_mcp_url')
  assert.equal(cfDocs.suggestedSlug, 'cloudflare-docs')
  assert.equal(cfDocs.suggestedName, 'Cloudflare Docs')

  const custom = detectPluginPasteInput('https://tools.example.com/v1/sse')
  assert.equal(custom.kind, 'remote_mcp_url')
  assert.equal(custom.suggestedSlug, 'tools')
  assert.equal(custom.suggestedName, 'Tools')
})

test('detectPluginPasteInput classifies Claude Desktop, Cursor, VS Code, fenced, and fragment JSON snippets', () => {
  const claude = detectPluginPasteInput(
    JSON.stringify({
      mcpServers: {
        memory: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] },
      },
    }),
  )
  assert.equal(claude.kind, 'json_snippet')
  assert.equal(claude.hasMcpServersWrapper, true)

  const vscode = detectPluginPasteInput(
    JSON.stringify({
      servers: {
        fetch: { command: 'uvx', args: ['mcp-server-fetch'] },
      },
    }),
  )
  assert.equal(vscode.kind, 'json_snippet')
  assert.equal(vscode.hasMcpServersWrapper, true)

  const fenced = detectPluginPasteInput(
    '```json\n{"command":"npx","args":["-y","@modelcontextprotocol/server-memory"]}\n```',
  )
  assert.equal(fenced.kind, 'json_snippet')
  assert.equal(fenced.hasMcpServersWrapper, false)

  const fragment = detectPluginPasteInput(
    '"linear": { "url": "https://mcp.linear.app/mcp" }',
  )
  assert.equal(fragment.kind, 'json_snippet')
  const parsed = parseMcpServersJsonSnippet(fragment.rawJson)
  assert.equal(parsed.errors.length, 0)
  assert.equal(parsed.entries.length, 1)
  assert.equal(parsed.entries[0]?.name, 'linear')
})

test('detectPluginPasteInput rejects unsafe schemes, embedded credentials, malformed JSON, and junk', () => {
  for (const bad of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'http://mcp.example.com/mcp',
    'https://alice:secret@mcp.example.com/mcp',
    'http://github.com/example/repo',
    '{ "mcpServers": { bad json',
    '["not", "an", "object"]',
    'hello world not a link or json',
  ]) {
    const res = detectPluginPasteInput(bad)
    assert.equal(res.kind, 'invalid', `expected "${bad}" to be invalid, got ${res.kind}`)
    assert.ok(res.reason.length > 0)
  }
})

/* ------------------------------------------- Catalog filter & defaults --- */

test('CATALOG_FILTER_TABS and filterStarterCatalog cleanly partition STARTER_MCP_CATALOG', () => {
  assert.deepEqual(
    CATALOG_FILTER_TABS.map((t) => t.id),
    ['all', 'cloud_oauth', 'hub_hosted', 'local_device'],
  )

  const all = filterStarterCatalog(STARTER_MCP_CATALOG, 'all')
  const cloud = filterStarterCatalog(STARTER_MCP_CATALOG, 'cloud_oauth')
  const hub = filterStarterCatalog(STARTER_MCP_CATALOG, 'hub_hosted')
  const device = filterStarterCatalog(STARTER_MCP_CATALOG, 'local_device')

  assert.equal(all.length, STARTER_MCP_CATALOG.length)
  assert.equal(cloud.length + hub.length + device.length, all.length)
  assert.ok(cloud.length >= 9, `expected >= 9 cloud_oauth items, got ${cloud.length}`)
  assert.ok(hub.length >= 7, `expected >= 7 hub_hosted items, got ${hub.length}`)
  assert.ok(device.length >= 2, `expected >= 2 local_device items, got ${device.length}`)

  for (const id of ['linear', 'notion', 'sentry', 'cloudflare-docs', 'stripe', 'supabase', 'figma', 'vercel', 'atlassian']) {
    assert.ok(cloud.some((item) => item.id === id), `expected "${id}" in cloud_oauth`)
  }
  for (const id of ['fetch', 'memory', 'sequential-thinking', 'playwright', 'postgres', 'sqlite', 'home-assistant']) {
    assert.ok(hub.some((item) => item.id === id), `expected "${id}" in hub_hosted`)
  }
  for (const id of ['filesystem', 'solidworks-cad-bridge']) {
    assert.ok(device.some((item) => item.id === id), `expected "${id}" in local_device`)
  }

  // Query filtering narrows by name, description, id, or slug
  const pgMatches = filterStarterCatalog(STARTER_MCP_CATALOG, 'hub_hosted', 'sql')
  assert.ok(pgMatches.some((item) => item.id === 'postgres'))
  assert.ok(pgMatches.some((item) => item.id === 'sqlite'))
  assert.equal(filterStarterCatalog(STARTER_MCP_CATALOG, 'cloud_oauth', 'postgres').length, 0)
})

test('resolveCatalogHostingDefaults defaults hub-hosted stdio starters to hub/process and omits hostingMode for remotes', () => {
  const byId = new Map(STARTER_MCP_CATALOG.map((item) => [item.id, item]))

  // Hub-hosted local stdio starters default to hostingMode: 'hub', sandboxMode: 'process'
  for (const hubLocalId of ['fetch', 'memory', 'sequential-thinking', 'playwright', 'postgres', 'sqlite']) {
    const item = byId.get(hubLocalId)
    assert.ok(item, `missing ${hubLocalId}`)
    assert.deepEqual(resolveCatalogHostingDefaults(item), {
      hostingMode: 'hub',
      sandboxMode: 'process',
    })
  }

  // Device-local starters default to hostingMode: 'device', sandboxMode: 'process'
  for (const deviceLocalId of ['filesystem', 'solidworks-cad-bridge']) {
    const item = byId.get(deviceLocalId)
    assert.ok(item, `missing ${deviceLocalId}`)
    assert.deepEqual(resolveCatalogHostingDefaults(item), {
      hostingMode: 'device',
      sandboxMode: 'process',
    })
  }

  // Remote MCP starters omit hostingMode (PUT /api/mcp/servers/:name forbids hostingMode: 'hub' on remotes)
  for (const remoteId of ['linear', 'notion', 'github', 'home-assistant', 'context7', 'unsloth-studio']) {
    const item = byId.get(remoteId)
    assert.ok(item, `missing ${remoteId}`)
    assert.deepEqual(resolveCatalogHostingDefaults(item), {})
  }

  // Fallback category inference when optional fields are absent
  assert.equal(
    resolveCatalogItemCategory({
      supportsOAuthDcr: true,
      mcp: { slug: 'demo', type: 'remote', url: 'https://mcp.example.com/mcp' },
    }),
    'cloud_oauth',
  )
  assert.equal(
    resolveCatalogItemCategory({
      defaultHostingMode: 'hub',
      mcp: { slug: 'demo', type: 'local', command: 'npx', args: ['-y', 'pkg'] },
    }),
    'hub_hosted',
  )
  assert.equal(
    resolveCatalogItemCategory({
      mcp: { slug: 'demo', type: 'local', command: 'npx', args: ['-y', 'pkg'] },
    }),
    'local_device',
  )
})

test('resolveSnippetDefaultHostingMode and isStandardHubRuntime match hub-allowlisted runtimes', () => {
  const parsed = parseMcpServersJsonSnippet(
    JSON.stringify({
      mcpServers: {
        hubSafe: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'] },
        uvTool: { command: 'uvx', args: ['mcp-server-fetch'] },
        customBin: { command: '/usr/local/bin/my-workstation-mcp', args: [] },
        remoteTool: { url: 'https://mcp.example.com/mcp' },
      },
    }),
  )
  assert.equal(parsed.errors.length, 0)
  const byName = new Map(parsed.entries.map((entry) => [entry.name, entry]))

  assert.equal(resolveSnippetDefaultHostingMode(byName.get('hubsafe')!), 'hub')
  assert.equal(resolveSnippetDefaultHostingMode(byName.get('uvtool')!), 'hub')
  assert.equal(resolveSnippetDefaultHostingMode(byName.get('custombin')!), 'device')
  assert.equal(resolveSnippetDefaultHostingMode(byName.get('remotetool')!), 'device')

  for (const okCmd of ['npx', 'uvx', 'node', 'python3', 'python', 'deno', 'bun', '/usr/bin/node', 'npx.exe']) {
    assert.equal(isStandardHubRuntime(okCmd), true, `expected ${okCmd} to be standard hub runtime`)
  }
  for (const nonStd of ['./bin/custom-server', 'bash', '', undefined]) {
    assert.equal(isStandardHubRuntime(nonStd), false, `expected ${String(nonStd)} not to be standard hub runtime`)
  }
})

/* ------------------------------------------- UI & BrandIcon contracts ---- */

test('BrandIcon.tsx covers all 22 catalog brands offline with zero external URLs or hex literals', () => {
  const src = readWeb('components/BrandIcon.tsx')
  assert.doesNotMatch(src, /https?:\/\//i)
  assert.doesNotMatch(src, /#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})\b/)

  for (const extraKey of [
    'figma',
    'atlassian',
    'sentry',
    'stripe',
    'cloudflare',
    'supabase',
    'vercel',
    'postgres',
    'sqlite',
    'home-assistant',
    'playwright',
    'fetch',
    'memory',
    'thinking',
    'context7',
    'huggingface',
    'solidworks',
  ]) {
    assert.match(
      src,
      new RegExp(`case\\s+['"]${extraKey}['"]\\s*:`),
      `BrandIcon.tsx must render inline SVG for "${extraKey}"`,
    )
  }
  for (const coreKey of ['linear', 'notion', 'filesystem', 'unsloth', 'github']) {
    assert.match(
      src,
      new RegExp(`case\\s+['"]${coreKey}['"]\\s*:`),
      `BrandIcon.tsx must keep inline SVG for "${coreKey}"`,
    )
  }
})

test('UnifiedPluginInstaller, AppsTools, McpStarterCatalogGrid, and McpExtensionsGallery honor DESIGN.md and wiring contracts', () => {
  const installerSrc = readWeb('components/UnifiedPluginInstaller.tsx')
  const appsToolsSrc = readWeb('components/AppsTools.tsx')
  const gridSrc = readWeb('components/McpStarterCatalogGrid.tsx')
  const gallerySrc = readWeb('components/McpExtensionsGallery.tsx')

  // Zero inline style={{}} across our components
  for (const [label, src] of [
    ['UnifiedPluginInstaller.tsx', installerSrc],
    ['AppsTools.tsx', appsToolsSrc],
    ['McpStarterCatalogGrid.tsx', gridSrc],
    ['McpExtensionsGallery.tsx', gallerySrc],
  ]) {
    assert.doesNotMatch(src, /\bstyle\s*=\s*\{/, `${label} must not use inline style={{}}`)
  }

  // Unified installer exports & wiring
  assert.match(installerSrc, /export\s*\{[^}]*\bdetectPluginPasteInput\b/)
  assert.match(installerSrc, /parseMcpServersJsonSnippet/)
  assert.match(installerSrc, /McpbDropzone/)
  assert.match(installerSrc, /Self-host on Hub/)
  assert.match(installerSrc, /Docker container isolation/)

  // AppsTools top CTA & preserved 4 tabs
  assert.match(appsToolsSrc, /Add plugin or connector/)
  assert.match(appsToolsSrc, /UnifiedPluginInstaller/)
  assert.match(appsToolsSrc, /OrgImportDialog/)

  // Catalog grid filter pills & hosting tags
  assert.match(gridSrc, /CATALOG_FILTER_TABS/)
  assert.match(gridSrc, /1-click OAuth/)
  assert.match(gridSrc, /Runs on Hub · works on phone/)
  assert.match(gridSrc, /Add & self-host on Hub/)

  // Gallery live hub status, 1-click Test, and hosting/isolation controls
  assert.match(gallerySrc, /getHostedMcpStatus/)
  assert.match(gallerySrc, /testHostedMcpServer/)
  assert.match(gallerySrc, /saveHostedMcpServer/)
  assert.match(gallerySrc, /Self-hosted on Hub/)
  assert.match(gallerySrc, /Hosting &amp; isolation/)
  assert.match(gallerySrc, /Hub-hosted \(all devices &amp; phone\)/)

  // Redacted CLI arg guard, JSONC fallback, and mobile-safe tabs (#11, #15, #18)
  assert.match(installerSrc, /redactedArgIndices/)
  assert.match(installerSrc, /\[REDACTED\]/)
  assert.match(installerSrc, /stripJsonComments/)
  assert.match(installerSrc, /Paste URL or JSON/)
  assert.match(installerSrc, /Upload \.mcpb/)

  const legalSrc = readWeb('components/LegalModal.tsx')
  assert.doesNotMatch(legalSrc, /\bstyle\s*=\s*\{/, 'LegalModal.tsx must not use inline style={{}}')
  assert.match(legalSrc, /legal-tabs/)
  assert.match(legalSrc, />License<\/TabsTrigger>/)

  const primitivesCss = readWeb('styles/primitives.css')
  assert.match(primitivesCss, /\.plugin-installer-tabs\s+\.ui-tabs-list/)
  assert.match(primitivesCss, /\.legal-tabs\s+\.ui-tabs-list/)
})
