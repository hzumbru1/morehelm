import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  SETTINGS_SEARCH_INDEX,
  filterSettingsSearch,
  getVisibleSettingsTabGroups,
} from '../apps/web/src/settings-search.ts'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const WEB_SRC = join(ROOT, 'apps/web/src')

test('getVisibleSettingsTabGroups separates Personal from Admin & Server tabs cleanly per role', () => {
  const fullAdmin = getVisibleSettingsTabGroups({
    canManageMembers: true,
    canSeeInstance: true,
    isDesktop: true,
  })
  assert.equal(fullAdmin.length, 2)
  assert.equal(fullAdmin[0]!.id, 'personal')
  assert.equal(fullAdmin[0]!.label, 'Personal')
  assert.deepEqual(
    fullAdmin[0]!.tabs.map((t) => t.id),
    ['account', 'providers', 'tools', 'desktop'],
  )
  assert.equal(fullAdmin[1]!.id, 'admin')
  assert.equal(fullAdmin[1]!.label, 'Admin & Server')
  assert.deepEqual(
    fullAdmin[1]!.tabs.map((t) => t.id),
    ['remote', 'members', 'workspace', 'instance'],
  )

  // Org admin without instance-admin seat sees People & Workspace, not Remote access or Instance.
  const orgAdmin = getVisibleSettingsTabGroups({
    canManageMembers: true,
    canSeeInstance: false,
    isDesktop: false,
  })
  assert.equal(orgAdmin.length, 2)
  assert.deepEqual(
    orgAdmin[0]!.tabs.map((t) => t.id),
    ['account', 'providers', 'tools'],
  )
  assert.deepEqual(
    orgAdmin[1]!.tabs.map((t) => t.id),
    ['members', 'workspace'],
  )

  // Regular member sees ONLY the Personal group (no Admin & Server section).
  const member = getVisibleSettingsTabGroups({
    canManageMembers: false,
    canSeeInstance: false,
    isDesktop: false,
  })
  assert.equal(member.length, 1)
  assert.equal(member[0]!.id, 'personal')
  assert.deepEqual(
    member[0]!.tabs.map((t) => t.id),
    ['account', 'tools'],
  )

  // Instance-admin-only user sees Personal (Account, Apps & tools) + Admin & Server (Remote access, Instance).
  const instanceOnly = getVisibleSettingsTabGroups({
    canManageMembers: false,
    canSeeInstance: true,
    isDesktop: false,
  })
  assert.equal(instanceOnly.length, 2)
  assert.deepEqual(
    instanceOnly[1]!.tabs.map((t) => t.id),
    ['remote', 'instance'],
  )
})

test('SETTINGS_SEARCH_INDEX includes Remote Access (instance-admin gated) and Hub-hosted Plugins entries', () => {
  const adminVis = { canManageMembers: true, canSeeInstance: true, isDesktop: false }
  const orgAdminVis = { canManageMembers: true, canSeeInstance: false, isDesktop: false }
  const memberVis = { canManageMembers: false, canSeeInstance: false, isDesktop: false }

  for (const query of ['cloudflare tunnel', 'tailscale funnel', 'remote access', 'public url']) {
    const adminHits = filterSettingsSearch(query, adminVis)
    assert.ok(
      adminHits.some((entry) => entry.tab === 'remote'),
      `expected "${query}" to match the remote tab for instance admin`,
    )
    assert.equal(
      filterSettingsSearch(query, orgAdminVis).some((entry) => entry.tab === 'remote'),
      false,
      `"${query}" remote entries must be hidden from non-instance-admins`,
    )
    assert.equal(
      filterSettingsSearch(query, memberVis).some((entry) => entry.tab === 'remote'),
      false,
      `"${query}" remote entries must be hidden from regular members`,
    )
  }

  const hostedHits = filterSettingsSearch('hub-hosted plugins', memberVis)
  assert.ok(
    hostedHits.some((entry) => entry.tab === 'tools' && entry.subTab === 'mcp'),
    'expected "hub-hosted plugins" search to point to tools -> mcp',
  )
  assert.ok(
    SETTINGS_SEARCH_INDEX.some((entry) => entry.tab === 'remote'),
    'SETTINGS_SEARCH_INDEX must include remote tab entries',
  )
})

test('Settings defaults to Personal (account), wires RemoteAccessPanel, and App wires connection recovery + Admin shortcut + Chat recovery callbacks', () => {
  const settingsSrc = readFileSync(join(WEB_SRC, 'components/Settings.tsx'), 'utf8')
  const appSrc = readFileSync(join(WEB_SRC, 'App.tsx'), 'utf8')
  const remotePanelPath = join(WEB_SRC, 'components/RemoteAccessPanel.tsx')
  const remoteApiPath = join(WEB_SRC, 'remote-access-api.ts')

  assert.ok(existsSync(remoteApiPath), 'apps/web/src/remote-access-api.ts must exist')
  assert.ok(existsSync(remotePanelPath), 'apps/web/src/components/RemoteAccessPanel.tsx must exist')

  // Default Settings tab is Personal ('account').
  assert.match(settingsSrc, /const defaultTab:\s*SettingsTab\s*=\s*'account'/)
  assert.match(settingsSrc, /import\s+\{\s*RemoteAccessPanel\s*\}\s+from\s+'\.\/RemoteAccessPanel\.js'/)
  assert.match(settingsSrc, /'remote'/)
  assert.match(settingsSrc, /getVisibleSettingsTabGroups/)

  // RemoteAccessPanel composes ui primitives cleanly with all 4 modes and public exposure MFA gate.
  const remotePanelSrc = readFileSync(remotePanelPath, 'utf8')
  assert.ok(!remotePanelSrc.includes('dangerouslySetInnerHTML'))
  assert.match(remotePanelSrc, /tailscale_funnel/)
  assert.match(remotePanelSrc, /cloudflare_named/)
  assert.match(remotePanelSrc, /cloudflare_quick/)
  assert.match(remotePanelSrc, /allowWithoutMfa/)
  assert.match(remotePanelSrc, /ReauthFields/)
  assert.match(remotePanelSrc, /from '\.\.\/ui\/index\.js'/)

  // App wires useConnectionRecovery, fresh device health on resume, Chat error callbacks, and Admin footer shortcut.
  assert.match(appSrc, /useConnectionRecovery/)
  assert.match(appSrc, /getFreshDeviceHealth/)
  assert.match(appSrc, /onOpenSubscriptions=/)
  assert.match(appSrc, /onOpenModels=/)
  assert.match(appSrc, /onOpenRemoteAccess=/)
  assert.match(appSrc, /OPEN_SETTINGS_TAB_EVENT/)
  assert.match(appSrc, /aria-label="Admin"/)
  assert.match(appSrc, /const defaultSettingsTab:\s*SettingsTab\s*=\s*'account'/)
})
