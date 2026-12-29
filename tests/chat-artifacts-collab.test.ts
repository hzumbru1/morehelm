import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'

import {
  buildOrgArtifactShareUrl,
  buildPromotableArtifactPayload,
  formatSlideAnchor,
  matchStoredRichArtifact,
  parseSlideAnchor,
  resolvePromotableRichArtifactKind,
  shouldShowArtifactListInPane,
  shouldShowChangedFilesInArtifactsPane,
} from '../apps/web/src/chat-artifact-collab.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..')

function readWeb(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, 'apps/web/src', relPath), 'utf8')
}

describe('Chat Artifacts promotion, matching, and clutter-cleanup helpers', () => {
  it('maps every chat ArtifactKind cleanly to a storable RichArtifactKind', () => {
    assert.equal(resolvePromotableRichArtifactKind('document'), 'document')
    assert.equal(resolvePromotableRichArtifactKind('markdown'), 'document')
    assert.equal(resolvePromotableRichArtifactKind('code'), 'document')
    assert.equal(resolvePromotableRichArtifactKind('sheet'), 'sheet')
    assert.equal(resolvePromotableRichArtifactKind('slides'), 'slides')
    assert.equal(resolvePromotableRichArtifactKind('app'), 'app')
    assert.equal(resolvePromotableRichArtifactKind('html'), 'app')
    assert.equal(resolvePromotableRichArtifactKind('svg'), 'app')
    assert.equal(resolvePromotableRichArtifactKind('model3d'), 'model3d')
  })

  it('builds promotable payloads for markdown, html, svg, and code artifacts cleanly', () => {
    const docPayload = buildPromotableArtifactPayload({
      id: 'm1',
      source: 'message',
      kind: 'markdown',
      language: 'markdown',
      title: 'Snakes: An Overview',
      content: '# Snakes\n\nSnakes are elongated reptiles.',
    })
    assert.equal(docPayload.kind, 'document')
    assert.equal(docPayload.title, 'Snakes: An Overview')
    assert.equal(docPayload.content, '# Snakes\n\nSnakes are elongated reptiles.')

    const codePayload = buildPromotableArtifactPayload({
      id: 'm2',
      source: 'message',
      kind: 'code',
      language: 'typescript',
      title: 'retry.ts',
      content: 'export const retries = 3',
    })
    assert.equal(codePayload.kind, 'document')
    assert.match(codePayload.content, /^```typescript\nexport const retries = 3\n```$/)

    const svgPayload = buildPromotableArtifactPayload({
      id: 'm3',
      source: 'message',
      kind: 'svg',
      language: 'svg',
      title: 'System Diagram',
      content: '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg>',
    })
    assert.equal(svgPayload.kind, 'app')
    assert.ok(svgPayload.content.includes('<svg viewBox="0 0 100 100">'))
    assert.ok(!svgPayload.content.includes('http://') && !svgPayload.content.includes('https://'))
  })

  it('matches inline markdown/html/document chat artifacts to existing stored RichArtifacts', () => {
    const stored = [
      {
        id: 'art-old',
        kind: 'document' as const,
        title: 'Snakes: An Overview',
        currentVersion: 1,
        updatedAt: '2026-12-29T10:00:00Z',
        createdAt: '2026-12-29T10:00:00Z',
      },
      {
        id: 'art-new',
        kind: 'document' as const,
        title: '  snakes: an overview ',
        currentVersion: 3,
        updatedAt: '2026-12-29T12:00:00Z',
        createdAt: '2026-12-29T10:00:00Z',
      },
      {
        id: 'art-app',
        kind: 'app' as const,
        title: 'Latency Calculator',
        currentVersion: 2,
        updatedAt: '2026-12-29T11:00:00Z',
        createdAt: '2026-12-29T11:00:00Z',
      },
    ]

    const mdMatch = matchStoredRichArtifact(
      {
        id: 'msg-1',
        source: 'message',
        kind: 'markdown',
        language: 'markdown',
        title: 'Snakes: An Overview',
        content: '# Snakes',
      },
      stored,
    )
    assert.equal(mdMatch?.id, 'art-new')

    const htmlMatch = matchStoredRichArtifact(
      {
        id: 'msg-2',
        source: 'message',
        kind: 'html',
        language: 'html',
        title: 'Latency Calculator',
        content: '<div>Calc</div>',
      },
      stored,
    )
    assert.equal(htmlMatch?.id, 'art-app')

    // Workspace file previews are never conflated with conversation rich artifacts
    const fileMatch = matchStoredRichArtifact(
      {
        id: 'file-1',
        source: 'file',
        kind: 'markdown',
        language: 'markdown',
        title: 'Snakes: An Overview',
        filePath: 'docs/snakes.md',
        content: '# Snakes',
      },
      stored,
    )
    assert.equal(fileMatch, null)
  })

  it('formats and parses slide comment anchors safely in linear time', () => {
    const anchor = formatSlideAnchor({
      slideIndex: 2,
      slideMarkdown: '# Architecture Rollout\n\n- Phase 1\n- Phase 2',
      title: 'Q4 Deck',
    })
    assert.equal(anchor.anchorKind, 'general')
    assert.equal(anchor.anchorRef, 'slide:3')
    assert.match(anchor.anchorQuote, /Slide 3/)
    assert.match(anchor.anchorQuote, /Architecture Rollout/)

    assert.equal(parseSlideAnchor('slide:3'), 2)
    assert.equal(parseSlideAnchor('slide:1'), 0)
    assert.equal(parseSlideAnchor('slide:0'), null)
    assert.equal(parseSlideAnchor('slide:-1'), null)
    assert.equal(parseSlideAnchor('pin:50%,50%'), null)
    assert.equal(parseSlideAnchor('L10-L15'), null)
  })

  it('hides stray empty Changed files section and redundant single-item list clutter', () => {
    assert.equal(
      shouldShowChangedFilesInArtifactsPane({
        hasSelectedArtifact: true,
        filesCount: 0,
        hasFilesError: false,
      }),
      false,
    )
    assert.equal(
      shouldShowChangedFilesInArtifactsPane({
        hasSelectedArtifact: false,
        filesCount: 0,
        hasFilesError: false,
      }),
      false,
    )
    assert.equal(
      shouldShowChangedFilesInArtifactsPane({
        hasSelectedArtifact: true,
        filesCount: 3,
        hasFilesError: false,
      }),
      false,
    )
    assert.equal(
      shouldShowChangedFilesInArtifactsPane({
        hasSelectedArtifact: false,
        filesCount: 2,
        hasFilesError: false,
      }),
      true,
    )
    assert.equal(
      shouldShowArtifactListInPane({ totalArtifactCount: 1, showChangedFiles: false }),
      false,
    )
    assert.equal(
      shouldShowArtifactListInPane({ totalArtifactCount: 2, showChangedFiles: false }),
      true,
    )
    assert.equal(
      shouldShowArtifactListInPane({ totalArtifactCount: 0, showChangedFiles: false }),
      true,
    )
    assert.equal(
      buildOrgArtifactShareUrl('https://hub.example.com', 'tok/abc+1'),
      'https://hub.example.com/#artifact=tok%2Fabc%2B1',
    )
  })
})

describe('Chat Artifacts right-panel full collab, Share, Comments/@ai & clutter cleanup contracts', () => {
  it('Artifacts.tsx removes redundant cowork-header and wires Share, ArtifactCollabBar, live WS, and ArtifactCommentsPanel', () => {
    const src = readWeb('components/Artifacts.tsx')
    assert.doesNotMatch(src, /className="cowork-header"/, 'redundant Artifacts / Close sub-header must be removed')
    assert.match(src, /ArtifactCollabBar/)
    assert.match(src, /ArtifactCommentsPanel/)
    assert.match(src, /createRichArtifact/)
    assert.match(src, /publishRichArtifact/)
    assert.match(src, /unpublishRichArtifact/)
    assert.match(src, /artifactCollabSocketUrl/)
    assert.match(src, /parseExtendedCollabFrame/)
    assert.match(src, /requestArtifactAiLiveEdit/)
    assert.match(src, /askAiOnArtifactCommentWithMode/)
    assert.match(src, /applyAiArtifactCommentPatch/)
    assert.match(src, /Share with org|Share/)
  })

  it('RichArtifactViews.tsx supports click-to-comment on Document blocks and slide commenting/jumping in SlidesView', () => {
    const src = readWeb('components/RichArtifactViews.tsx')
    assert.match(src, /onRequestComment\?: \(anchor: SlideCommentAnchor\) => void/)
    assert.match(src, /jumpToSlideIndex/)
    assert.match(src, /Comment on slide|Comment \/ @ai/)
    assert.match(src, /handleDocumentClick/)
  })

  it('ArtifactCommentsPanel.tsx parses and formats slide:N anchors cleanly', () => {
    const src = readWeb('components/ArtifactCommentsPanel.tsx')
    assert.match(src, /parseSlideAnchor/)
    assert.match(src, /Slide \$\{/)
  })

  it('ArtifactCollabBar.tsx supports compact mode for narrow Chat right-panel width', () => {
    const src = readWeb('components/ArtifactCollabBar.tsx')
    assert.match(src, /compact\?: boolean/)
    assert.match(src, /artifact-collab-bar-compact/)
  })
})
