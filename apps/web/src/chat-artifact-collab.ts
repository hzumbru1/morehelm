/**
 * Pure helpers for Chat right-panel Artifacts collaboration, seamless
 * inline-to-stored promotion, slide anchoring, org share URL building,
 * and panel clutter cleanup.
 *
 * Kept free of React, DOM, and runtime `@morehelm/shared` imports so Node 26
 * unit tests import and run every function directly.
 */
import type { Artifact, ArtifactKind, RichArtifactKind, RichArtifactSummary } from '@morehelm/shared'

export interface PromotableArtifactPayload {
  kind: RichArtifactKind
  title: string
  content: string
}

export interface SlideCommentAnchor {
  anchorKind: 'general'
  anchorRef: string
  anchorQuote: string
  slideIndex: number
}

const SLIDE_ANCHOR_RE = /^slide:(\d{1,4})$/

/** Map any Chat `ArtifactKind` to its server-storable `RichArtifactKind`. */
export function resolvePromotableRichArtifactKind(kind: ArtifactKind): RichArtifactKind {
  switch (kind) {
    case 'sheet':
      return 'sheet'
    case 'slides':
      return 'slides'
    case 'app':
    case 'html':
    case 'svg':
      return 'app'
    case 'model3d':
      return 'model3d'
    case 'document':
    case 'markdown':
    case 'code':
    default:
      return 'document'
  }
}

/**
 * Build the `createRichArtifact` payload when seamlessly promoting an inline
 * message artifact into a live collaborative, shareable RichArtifact.
 */
export function buildPromotableArtifactPayload(
  artifact: Pick<Artifact, 'kind' | 'title' | 'language' | 'content'>,
): PromotableArtifactPayload {
  const kind = resolvePromotableRichArtifactKind(artifact.kind)
  const title = artifact.title.trim() || 'Untitled artifact'

  if (artifact.kind === 'code') {
    const lang = artifact.language
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_+-]/g, '')
      .slice(0, 32)
    return {
      kind,
      title,
      content: `\`\`\`${lang}\n${artifact.content}\n\`\`\``,
    }
  }

  if (artifact.kind === 'svg') {
    const trimmed = artifact.content.trim()
    const htmlDoc =
      `<!doctype html><meta charset="utf-8">` +
      `<style>html,body{margin:0;padding:16px;min-height:100vh;box-sizing:border-box;display:flex;align-items:center;justify-content:center;background:#161616;}svg{max-width:100%;max-height:calc(100vh - 32px);height:auto;display:block;}</style>` +
      trimmed
    return {
      kind,
      title,
      content: htmlDoc,
    }
  }

  return {
    kind,
    title,
    content: artifact.content,
  }
}

/**
 * Match a message-derived Chat artifact against stored conversation RichArtifacts,
 * mapping `markdown` -> `document` and `html`/`svg` -> `app`, preferring the
 * highest version / newest update when multiple records share the title.
 */
export function matchStoredRichArtifact(
  artifact: Pick<Artifact, 'source' | 'kind' | 'title'> | null | undefined,
  storedItems: readonly RichArtifactSummary[],
): RichArtifactSummary | null {
  if (!artifact || artifact.source !== 'message') return null
  const targetKind = resolvePromotableRichArtifactKind(artifact.kind)
  const needle = artifact.title.trim().toLowerCase()
  if (!needle) return null

  let best: RichArtifactSummary | null = null
  for (const item of storedItems) {
    if (item.kind !== targetKind) continue
    if (item.title.trim().toLowerCase() !== needle) continue
    if (!best) {
      best = item
      continue
    }
    if (
      item.currentVersion > best.currentVersion ||
      (item.currentVersion === best.currentVersion && item.updatedAt > best.updatedAt)
    ) {
      best = item
    }
  }
  return best
}

/** Format a 0-based slide index into a structured `slide:<1-based>` comment anchor. */
export function formatSlideAnchor(input: {
  slideIndex: number
  slideMarkdown: string
  title?: string
}): SlideCommentAnchor {
  const safeIndex = Math.max(0, Math.floor(Number.isFinite(input.slideIndex) ? input.slideIndex : 0))
  const slideNumber = safeIndex + 1
  const firstLine =
    input.slideMarkdown
      .split('\n')
      .map((line) => line.replace(/^#+\s*/, '').replace(/^[-*+]\s+/, '').trim())
      .find((line) => line.length > 0) ?? ''
  const titlePrefix = input.title?.trim() ? `${input.title.trim()} — ` : ''
  const summary = firstLine ? ` — ${firstLine.slice(0, 120)}` : ''
  return {
    anchorKind: 'general',
    anchorRef: `slide:${slideNumber}`,
    anchorQuote: `${titlePrefix}Slide ${slideNumber}${summary}`.slice(0, 400),
    slideIndex: safeIndex,
  }
}

/** Parse a `slide:<N>` anchor ref back into a 0-based slide index, or `null` if invalid. */
export function parseSlideAnchor(anchorRef: string | null | undefined): number | null {
  const trimmed = (anchorRef ?? '').trim()
  if (!trimmed) return null
  const match = SLIDE_ANCHOR_RE.exec(trimmed)
  if (!match) return null
  const oneBased = Number.parseInt(match[1]!, 10)
  if (!Number.isSafeInteger(oneBased) || oneBased < 1 || oneBased > 5000) return null
  return oneBased - 1
}

/**
 * Keep the Chat right-panel Artifacts pane focused on the active artifact:
 * hide the empty "Changed files — No changed files in the workspace right now."
 * clutter, and hide workspace git files while actively reading a rich artifact.
 */
export function shouldShowChangedFilesInArtifactsPane(input: {
  hasSelectedArtifact: boolean
  filesCount: number
  hasFilesError: boolean
}): boolean {
  if (input.hasSelectedArtifact) return false
  return input.filesCount > 0 || input.hasFilesError
}

/**
 * Show the top artifact selector listbox only when there are 0 artifacts
 * (EmptyState), 2+ artifacts to switch between, or visible changed files.
 * For a single artifact, give the document/sheet/app maximum vertical height.
 */
export function shouldShowArtifactListInPane(input: {
  totalArtifactCount: number
  showChangedFiles: boolean
}): boolean {
  if (input.totalArtifactCount === 0) return true
  if (input.totalArtifactCount > 1) return true
  return input.showChangedFiles
}

/** Construct an org-internal artifact share URL for clipboard copy. */
export function buildOrgArtifactShareUrl(origin: string, orgShareToken: string): string {
  const cleanOrigin = origin.endsWith('/') ? origin.slice(0, -1) : origin
  return `${cleanOrigin}/#artifact=${encodeURIComponent(orgShareToken)}`
}
