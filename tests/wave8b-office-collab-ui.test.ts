import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'

import {
  addSheetToWorkbook,
  parseMultiSheetWorkbook,
  replaceSheetInWorkbook,
  sanitizeSheetTabName,
  serializeMultiSheetWorkbook,
} from '../apps/web/src/multi-sheet.ts'
import {
  askAiOnArtifactCommentWithMode,
  bannerFromAiEditFrame,
  buildArtifactExportUrl,
  extractFilenameFromDisposition,
  formatAiPeerActivity,
  formatPeerCursorBadge,
  parseExtendedCollabFrame,
  requestArtifactAiLiveEdit,
  resolveDefaultPptxTheme,
} from '../apps/web/src/artifact-collab-client.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')

function readWeb(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, 'apps/web/src', relPath), 'utf8')
}

describe('Wave 8B multi-sheet workbook helpers', () => {
  it('parses single-sheet CSV without adding delimiters on round-trip', () => {
    const csv = 'Item,Qty,Price\nWidget,3,10\nTotal,=SUM(B2:B2),=B2*C2'
    const wb = parseMultiSheetWorkbook(csv, 'Budget')
    assert.equal(wb.format, 'single')
    assert.equal(wb.sheets.length, 1)
    assert.equal(wb.sheets[0]?.name, 'Budget')
    assert.equal(wb.sheets[0]?.csv, csv)
    assert.equal(serializeMultiSheetWorkbook(wb), csv)
  })

  it('parses delimited multi-sheet workbooks and preserves untouched sheets on edit', () => {
    const raw = [
      '--- sheet: Summary ---',
      'Metric,Value',
      'ARR,120000',
      '--- sheet: Regional Breakdown ---',
      'Region,Revenue',
      'North America,70000',
      'EMEA,50000',
    ].join('\n')

    const wb = parseMultiSheetWorkbook(raw)
    assert.equal(wb.format, 'delimited')
    assert.equal(wb.sheets.length, 2)
    assert.equal(wb.sheets[0]?.name, 'Summary')
    assert.equal(wb.sheets[1]?.name, 'Regional Breakdown')
    assert.equal(wb.sheets[0]?.csv, 'Metric,Value\nARR,120000')
    assert.equal(wb.sheets[1]?.csv, 'Region,Revenue\nNorth America,70000\nEMEA,50000')

    const updated = replaceSheetInWorkbook(
      wb,
      1,
      'Region,Revenue\nNorth America,75000\nEMEA,50000',
    )
    const serialized = serializeMultiSheetWorkbook(updated)
    assert.match(serialized, /--- sheet: Summary ---\nMetric,Value\nARR,120000/)
    assert.match(serialized, /--- sheet: Regional Breakdown ---\nRegion,Revenue\nNorth America,75000/)
  })

  it('parses JSON workbook objects with csv or rows arrays', () => {
    const jsonRaw = JSON.stringify({
      sheets: [
        { name: 'KPIs', csv: 'Metric,Target\nNPS,72' },
        {
          name: 'Q4 Plan',
          rows: [
            ['Owner', 'Budget'],
            ['Alice', 45000],
          ],
        },
      ],
    })
    const wb = parseMultiSheetWorkbook(jsonRaw)
    assert.equal(wb.format, 'json')
    assert.equal(wb.sheets.length, 2)
    assert.equal(wb.sheets[0]?.name, 'KPIs')
    assert.equal(wb.sheets[1]?.name, 'Q4 Plan')
    assert.equal(wb.sheets[1]?.csv, 'Owner,Budget\nAlice,45000')

    const roundTrip = parseMultiSheetWorkbook(serializeMultiSheetWorkbook(wb))
    assert.equal(roundTrip.format, 'json')
    assert.equal(roundTrip.sheets[1]?.csv, 'Owner,Budget\nAlice,45000')
  })

  it('promotes single-sheet CSV to multi-sheet when adding a new tab and sanitizes names', () => {
    assert.equal(sanitizeSheetTabName('Q1/Q2: [Sales]*?', 0), 'Q1Q2 Sales')
    assert.equal(sanitizeSheetTabName('   ', 2), 'Sheet 3')
    assert.equal(sanitizeSheetTabName('A'.repeat(60), 0).length, 31)

    const single = parseMultiSheetWorkbook('A,B\n1,2', 'Summary')
    const twoTabs = addSheetToWorkbook(single, 'Details')
    assert.equal(twoTabs.format, 'delimited')
    assert.equal(twoTabs.sheets.length, 2)
    assert.equal(twoTabs.sheets[0]?.name, 'Summary')
    assert.equal(twoTabs.sheets[1]?.name, 'Details')
    assert.match(serializeMultiSheetWorkbook(twoTabs), /^--- sheet: Summary ---\nA,B\n1,2\n--- sheet: Details ---/)
  })

  it('parses hostile repeated-dash lines in linear time without backtracking', () => {
    const hostile = `${'-'.repeat(40_000)} sheet: attack\nA,B\n1,2`
    const started = Date.now()
    const wb = parseMultiSheetWorkbook(hostile)
    const elapsed = Date.now() - started
    assert.ok(elapsed < 500, `parser took ${elapsed}ms`)
    assert.equal(wb.format, 'single')
  })
})

describe('Wave 8B native Office export & live AI collab client helpers', () => {
  it('builds exact Wave 8A native export URLs for stored and shared artifacts', () => {
    assert.equal(
      buildArtifactExportUrl('art-1', 'xlsx'),
      '/api/artifacts/art-1/export?format=xlsx',
    )
    assert.equal(
      buildArtifactExportUrl('art-1', 'pptx', { theme: 'dark' }),
      '/api/artifacts/art-1/export?format=pptx&theme=dark',
    )
    assert.equal(
      buildArtifactExportUrl('art-1', 'pptx', { theme: 'light', version: 4 }),
      '/api/artifacts/art-1/export?format=pptx&version=4&theme=light',
    )
    assert.equal(
      buildArtifactExportUrl('art-1', 'docx'),
      '/api/artifacts/art-1/export?format=docx',
    )
    assert.equal(
      buildArtifactExportUrl('art-1', 'pptx', { shareToken: 'tok/9', theme: 'dark' }),
      '/api/artifacts/shared/tok%2F9/export?format=pptx&theme=dark',
    )
  })

  it('maps surface themes to default PowerPoint export themes', () => {
    assert.equal(resolveDefaultPptxTheme('light'), 'light')
    assert.equal(resolveDefaultPptxTheme('dark'), 'dark')
    assert.equal(resolveDefaultPptxTheme('oled'), 'dark')
    assert.equal(resolveDefaultPptxTheme(undefined), 'dark')
  })

  it('parses extended Wave 8A WebSocket frames including ai.edit and AI virtual peers', () => {
    const aiEdit = parseExtendedCollabFrame(
      JSON.stringify({
        type: 'ai.edit',
        status: 'applied',
        aiClientId: 'ai-1',
        label: 'AI Co-editor',
        activity: 'Editing B2:D6',
        cursor: { kind: 'sheet', row: 1, col: 1, endRow: 5, endCol: 3, ref: 'B2:D6' },
        checkpointVersion: 3,
        appliedVersion: 4,
        revision: 12,
        summary: 'AI updated 4 cells',
      }),
    )
    assert.ok(aiEdit && aiEdit.type === 'ai.edit')
    assert.equal(aiEdit.status, 'applied')
    assert.equal(aiEdit.checkpointVersion, 3)
    assert.equal(aiEdit.appliedVersion, 4)

    const banner = bannerFromAiEditFrame(aiEdit)
    assert.equal(banner.status, 'applied')
    assert.equal(banner.summary, 'AI updated 4 cells')
    assert.equal(banner.checkpointVersion, 3)

    const presence = parseExtendedCollabFrame(
      JSON.stringify({
        type: 'presence',
        peers: [
          {
            clientId: 'ai-1',
            userId: 'ai-peer',
            name: 'AI',
            initials: 'AI',
            status: 'editing',
            isAi: true,
            activity: 'Updating 3D casing',
            cursor: { kind: 'model3d', partId: 'outer_casing' },
            canEdit: true,
          },
        ],
      }),
    )
    assert.ok(presence && presence.type === 'presence')
    assert.equal(presence.peers[0]?.isAi, true)
    assert.equal(presence.peers[0]?.activity, 'Updating 3D casing')

    assert.equal(parseExtendedCollabFrame('not-json{'), null)
    assert.equal(parseExtendedCollabFrame(JSON.stringify({ type: 'unknown.frame' })), null)
    assert.equal(
      parseExtendedCollabFrame(
        JSON.stringify({
          type: 'cell.updated',
          row: '__proto__',
          col: 0,
          value: 'polluted',
          revision: 1,
        }),
      ),
      null,
    )
    const hostileAi = parseExtendedCollabFrame(
      JSON.stringify({
        type: 'ai.edit',
        status: 'applied',
        aiClientId: 'ai-1',
        label: 'AI',
        checkpointVersion: '../../admin',
      }),
    )
    assert.ok(hostileAi && hostileAi.type === 'ai.edit')
    assert.equal(hostileAi.checkpointVersion, null)
  })

  it('formats collaborator cursor badges across all 7 artifact kinds and AI activity labels', () => {
    assert.equal(
      formatPeerCursorBadge({ kind: 'sheet', row: 1, col: 1, endRow: 5, endCol: 3, ref: 'B2:D6' }),
      'B2:D6',
    )
    assert.equal(
      formatPeerCursorBadge({ kind: 'document', startLine: 10, endLine: 14 }),
      'L10–L14',
    )
    assert.equal(formatPeerCursorBadge({ kind: 'slides', slideIndex: 2 }), 'Slide 3')
    assert.equal(formatPeerCursorBadge({ kind: 'model3d', partId: 'top_lid' }), 'top_lid')
    assert.equal(formatPeerCursorBadge({ kind: 'app', pinRef: 'pin:24.5,61.0' }), 'pin:24.5,61.0')
    assert.equal(formatPeerCursorBadge({ kind: 'svg' }), 'Live preview')
    assert.equal(formatPeerCursorBadge({ kind: 'chart', series: 'ARR' }), 'ARR')

    assert.equal(
      formatAiPeerActivity({ name: 'AI', activity: 'Editing B2:D6', cursor: null }),
      'AI · Editing B2:D6',
    )
    assert.equal(
      formatAiPeerActivity({ name: 'AI', activity: 'AI · Rewriting section 2', cursor: null }),
      'AI · Rewriting section 2',
    )
    assert.equal(
      formatAiPeerActivity({
        name: 'AI',
        activity: undefined,
        cursor: { kind: 'slides', slideIndex: 1 },
      }),
      'AI · Slide 2',
    )
  })

  it('extracts filenames from Content-Disposition cleanly', () => {
    assert.equal(
      extractFilenameFromDisposition('attachment; filename="quarterly-deck.pptx"', 'export.bin'),
      'quarterly-deck.pptx',
    )
    assert.equal(
      extractFilenameFromDisposition("attachment; filename*=UTF-8''Q4%20Budget.xlsx", 'export.bin'),
      'Q4 Budget.xlsx',
    )
    assert.equal(extractFilenameFromDisposition(null, 'fallback.docx'), 'fallback.docx')
  })

  it('sends Wave 8A live AI co-edit and comment ask-ai mode payloads with CSRF headers', async () => {
    const calls: Array<{ url: string; method: string; csrf: string | null; body: unknown }> = []
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === '/api/auth/csrf') {
        return new Response(JSON.stringify({ csrfToken: 'csrf-test-token' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      const headers = new Headers(init?.headers)
      calls.push({
        url,
        method: init?.method ?? 'GET',
        csrf: headers.get('x-csrf-token'),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      })
      if (url.endsWith('/collab/ai-edit')) {
        return new Response(
          JSON.stringify({
            applied: true,
            conflict: false,
            checkpointVersion: 2,
            appliedVersion: 3,
            revision: 9,
            content: 'Item,Total\nWidget,150',
            summary: 'AI updated 2 cells',
            rebased: false,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          comment: { id: 'c1', status: 'resolved', aiSummary: 'Applied live' },
          currentContent: 'old',
          proposedContent: 'new',
          applied: true,
          conflict: false,
          checkpointVersion: 3,
          appliedVersion: 4,
          revision: 10,
          rebased: false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    try {
      const liveRes = await requestArtifactAiLiveEdit('art-1', {
        instruction: 'Increase Q4 targets by 10%',
        baseRevision: 8,
      })
      assert.equal(liveRes.applied, true)
      assert.equal(liveRes.checkpointVersion, 2)
      assert.equal(liveRes.summary, 'AI updated 2 cells')

      const askRes = await askAiOnArtifactCommentWithMode('art-1', 'c1', {
        deviceId: 'dev-1',
        mode: 'live',
      })
      assert.equal(askRes.applied, true)
      assert.equal(askRes.checkpointVersion, 3)

      assert.equal(calls.length, 2)
      assert.equal(calls[0]?.url, '/api/artifacts/art-1/collab/ai-edit')
      assert.equal(calls[0]?.method, 'POST')
      assert.equal(calls[0]?.csrf, 'csrf-test-token')
      assert.deepEqual(calls[0]?.body, {
        instruction: 'Increase Q4 targets by 10%',
        baseRevision: 8,
      })
      assert.equal(calls[1]?.url, '/api/artifacts/art-1/comments/c1/ask-ai')
      assert.deepEqual(calls[1]?.body, { deviceId: 'dev-1', mode: 'live' })
    } finally {
      globalThis.fetch = originalFetch
    }
  })
})

describe('Wave 8B UI component integration contracts', () => {
  it('ArtifactCollabBar renders AI virtual peers, Work with AI live prompt bar, and 1-click Undo banner', () => {
    const src = readWeb('components/ArtifactCollabBar.tsx')
    assert.match(src, /artifacts-studio\.css/)
    assert.match(src, /peer\.isAi/)
    assert.match(src, /name="sparkles"/)
    assert.match(src, /StatusDot/)
    assert.match(src, /Work with AI live/)
    assert.match(src, /Live co-edit/)
    assert.match(src, /Review first/)
    assert.match(src, /onUndoAiCheckpoint/)
    assert.match(src, /Undo/)
  })

  it('ArtifactCommentsPanel supports Live co-edit vs Review first mode for Ask AI', () => {
    const src = readWeb('components/ArtifactCommentsPanel.tsx')
    assert.match(src, /Live co-edit/)
    assert.match(src, /Review first/)
    assert.match(src, /mode:\s*canEdit \? aiMode : 'suggest'|mode:\s*aiMode/)
  })

  it('RichArtifactViews supports multi-sheet tabs, AI peer cell highlighting, and slide/doc live presence', () => {
    const src =
      readWeb('components/RichArtifactViews.tsx') +
      '\n' +
      readWeb('components/RichSheetEditor.tsx')
    assert.match(src, /parseMultiSheetWorkbook/)
    assert.match(src, /studio-sheet-tabs/)
    assert.match(src, /sheet-cell-ai-peer/)
    assert.match(src, /slides-peer-strip/)
    assert.match(src, /artifact-view-peer-strip/)
  })

  it('ArtifactLibrary and Artifacts expose native Excel (.xlsx), PowerPoint (.pptx dark/light), and Word (.docx) exports + live AI Undo', () => {
    const librarySrc = readWeb('components/ArtifactLibrary.tsx')
    const panelSrc = readWeb('components/Artifacts.tsx')

    assert.match(librarySrc, /Export Excel \(\.xlsx\)/)
    assert.match(librarySrc, /Export PowerPoint \(\.pptx\)/)
    assert.match(librarySrc, /Export Word \(\.docx\)/)
    assert.match(librarySrc, /parseExtendedCollabFrame/)
    assert.match(librarySrc, /requestArtifactAiLiveEdit/)
    assert.match(librarySrc, /askAiOnArtifactCommentWithMode/)
    assert.match(librarySrc, /handleUndoAiCheckpoint/)

    assert.match(panelSrc, /PowerPoint \(\.pptx — Dark\)/)
    assert.match(panelSrc, /PowerPoint \(\.pptx — Light\)/)
    assert.match(panelSrc, /Excel workbook \(\.xlsx\)/)
    assert.match(panelSrc, /Word document \(\.docx\)/)
  })

  it('Model3dWorkspace connects live collab WebSocket and renders ArtifactCollabBar for 3D co-editing', () => {
    const src = readWeb('components/Model3dWorkspace.tsx')
    assert.match(src, /ArtifactCollabBar/)
    assert.match(src, /artifactCollabSocketUrl/)
    assert.match(src, /parseExtendedCollabFrame/)
    assert.match(src, /requestArtifactAiLiveEdit/)
    assert.match(src, /kind:\s*'model3d'/)
  })
})
