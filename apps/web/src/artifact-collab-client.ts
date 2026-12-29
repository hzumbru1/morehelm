/**
 * Client helpers & extended Wave 8A/8B contract types for native Office exports
 * (`.xlsx`, `.pptx` dark/light, `.docx`, `.pdf`) and live Team + AI artifact co-editing.
 *
 * Keeps zero runtime `@morehelm/shared` dependencies so both Vite browser builds
 * and Node 26 unit tests import pure helpers directly.
 */
import type { ArtifactComment, RichArtifact, RichArtifactKind } from '@morehelm/shared'

export type ExtendedExportFormat =
  | 'source'
  | 'pdf'
  | 'docx'
  | 'csv'
  | 'xlsx'
  | 'pptx'
  | 'html'
  | 'glb'
  | 'step'
  | 'stl'
  | '3mf'
  | 'py'

export type PptxExportTheme = 'dark' | 'light'
export type LiveAiEditMode = 'live' | 'suggest'

export type LiveArtifactPresenceCursor =
  | { kind: 'document'; startLine: number; endLine: number; quote?: string }
  | {
      kind: 'sheet'
      row: number
      col: number
      endRow?: number
      endCol?: number
      ref?: string
      sheetIndex?: number
      sheetName?: string
    }
  | { kind: 'slides'; slideIndex: number }
  | { kind: 'app'; pinRef?: string }
  | { kind: 'svg'; pinRef?: string }
  | { kind: 'chart'; series?: string }
  | { kind: 'model3d'; partId?: string; parameter?: string }

export interface LiveArtifactCollabPeer {
  clientId: string
  userId: string
  name: string
  initials: string
  status: 'viewing' | 'editing'
  cursor: LiveArtifactPresenceCursor | null
  canEdit: boolean
  isAi?: boolean
  activity?: string
}

export type AiEditStatus = 'started' | 'applied' | 'conflict' | 'failed'

export interface AiEditServerFrame {
  type: 'ai.edit'
  status: AiEditStatus
  aiClientId: string
  label: string
  activity?: string
  cursor?: LiveArtifactPresenceCursor | null
  checkpointVersion?: number | null
  appliedVersion?: number | null
  revision?: number
  summary?: string
  error?: string
}

export interface LiveAiActivityBanner {
  id: string
  status: AiEditStatus
  label: string
  activity?: string
  summary?: string
  error?: string
  checkpointVersion?: number | null
  appliedVersion?: number | null
}

export type ExtendedArtifactCollabServerFrame =
  | {
      type: 'init'
      artifactId: string
      kind: RichArtifactKind
      revision: number
      persistedVersion: number
      content: string
      canEdit: boolean
      orgEditable: boolean
      clientId: string
      peers: LiveArtifactCollabPeer[]
    }
  | {
      type: 'presence'
      peers: LiveArtifactCollabPeer[]
    }
  | {
      type: 'cell.updated'
      row: number
      col: number
      value: string
      ts: number
      clientId: string
      userId?: string
      userName?: string
      revision: number
      isAi?: boolean
      checkpointVersion?: number | null
      summary?: string
    }
  | {
      type: 'doc.synced'
      revision: number
      content: string
      userId: string
      userName: string
      clientId?: string
      rebased?: boolean
      persistedVersion: number
      isAi?: boolean
      checkpointVersion?: number | null
      summary?: string
    }
  | {
      type: 'doc.resync'
      revision: number
      content: string
      reason: 'conflict' | 'stale_revision' | 'external_version'
      persistedVersion: number
    }
  | {
      type: 'version.persisted'
      version: number
      revision: number
      updatedBy: string | null
      updatedAt: string
    }
  | {
      type: 'permissions'
      canEdit: boolean
      orgEditable: boolean
    }
  | {
      type: 'comment.event'
      action: 'created' | 'updated' | 'deleted' | 'ai_proposed' | 'applied'
      comment?: ArtifactComment
      commentId?: string
    }
  | AiEditServerFrame
  | {
      type: 'error'
      message: string
    }
  | { type: 'pong' }

export interface LiveAiEditRequest {
  instruction?: string
  mode?: 'cells' | 'lines' | 'replace'
  cells?: Array<{ row: number; col: number; value: string }>
  content?: string
  baseRevision?: number
  anchorKind?: string
  anchorRef?: string
  anchorQuote?: string
  label?: string
  activity?: string
  cursor?: LiveArtifactPresenceCursor | null
  model?: string
  deviceId?: string
  harness?: string
}

export interface LiveAiEditResponse {
  applied: boolean
  conflict: boolean
  checkpointVersion: number | null
  appliedVersion: number | null
  revision: number
  content: string
  summary: string
  rebased: boolean
  artifact?: RichArtifact
}

export interface LiveAskAiResponse {
  comment: ArtifactComment
  currentContent: string
  proposedContent: string
  applied?: boolean
  conflict?: boolean
  checkpointVersion?: number | null
  appliedVersion?: number | null
  revision?: number
  rebased?: boolean
  artifact?: RichArtifact
}

export interface ArtifactExportOptions {
  version?: number
  theme?: PptxExportTheme
  shareToken?: string
  fallbackFilename?: string
}

const KNOWN_FRAME_TYPES = new Set([
  'init',
  'presence',
  'cell.updated',
  'doc.synced',
  'doc.resync',
  'version.persisted',
  'permissions',
  'comment.event',
  'ai.edit',
  'error',
  'pong',
])

const CSRF_HEADER = 'x-csrf-token'
const CSRF_ERROR = 'invalid_csrf_token'

let cachedCollabCsrfToken: string | null = null

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function colIndexToLetters(col: number): string {
  let n = Math.max(0, Math.floor(col)) + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out || 'A'
}

/** Build exact Wave 8A native export endpoint URL for stored or shared artifacts. */
export function buildArtifactExportUrl(
  artifactId: string,
  format: ExtendedExportFormat,
  opts: ArtifactExportOptions = {},
): string {
  const params = new URLSearchParams({ format })
  if (opts.version !== undefined) params.set('version', String(opts.version))
  if (format === 'pptx' && opts.theme) params.set('theme', opts.theme)
  const base = opts.shareToken
    ? `/api/artifacts/shared/${encodeURIComponent(opts.shareToken)}/export`
    : `/api/artifacts/${encodeURIComponent(artifactId)}/export`
  return `${base}?${params.toString()}`
}

/** Map the active UI surface theme (`dark` | `oled` | `light`) to a PowerPoint export theme. */
export function resolveDefaultPptxTheme(surfaceTheme?: string | null): PptxExportTheme {
  return surfaceTheme === 'light' ? 'light' : 'dark'
}

/** Read current document surface theme cleanly when running in a browser. */
export function readCurrentPptxTheme(): PptxExportTheme {
  if (typeof document === 'undefined') return 'dark'
  return resolveDefaultPptxTheme(document.documentElement.dataset.theme)
}

/** Safely parse any Wave 8A/7 WebSocket collab server frame. Returns `null` on unknown or malformed input. */
export function parseExtendedCollabFrame(raw: string): ExtendedArtifactCollabServerFrame | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') return null
  if (!KNOWN_FRAME_TYPES.has(parsed.type)) return null

  if (parsed.type === 'ai.edit') {
    const status = parsed.status
    if (
      status !== 'started' &&
      status !== 'applied' &&
      status !== 'conflict' &&
      status !== 'failed'
    ) {
      return null
    }
    return {
      type: 'ai.edit',
      status,
      aiClientId: typeof parsed.aiClientId === 'string' ? parsed.aiClientId : 'ai',
      label: typeof parsed.label === 'string' && parsed.label.trim() ? parsed.label.trim() : 'AI',
      activity: typeof parsed.activity === 'string' ? parsed.activity : undefined,
      cursor: isRecord(parsed.cursor)
        ? (parsed.cursor as unknown as LiveArtifactPresenceCursor)
        : null,
      checkpointVersion:
        typeof parsed.checkpointVersion === 'number' ? parsed.checkpointVersion : null,
      appliedVersion: typeof parsed.appliedVersion === 'number' ? parsed.appliedVersion : null,
      revision: typeof parsed.revision === 'number' ? parsed.revision : undefined,
      summary: typeof parsed.summary === 'string' ? parsed.summary : undefined,
      error: typeof parsed.error === 'string' ? parsed.error : undefined,
    }
  }

  return parsed as unknown as ExtendedArtifactCollabServerFrame
}

/** Format a concise human-readable cursor badge across all 7 artifact kinds. */
export function formatPeerCursorBadge(
  cursor: LiveArtifactPresenceCursor | null | undefined,
): string {
  if (!cursor) return ''
  if (cursor.kind === 'sheet') {
    const range =
      cursor.ref ||
      (cursor.endRow !== undefined &&
      cursor.endCol !== undefined &&
      (cursor.endRow !== cursor.row || cursor.endCol !== cursor.col)
        ? `${colIndexToLetters(cursor.col)}${cursor.row + 1}:${colIndexToLetters(cursor.endCol)}${cursor.endRow + 1}`
        : `${colIndexToLetters(cursor.col)}${cursor.row + 1}`)
    return cursor.sheetName ? `${cursor.sheetName}!${range}` : range
  }
  if (cursor.kind === 'document') {
    return cursor.endLine !== cursor.startLine
      ? `L${cursor.startLine}–L${cursor.endLine}`
      : `L${cursor.startLine}`
  }
  if (cursor.kind === 'slides') {
    return `Slide ${Math.max(1, cursor.slideIndex + 1)}`
  }
  if (cursor.kind === 'model3d') {
    return cursor.partId || cursor.parameter || '3D viewport'
  }
  if (cursor.kind === 'app' || cursor.kind === 'svg') {
    return cursor.pinRef || 'Live preview'
  }
  if (cursor.kind === 'chart') {
    return cursor.series || 'Chart'
  }
  return ''
}

/** Format an AI virtual peer's live activity pill without duplicating the `AI · ` prefix. */
export function formatAiPeerActivity(
  peer: Pick<LiveArtifactCollabPeer, 'name' | 'activity' | 'cursor'>,
): string {
  const prefix = (peer.name || 'AI').trim() || 'AI'
  const rawActivity = (peer.activity ?? '').trim()
  if (rawActivity) {
    if (
      rawActivity.toLowerCase().startsWith(`${prefix.toLowerCase()} ·`) ||
      rawActivity.toLowerCase().startsWith('ai ·')
    ) {
      return rawActivity
    }
    return `${prefix} · ${rawActivity}`
  }
  const cursorLabel = formatPeerCursorBadge(peer.cursor)
  return cursorLabel ? `${prefix} · ${cursorLabel}` : `${prefix} · Co-editing…`
}

/** Convert an incoming `ai.edit` WebSocket frame into a live UI banner state object. */
export function bannerFromAiEditFrame(frame: AiEditServerFrame): LiveAiActivityBanner {
  return {
    id: `${frame.aiClientId}-${frame.status}-${frame.revision ?? Date.now()}`,
    status: frame.status,
    label: frame.label || 'AI',
    activity: frame.activity,
    summary: frame.summary,
    error: frame.error,
    checkpointVersion: frame.checkpointVersion ?? null,
    appliedVersion: frame.appliedVersion ?? null,
  }
}

/** Linear-time Content-Disposition filename extractor (no backtracking regexes). */
export function extractFilenameFromDisposition(
  disposition: string | null,
  fallbackName = 'artifact',
): string {
  if (!disposition) return fallbackName
  const parts = disposition.split(';')
  let plainName = ''
  for (const part of parts) {
    const trimmed = part.trim()
    const lower = trimmed.toLowerCase()
    if (lower.startsWith('filename*=')) {
      let value = trimmed.slice(10).trim()
      if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
        value = value.slice(1, -1)
      }
      const markerIdx = value.indexOf("''")
      const encoded = markerIdx >= 0 ? value.slice(markerIdx + 2) : value
      try {
        const decoded = decodeURIComponent(encoded).replace(/[/\\]/g, '_').trim()
        if (decoded) return decoded
      } catch {
        const safe = encoded.replace(/[/\\]/g, '_').trim()
        if (safe) return safe
      }
    } else if (lower.startsWith('filename=')) {
      let value = trimmed.slice(9).trim()
      if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
        value = value.slice(1, -1)
      }
      const safe = value.replace(/[/\\]/g, '_').trim()
      if (safe) plainName = safe
    }
  }
  return plainName || fallbackName
}

async function ensureCollabCsrfToken(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedCollabCsrfToken) return cachedCollabCsrfToken
  const response = await fetch('/api/auth/csrf', { credentials: 'same-origin' })
  if (!response.ok) {
    throw new Error(`CSRF token request failed (${response.status})`)
  }
  const data: unknown = await response.json().catch(() => null)
  const token = isRecord(data) && typeof data.csrfToken === 'string' ? data.csrfToken : ''
  if (!token) throw new Error('Hub did not return a CSRF token')
  cachedCollabCsrfToken = token
  return token
}

async function extractResponseError(response: Response): Promise<Error> {
  const text = await response.text().catch(() => '')
  try {
    const parsed: unknown = JSON.parse(text)
    if (isRecord(parsed)) {
      const msg =
        typeof parsed.message === 'string'
          ? parsed.message
          : typeof parsed.error === 'string'
            ? parsed.error
            : ''
      if (msg) return new Error(msg)
    }
  } catch {
    /* non-JSON body */
  }
  if (response.status === 404 || response.status === 501) {
    return new Error(`This hub server does not support this feature yet (HTTP ${response.status}).`)
  }
  return new Error(text.trim() || `Request failed (${response.status})`)
}

async function postCollabJson<T>(path: string, body: unknown): Promise<T> {
  const headers = new Headers({ 'content-type': 'application/json' })
  try {
    headers.set(CSRF_HEADER, await ensureCollabCsrfToken(false))
  } catch {
    /* proceed; server enforces same-origin / CSRF */
  }

  const payload = JSON.stringify(body)
  let response = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers,
    body: payload,
  })

  if (response.status === 403) {
    const cloneText = await response
      .clone()
      .text()
      .catch(() => '')
    if (cloneText.includes(CSRF_ERROR)) {
      cachedCollabCsrfToken = null
      try {
        headers.set(CSRF_HEADER, await ensureCollabCsrfToken(true))
        response = await fetch(path, {
          method: 'POST',
          credentials: 'same-origin',
          headers,
          body: payload,
        })
      } catch {
        /* fall through to original error */
      }
    }
  }

  if (!response.ok) {
    throw await extractResponseError(response)
  }
  return (await response.json()) as T
}

/**
 * Download any stored or org-shared artifact in a native Office or studio format
 * (including `.xlsx`, `.pptx?theme=dark|light`, `.docx`, `.pdf`).
 */
export async function exportArtifactWithOptions(
  artifactId: string,
  format: ExtendedExportFormat,
  opts: ArtifactExportOptions = {},
): Promise<{ blob: Blob; filename: string }> {
  const url = buildArtifactExportUrl(artifactId, format, opts)
  let response: Response
  try {
    response = await fetch(url, { credentials: 'same-origin' })
  } catch {
    throw new Error('Network error — could not reach the hub server for export.')
  }
  const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
  const contentDisposition = response.headers.get('content-disposition')
  const isAttachment = /\battachment\b/i.test(contentDisposition ?? '')
  if (!response.ok || (contentType.includes('application/json') && !isAttachment)) {
    throw await extractResponseError(response)
  }
  const blob = await response.blob()
  const fallbackExt = format === 'source' ? 'md' : format
  const filename = extractFilenameFromDisposition(
    contentDisposition,
    opts.fallbackFilename ?? `artifact.${fallbackExt}`,
  )
  return { blob, filename }
}

/**
 * `POST /api/artifacts/:id/collab/ai-edit` — invoke the Wave 8A live AI virtual
 * co-editor peer on any artifact kind, returning merge status & checkpoint version for 1-click Undo.
 */
export function requestArtifactAiLiveEdit(
  artifactId: string,
  input: LiveAiEditRequest,
): Promise<LiveAiEditResponse> {
  return postCollabJson<LiveAiEditResponse>(
    `/api/artifacts/${encodeURIComponent(artifactId)}/collab/ai-edit`,
    input,
  )
}

/**
 * `POST /api/artifacts/:id/comments/:commentId/ask-ai` with Wave 8A `mode: 'suggest' | 'live'`.
 */
export function askAiOnArtifactCommentWithMode(
  artifactId: string,
  commentId: string,
  input: {
    deviceId?: string
    model?: string
    instruction?: string
    harness?: string
    mode?: LiveAiEditMode
  } = {},
): Promise<LiveAskAiResponse> {
  return postCollabJson<LiveAskAiResponse>(
    `/api/artifacts/${encodeURIComponent(artifactId)}/comments/${encodeURIComponent(commentId)}/ask-ai`,
    input,
  )
}
