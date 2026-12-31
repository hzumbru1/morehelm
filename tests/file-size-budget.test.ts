/**
 * File-size budget ratchet guard.
 *
 * Keeps new TypeScript/TSX modules small, focused, and easy to review:
 *   - Any NEW file under `apps/server/src`, `apps/web/src`, or
 *     `packages/shared/src` MUST be `<= 600` lines.
 *   - Pre-existing large files (`> 600` lines) are pinned in
 *     `LEGACY_LINE_CEILINGS` at `baseline + 25` lines so small bugfixes fit
 *     without friction while preventing uncontrolled monolith growth.
 *   - When a legacy file is refactored down to `<= 600` lines, remove its entry
 *     from `LEGACY_LINE_CEILINGS` so its ceiling permanently ratchets to 600.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export const MAX_NEW_FILE_LINES = 600
export const LEGACY_HEADROOM_LINES = 25

/**
 * Legacy ceiling map (`baselineLines + 25`). Sorted alphabetically by POSIX path.
 * Never add new files here — split new work into cohesive <= 600-line modules.
 */
export const LEGACY_LINE_CEILINGS: Readonly<Record<string, number>> = {
  'apps/server/src/acp/acp.ts': 3161,
  'apps/server/src/acp/session-pool.ts': 691,
  'apps/server/src/agent-browser/cdp-client.ts': 1472,
  'apps/server/src/agent-browser/session-manager.ts': 880,
  'apps/server/src/app.ts': 1238,
  'apps/server/src/artifact-collab.ts': 2090,
  'apps/server/src/artifact-export.ts': 1901,
  'apps/server/src/audit.ts': 644,
  'apps/server/src/auth.ts': 752,
  'apps/server/src/backup.ts': 1090,
  'apps/server/src/browser-bridge.ts': 1278,
  'apps/server/src/cad-runner.ts': 1655,
  'apps/server/src/checkpoints.ts': 1589,
  'apps/server/src/computer-use.ts': 923,
  'apps/server/src/connector-mcp-proxy.ts': 750,
  'apps/server/src/conversation-cold-archive.ts': 740,
  'apps/server/src/data-owners.ts': 824,
  'apps/server/src/db.ts': 3170,
  'apps/server/src/device/mcp.ts': 646,
  'apps/server/src/device/open-terminal.ts': 2348,
  'apps/server/src/hosted-mcp-runner.ts': 1856,
  'apps/server/src/local-providers.ts': 1961,
  'apps/server/src/mcp.ts': 1491,
  'apps/server/src/member-cleanup.ts': 749,
  'apps/server/src/memories.ts': 740,
  'apps/server/src/notifications.ts': 995,
  'apps/server/src/oauth-connectors.ts': 993,
  'apps/server/src/oauth-dcr.ts': 690,
  'apps/server/src/office-doc-docx.ts': 714,
  'apps/server/src/office-extract.ts': 1359,
  'apps/server/src/offline-queue.ts': 783,
  'apps/server/src/oidc.ts': 829,
  'apps/server/src/open-terminal-provisioner.ts': 708,
  'apps/server/src/openchamber-provisioner.ts': 1067,
  'apps/server/src/org-governance.ts': 1032,
  'apps/server/src/preview/port-scanner.ts': 719,
  'apps/server/src/project-rag.ts': 673,
  'apps/server/src/remote-access.ts': 765,
  'apps/server/src/routes/agent-browser.ts': 863,
  'apps/server/src/routes/artifact-collab.ts': 2291,
  'apps/server/src/routes/artifacts.ts': 1718,
  'apps/server/src/routes/auth.ts': 1088,
  'apps/server/src/routes/browser-bridge.ts': 841,
  'apps/server/src/routes/cad.ts': 843,
  'apps/server/src/routes/chat.ts': 4780,
  'apps/server/src/routes/computer-use.ts': 653,
  'apps/server/src/routes/connector-mcp-proxy.ts': 1213,
  'apps/server/src/routes/conversations.ts': 3216,
  'apps/server/src/routes/device-grants.ts': 1146,
  'apps/server/src/routes/devices.ts': 2098,
  'apps/server/src/routes/ephemeral.ts': 1210,
  'apps/server/src/routes/local-providers.ts': 836,
  'apps/server/src/routes/mcp.ts': 4118,
  'apps/server/src/routes/members.ts': 1100,
  'apps/server/src/routes/oauth-connectors.ts': 908,
  'apps/server/src/routes/org-skills.ts': 753,
  'apps/server/src/routes/pending-slices.ts': 1008,
  'apps/server/src/routes/projects.ts': 833,
  'apps/server/src/routes/providers.ts': 1388,
  'apps/server/src/routes/provision.ts': 803,
  'apps/server/src/routes/scheduled-tasks.ts': 629,
  'apps/server/src/routes/scim.ts': 2151,
  'apps/server/src/routes/shared-models.ts': 1499,
  'apps/server/src/routes/system.ts': 766,
  'apps/server/src/routes/workspaces.ts': 1263,
  'apps/server/src/scheduled-tasks.ts': 755,
  'apps/server/src/settings.ts': 1988,
  'apps/server/src/shared-models.ts': 829,
  'apps/server/src/ssrf.ts': 1163,
  'apps/server/src/transcribe.ts': 881,
  'apps/web/src/App.tsx': 3113,
  'apps/web/src/api.ts': 6525,
  'apps/web/src/artifact-collab-client.ts': 841,
  'apps/web/src/components/Account.tsx': 988,
  'apps/web/src/components/AddModelsDialog.tsx': 829,
  'apps/web/src/components/ArtifactCommentsPanel.tsx': 652,
  'apps/web/src/components/ArtifactLibrary.tsx': 2316,
  'apps/web/src/components/Artifacts.tsx': 2843,
  'apps/web/src/components/BrandIcon.tsx': 691,
  'apps/web/src/components/Browser.tsx': 910,
  'apps/web/src/components/Chat.tsx': 6200,
  'apps/web/src/components/ComposerSetup.tsx': 739,
  'apps/web/src/components/ConversationList.tsx': 824,
  'apps/web/src/components/DesktopLive.tsx': 839,
  'apps/web/src/components/DeviceSharing.tsx': 1031,
  'apps/web/src/components/Devices.tsx': 1763,
  'apps/web/src/components/FirstRunWizard.tsx': 1459,
  'apps/web/src/components/GitDiffPane.tsx': 749,
  'apps/web/src/components/Help.tsx': 838,
  'apps/web/src/components/Login.tsx': 667,
  'apps/web/src/components/MarkdownView.tsx': 778,
  'apps/web/src/components/McpExtensionsGallery.tsx': 2418,
  'apps/web/src/components/Model3dViewer.tsx': 2600,
  'apps/web/src/components/Model3dWorkspace.tsx': 680,
  'apps/web/src/components/NewChatCanvas.tsx': 1319,
  'apps/web/src/components/OAuthConnectorsPanel.tsx': 823,
  'apps/web/src/components/OfflineDiagrams.tsx': 902,
  'apps/web/src/components/OrgSkillsPlugins.tsx': 687,
  'apps/web/src/components/Projects.tsx': 1137,
  'apps/web/src/components/ProvidersSettings.tsx': 1460,
  'apps/web/src/components/QuickEntry.tsx': 790,
  'apps/web/src/components/RemoteAccessPanel.tsx': 918,
  'apps/web/src/components/RichArtifactViews.tsx': 941,
  'apps/web/src/components/RichDocumentEditor.tsx': 1827,
  'apps/web/src/components/RichSheetEditor.tsx': 1844,
  'apps/web/src/components/RichSlidesEditor.tsx': 1296,
  'apps/web/src/components/ScheduledTasks.tsx': 1002,
  'apps/web/src/components/Settings.tsx': 5396,
  'apps/web/src/components/SharedModelsPanel.tsx': 755,
  'apps/web/src/components/UnifiedPluginInstaller.tsx': 1476,
  'apps/web/src/components/VoiceModeControls.tsx': 1123,
  'apps/web/src/components/Workspace.tsx': 1876,
  'apps/web/src/rich-doc-model.ts': 1667,
  'apps/web/src/rich-sheet-model.ts': 898,
  'apps/web/src/rich-slides-model.ts': 810,
  'apps/web/src/sandboxed-html.ts': 1017,
  'apps/web/src/settings-search.ts': 767,
  'packages/shared/src/artifacts.ts': 1089,
  'packages/shared/src/index.ts': 2252,
  'packages/shared/src/mcp-import.ts': 1116,
  'packages/shared/src/model3d-make.ts': 863,
  'packages/shared/src/sheets.ts': 827,
  'packages/shared/src/xlsx-core.ts': 1089,
}

const SCAN_ROOTS: ReadonlyArray<{ dir: string; exts: readonly string[] }> = [
  { dir: 'apps/server/src', exts: ['.ts'] },
  { dir: 'apps/web/src', exts: ['.ts', '.tsx'] },
  { dir: 'packages/shared/src', exts: ['.ts'] },
]

function walkFiles(absDir: string, exts: readonly string[], out: string[] = []): string[] {
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    const full = join(absDir, entry.name)
    if (entry.isDirectory()) {
      walkFiles(full, exts, out)
    } else if (exts.some((ext) => entry.name.endsWith(ext)) && !entry.name.endsWith('.d.ts')) {
      out.push(full)
    }
  }
  return out
}

export function countSourceLines(content: string): number {
  if (!content) return 0
  return content.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length
}

export function checkFileSizeBudgets(
  files: ReadonlyArray<{ relPath: string; lines: number }>,
  ceilings: Readonly<Record<string, number>> = LEGACY_LINE_CEILINGS,
  maxNewLines = MAX_NEW_FILE_LINES,
): string[] {
  const violations: string[] = []
  const seen = new Map<string, number>()

  for (const { relPath, lines } of files) {
    seen.set(relPath, lines)
    const ceiling = ceilings[relPath]
    if (ceiling === undefined) {
      if (lines > maxNewLines) {
        violations.push(
          `${relPath}: ${lines} lines exceeds the ${maxNewLines}-line budget for new modules (extract focused helper modules instead)`,
        )
      }
    } else if (lines > ceiling) {
      violations.push(
        `${relPath}: ${lines} lines exceeds its legacy ratchet ceiling of ${ceiling} lines (extract a new focused module instead of growing a legacy file)`,
      )
    }
  }

  for (const relPath of Object.keys(ceilings)) {
    const lines = seen.get(relPath)
    if (lines === undefined) {
      violations.push(
        `LEGACY_LINE_CEILINGS entry "${relPath}" no longer exists on disk; remove it to keep the ratchet clean`,
      )
    } else if (lines <= maxNewLines) {
      violations.push(
        `LEGACY_LINE_CEILINGS entry "${relPath}" is now ${lines} lines (<= ${maxNewLines}); remove it so its ceiling ratchets down to ${maxNewLines}`,
      )
    }
  }

  return violations
}

test('all server, web, and shared source files respect the 600-line new-file budget and legacy ratchet ceilings', () => {
  const files: Array<{ relPath: string; lines: number }> = []
  for (const root of SCAN_ROOTS) {
    const absRoot = join(REPO_ROOT, root.dir)
    for (const full of walkFiles(absRoot, root.exts)) {
      const relPath = relative(REPO_ROOT, full).split(sep).join('/')
      const lines = countSourceLines(readFileSync(full, 'utf8'))
      files.push({ relPath, lines })
    }
  }
  files.sort((a, b) => a.relPath.localeCompare(b.relPath))

  assert.ok(files.length > 100, `expected >100 source files to scan, found ${files.length}`)
  const violations = checkFileSizeBudgets(files)
  assert.deepEqual(violations, [], `File-size budget violations:\n${violations.join('\n')}`)
})

test('checkFileSizeBudgets enforces new-file 600-line cap, legacy ceilings, and stale-entry cleanup', () => {
  assert.deepEqual(
    checkFileSizeBudgets(
      [
        { relPath: 'apps/server/src/new-mod.ts', lines: 600 },
        { relPath: 'apps/server/src/legacy.ts', lines: 725 },
      ],
      { 'apps/server/src/legacy.ts': 725 },
    ),
    [],
  )

  const newOverflow = checkFileSizeBudgets(
    [{ relPath: 'apps/server/src/new-monolith.ts', lines: 601 }],
    {},
  )
  assert.equal(newOverflow.length, 1)
  assert.match(newOverflow[0]!, /600-line budget/)

  const legacyOverflow = checkFileSizeBudgets(
    [{ relPath: 'apps/server/src/legacy.ts', lines: 726 }],
    { 'apps/server/src/legacy.ts': 725 },
  )
  assert.equal(legacyOverflow.length, 1)
  assert.match(legacyOverflow[0]!, /legacy ratchet ceiling/)

  const shrunkLegacy = checkFileSizeBudgets(
    [{ relPath: 'apps/server/src/legacy.ts', lines: 580 }],
    { 'apps/server/src/legacy.ts': 725 },
  )
  assert.equal(shrunkLegacy.length, 1)
  assert.match(shrunkLegacy[0]!, /ratchets down to 600/)

  const deletedLegacy = checkFileSizeBudgets([], { 'apps/server/src/deleted.ts': 725 })
  assert.equal(deletedLegacy.length, 1)
  assert.match(deletedLegacy[0]!, /no longer exists/)
})
