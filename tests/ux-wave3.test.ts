import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  SETTINGS_SEARCH_INDEX,
  filterSettingsSearch,
  isSettingsSearchShortcut,
} from '../apps/web/src/settings-search.ts'
import {
  PROVIDER_PRESETS,
  filterProviderPresets,
  resolveDeviceSourceSyncStatus,
  resolveProviderPresetStatus,
} from '../apps/web/src/provider-presets.ts'

const PROJECT_ROOT = fileURLToPath(new URL('../', import.meta.url))
const WEB_SRC = join(PROJECT_ROOT, 'apps/web/src')

function readWeb(rel: string): string {
  return readFileSync(join(WEB_SRC, rel), 'utf8')
}

/* ----------------------------------------------------- Settings Search ---- */

test('SETTINGS_SEARCH_INDEX covers every Settings tab with unique ids and target anchors', () => {
  assert.ok(SETTINGS_SEARCH_INDEX.length >= 24, 'expected comprehensive Settings search index')
  const ids = new Set<string>()
  const tabs = new Set<string>()
  for (const entry of SETTINGS_SEARCH_INDEX) {
    assert.ok(!ids.has(entry.id), `duplicate search entry id: ${entry.id}`)
    ids.add(entry.id)
    tabs.add(entry.tab)
    assert.ok(entry.targetId.length > 0, `missing targetId for ${entry.id}`)
    assert.ok(entry.title.length > 0, `missing title for ${entry.id}`)
  }
  for (const expectedTab of [
    'account',
    'members',
    'providers',
    'tools',
    'workspace',
    'instance',
    'desktop',
  ]) {
    assert.ok(tabs.has(expectedTab), `missing search entries for tab "${expectedTab}"`)
  }
})

test('filterSettingsSearch matches across tabs, ranks title matches, and enforces role gates', () => {
  const adminOpts = { canManageMembers: true, canSeeInstance: true, isDesktop: true }
  const memberOpts = { canManageMembers: false, canSeeInstance: false, isDesktop: false }

  assert.deepEqual(filterSettingsSearch('   ', adminOpts), [])

  const totpHits = filterSettingsSearch('totp', memberOpts)
  assert.ok(totpHits.length >= 1)
  assert.equal(totpHits[0]!.tab, 'account')
  assert.equal(totpHits[0]!.subTab, 'security')

  const retentionHits = filterSettingsSearch('retention', adminOpts)
  assert.ok(retentionHits.length >= 1)
  assert.equal(retentionHits[0]!.tab, 'workspace')
  assert.equal(retentionHits[0]!.subTab, 'governance')

  // Non-admin member cannot see workspace governance or instance entries.
  assert.equal(filterSettingsSearch('retention', memberOpts).length, 0)
  assert.equal(filterSettingsSearch('backup', memberOpts).length, 0)
  assert.equal(filterSettingsSearch('autostart', memberOpts).length, 0)

  // Desktop-only entries appear when isDesktop is true.
  const desktopHits = filterSettingsSearch('shortcuts', adminOpts)
  assert.ok(desktopHits.some((e) => e.tab === 'desktop'))

  // Title prefix match ranks ahead of keyword-only match.
  const mcpHits = filterSettingsSearch('mcp', adminOpts)
  assert.ok(mcpHits.length >= 1)
  assert.equal(mcpHits[0]!.tab, 'tools')
  assert.equal(mcpHits[0]!.subTab, 'mcp')
})

test('isSettingsSearchShortcut triggers on / outside inputs and Cmd/Ctrl+F, never while typing', () => {
  assert.equal(isSettingsSearchShortcut({ key: '/', targetTagName: 'DIV' }), true)
  assert.equal(isSettingsSearchShortcut({ key: '/', targetTagName: 'BUTTON' }), true)
  assert.equal(isSettingsSearchShortcut({ key: '/', targetTagName: 'INPUT' }), false)
  assert.equal(isSettingsSearchShortcut({ key: '/', targetTagName: 'TEXTAREA' }), false)
  assert.equal(isSettingsSearchShortcut({ key: '/', targetTagName: 'SELECT' }), false)
  assert.equal(
    isSettingsSearchShortcut({ key: '/', targetTagName: 'DIV', targetContentEditable: true }),
    false,
  )
  assert.equal(isSettingsSearchShortcut({ key: 'f', metaKey: true, targetTagName: 'DIV' }), true)
  assert.equal(isSettingsSearchShortcut({ key: 'F', ctrlKey: true, targetTagName: 'INPUT' }), true)
  assert.equal(isSettingsSearchShortcut({ key: 'k', metaKey: true, targetTagName: 'DIV' }), false)
})

/* ---------------------------------------------------- Provider Presets ---- */

test('PROVIDER_PRESETS provides Unsloth-parity ~28-32 local and cloud presets with valid URLs', () => {
  assert.ok(
    PROVIDER_PRESETS.length >= 28 && PROVIDER_PRESETS.length <= 34,
    `expected 28-34 presets, got ${PROVIDER_PRESETS.length}`,
  )
  const local = PROVIDER_PRESETS.filter((p) => p.category === 'local')
  const cloud = PROVIDER_PRESETS.filter((p) => p.category === 'cloud')
  assert.ok(local.length >= 6, `expected >= 6 local presets, got ${local.length}`)
  assert.ok(cloud.length >= 20, `expected >= 20 cloud presets, got ${cloud.length}`)

  const ids = new Set<string>()
  for (const preset of PROVIDER_PRESETS) {
    assert.ok(!ids.has(preset.id), `duplicate preset id: ${preset.id}`)
    ids.add(preset.id)
    assert.ok(preset.name.trim().length > 0)
    assert.ok(preset.summary.trim().length > 0)
    if (preset.defaultBaseUrl) {
      assert.match(preset.defaultBaseUrl, /^https?:\/\//, `invalid URL on ${preset.id}`)
    }
  }

  for (const requiredId of [
    'unsloth',
    'ollama',
    'lmstudio',
    'vllm',
    'llamacpp',
    'localai',
    'custom',
    'anthropic',
    'openai',
    'google',
    'openrouter',
    'deepseek',
    'groq',
    'together',
    'fireworks',
    'mistral',
    'xai',
    'perplexity',
    'cohere',
    'cerebras',
    'deepinfra',
    'sambanova',
    'huggingface',
    'nvidia',
    'siliconflow',
    'kimi',
    'zai',
    'qwen',
    'bedrock',
    'azure',
  ]) {
    assert.ok(ids.has(requiredId), `missing required preset "${requiredId}"`)
  }
})

test('filterProviderPresets filters by category and search text cleanly', () => {
  const localOnly = filterProviderPresets(PROVIDER_PRESETS, 'local', '')
  assert.ok(localOnly.every((p) => p.category === 'local'))

  const cloudOnly = filterProviderPresets(PROVIDER_PRESETS, 'cloud', '')
  assert.ok(cloudOnly.every((p) => p.category === 'cloud'))

  const grokHits = filterProviderPresets(PROVIDER_PRESETS, 'all', 'grok')
  assert.equal(grokHits.length, 1)
  assert.equal(grokHits[0]!.id, 'xai')

  const kimiHits = filterProviderPresets(PROVIDER_PRESETS, 'all', 'moonshot')
  assert.equal(kimiHits.length, 1)
  assert.equal(kimiHits[0]!.id, 'kimi')
})

test('unified provider status reports identical Needs sync (warn) across provider grid and device rows', () => {
  const openai = PROVIDER_PRESETS.find((p) => p.id === 'openai')!
  const ollama = PROVIDER_PRESETS.find((p) => p.id === 'ollama')!

  // Key saved on hub, but a remote computer still needs it synced -> Needs sync (warn)
  const gridPending = resolveProviderPresetStatus(openai, {
    configuredServerKeys: new Set(),
    needsSyncServerKeys: new Set(),
    savedKeyIds: new Set(['openai']),
    needsSyncKeyIds: new Set(['openai']),
    activeProviderIds: new Set(),
  })
  const devicePending = resolveDeviceSourceSyncStatus({ canSend: true, sent: false, stale: false })
  assert.deepEqual(gridPending, { state: 'needs_sync', label: 'Needs sync', tone: 'warn' })
  assert.deepEqual(devicePending, { label: 'Needs sync', tone: 'warn' })

  // Key saved and delivered cleanly -> Key saved (ok), device row has no warning badge
  const gridSynced = resolveProviderPresetStatus(openai, {
    configuredServerKeys: new Set(),
    needsSyncServerKeys: new Set(),
    savedKeyIds: new Set(['openai']),
    needsSyncKeyIds: new Set(),
    activeProviderIds: new Set(['openai']),
  })
  assert.deepEqual(gridSynced, { state: 'key_saved', label: 'Key saved', tone: 'ok' })
  assert.equal(resolveDeviceSourceSyncStatus({ canSend: true, sent: true, stale: false }), null)

  // Local server edited after delivery (stale) -> Needs sync (warn) in both places
  const localStaleGrid = resolveProviderPresetStatus(ollama, {
    configuredServerKeys: new Set(['ollama']),
    needsSyncServerKeys: new Set(['ollama']),
    savedKeyIds: new Set(),
    needsSyncKeyIds: new Set(),
    activeProviderIds: new Set(),
  })
  const localStaleDevice = resolveDeviceSourceSyncStatus({ canSend: true, sent: true, stale: true })
  assert.deepEqual(localStaleGrid, { state: 'needs_sync', label: 'Needs sync', tone: 'warn' })
  assert.deepEqual(localStaleDevice, { label: 'Needs sync', tone: 'warn' })
})

/* ------------------------------------------- Wave 3 UI Contract Guards ---- */

test('Area 1: Settings tabs use Icon, header 66-word Hint is removed, search & 3-tab Account are wired', () => {
  const settingsSrc = readWeb('components/Settings.tsx')
  const accountSrc = readWeb('components/Account.tsx')
  const appearanceSrc = readWeb('ui/AppearanceControls.tsx')

  assert.doesNotMatch(
    settingsSrc,
    /Account: appearance, default model, password, 2FA, sessions, custom instructions and memory/,
    'Settings header must not keep the 66-word overview Hint',
  )
  for (const iconName of ['user', 'users', 'cpu', 'plug', 'shield', 'server', 'laptop']) {
    assert.match(
      settingsSrc,
      new RegExp(`<Icon\\s+name=["']${iconName}["']`),
      `Settings tab should include <Icon name="${iconName}" />`,
    )
  }
  assert.match(settingsSrc, /filterSettingsSearch/)
  assert.match(settingsSrc, /isSettingsSearchShortcut/)
  assert.match(settingsSrc, /ui-settings-target-pulse/)

  assert.match(accountSrc, /Preferences/)
  assert.match(accountSrc, /Security &amp; sessions|Security & sessions/)
  assert.match(accountSrc, /Browser &amp; memory|Browser & memory/)
  assert.doesNotMatch(accountSrc, /MV3 extension/)
  assert.doesNotMatch(accountSrc, /apps\/browser-extension/)
  assert.match(accountSrc, /account-appearance-wrap/)

  const memorySrc = readWeb('components/MemoryManager.tsx')
  assert.match(memorySrc, /Require approval before saving memories/)
  assert.match(memorySrc, /requireApproval/)

  assert.match(appearanceSrc, /['"]moon['"]/)
  assert.match(appearanceSrc, /['"]contrast['"]/)
  assert.match(appearanceSrc, /['"]sun['"]/)
  assert.match(appearanceSrc, /<Icon\b/)
})

test('Area 2: Apps & tools tabs show Icons + counts, MCP uses SettingsGroup/SettingsItemRow/Dialog without button soup', () => {
  const appsToolsSrc = readWeb('components/AppsTools.tsx')
  const mcpSrc = readWeb('components/McpExtensionsGallery.tsx')
  const oauthSrc = readWeb('components/OAuthConnectorsPanel.tsx')
  const apSrc = readWeb('components/ActivepiecesPanel.tsx')

  assert.match(appsToolsSrc, /<Icon\s+name="grid"/)
  assert.match(appsToolsSrc, /<Icon\s+name="plug"/)
  assert.match(appsToolsSrc, /<Icon\s+name="sparkles"/)
  assert.match(appsToolsSrc, /<Icon\s+name="package"/)
  assert.match(appsToolsSrc, /settings-tab-count/)

  assert.match(mcpSrc, /SettingsGroup/)
  assert.match(mcpSrc, /SettingsItemRow/)
  assert.match(mcpSrc, /FoldedSection/)
  assert.match(mcpSrc, /StatusDot/)
  assert.match(mcpSrc, /Switch/)
  assert.match(mcpSrc, /DropdownMenu/)
  assert.match(mcpSrc, /Command details/)
  assert.match(mcpSrc, /Delete server/)
  assert.match(mcpSrc, /<Icon\s+name="trash"/)
  assert.match(mcpSrc, /title="Add MCP servers"/)

  assert.match(oauthSrc, /DropdownMenu/)
  assert.match(oauthSrc, /Remove app/)
  assert.match(oauthSrc, /\+ Connect/)
  assert.match(oauthSrc, /Manage/)

  assert.doesNotMatch(apSrc, /<ol\b/, 'Activepieces should replace the <ol> prose wall with a step strip')
  assert.match(apSrc, /ap-steps-strip/)
  assert.match(apSrc, /<Hint\b/)
})

test('Area 3: ProvidersSettings uses 30 presets, Local/Cloud tabs, search filter, and animated probing dots', () => {
  const providersSrc = readWeb('components/ProvidersSettings.tsx')
  const defaultModelSrc = readWeb('components/DefaultModelCard.tsx')

  assert.match(providersSrc, /PROVIDER_PRESETS/)
  assert.match(providersSrc, /filterProviderPresets/)
  assert.match(providersSrc, /resolveProviderPresetStatus/)
  assert.match(providersSrc, /resolveDeviceSourceSyncStatus/)
  assert.match(providersSrc, /StatusDot/)
  assert.match(providersSrc, /state="working"/)
  assert.match(providersSrc, /<Hint\b/)

  assert.match(defaultModelSrc, /StatusDot/)
  assert.match(defaultModelSrc, /state="working"/)
  assert.match(defaultModelSrc, /<Hint\b/)
})

test('Area 4: Automations, Devices, Governance, and FirstRunWizard meet Wave 3 polish contracts', () => {
  const tasksSrc = readWeb('components/ScheduledTasks.tsx')
  const devicesSrc = readWeb('components/Devices.tsx')
  const govSrc = readWeb('components/OrgGovernancePanel.tsx')
  const wizardSrc = readWeb('components/FirstRunWizard.tsx')

  // Automations
  assert.match(tasksSrc, /Automations/)
  assert.match(tasksSrc, /New automation/)
  assert.match(tasksSrc, /SettingsItemRow/)
  assert.match(tasksSrc, /DropdownMenu/)
  assert.match(tasksSrc, /Banner\s+tone="warn"/)
  assert.match(tasksSrc, /<Icon\s+name=(?:"copy"|\{[^}]*'copy')/)
  assert.doesNotMatch(tasksSrc, /docs\/scheduled-tasks\.md/)

  // Devices
  assert.match(devicesSrc, /<Icon\s+name=\{[^}]*'laptop'/)
  assert.match(devicesSrc, /Sandboxed/)
  assert.match(devicesSrc, /<Icon\s+name="shield"/)
  assert.match(devicesSrc, /DropdownMenu/)

  // Governance
  assert.match(govSrc, /1–3650 days · never deletes chats or artifacts\./)
  assert.match(govSrc, /<Hint\b/)
  assert.doesNotMatch(
    govSrc,
    /Compressed chats stay in the list by title;[\s\S]*message search finds them again/,
  )

  // First-Run Wizard
  assert.doesNotMatch(wizardSrc, /You choose it in the next window/)
  assert.match(wizardSrc, /Folder chosen next/)
  assert.match(wizardSrc, /Offline by default/)
})
