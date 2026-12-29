/**
 * Pure helpers for the Interactive Artifact Studio:
 * - Auto-open policy (`shouldAutoOpenArtifact`)
 * - Responsive viewport framing (`resolveViewportFrameWidth`)
 * - Lightweight line-level version diffing (`computeVersionDiffLines`)
 * - Sandboxed preview runtime error telemetry & fix prompt generation
 * - Click-to-pin visual comments `(x%, y%)` formatting, parsing, and `@agent` handoff
 *
 * Kept free of React, DOM, and Three.js imports so Node tests can run directly.
 */
import type { Artifact, ArtifactKind } from '@morehelm/shared'

export type ArtifactViewportPreset = 'desktop' | 'tablet' | 'phone'

export type ArtifactViewMode = 'preview' | 'code' | 'diff'

export interface ArtifactViewportFrame {
  preset: ArtifactViewportPreset
  width: string
  label: string
  widthLabel: string
}

export interface AutoOpenArtifactInput {
  artifact: Pick<Artifact, 'id' | 'kind' | 'content'> | null
  previousArtifactIds: readonly string[]
  userDismissedIds?: readonly string[]
  streaming?: boolean
}

export interface VersionDiffLine {
  kind: 'context' | 'add' | 'remove'
  text: string
  oldLine?: number
  newLine?: number
}

export interface VersionDiffResult {
  addedCount: number
  removedCount: number
  truncated: boolean
  lines: VersionDiffLine[]
}

export type ArtifactRuntimeErrorSource = 'error' | 'unhandledrejection' | 'console'

export interface ArtifactRuntimeError {
  source: ArtifactRuntimeErrorSource
  message: string
  line?: number
  col?: number
  stack?: string
  timestamp: number
}

export interface VisualPinAnchor {
  anchorKind: 'general'
  anchorRef: string
  anchorQuote: string
  xPercent: number
  yPercent: number
}

export interface ParsedVisualPin {
  xPercent: number
  yPercent: number
}

export interface VisualPinMarker {
  id: string
  number: number
  xPercent: number
  yPercent: number
  anchorRef: string
  note?: string
  viewport?: ArtifactViewportPreset
}

const RENDERABLE_AUTO_OPEN_KINDS: ReadonlySet<ArtifactKind> = new Set<ArtifactKind>([
  'html',
  'app',
  'svg',
  'document',
  'markdown',
  'sheet',
  'slides',
  'model3d',
])

const MIN_STREAMING_OPEN_CHARS = 16
const MIN_CODE_AUTO_OPEN_LINES = 12
const MAX_DIFF_LINES = 600
const MAX_ERROR_MESSAGE_LEN = 400
const MAX_ERROR_STACK_LEN = 800
const ERROR_CHANNEL_TOKEN_RE = /^[a-zA-Z0-9_-]{8,64}$/

/**
 * Decide whether a newly observed artifact should automatically open the
 * side-by-side Artifact Studio pane beside chat.
 *
 * Respects previously seen IDs and explicit user dismissals so closing the
 * pane never fights the user on subsequent re-renders.
 */
export function shouldAutoOpenArtifact(input: AutoOpenArtifactInput): boolean {
  const { artifact, previousArtifactIds, userDismissedIds = [], streaming = false } = input
  if (!artifact) return false
  const trimmed = artifact.content.trim()
  if (!trimmed) return false
  if (previousArtifactIds.includes(artifact.id)) return false
  if (userDismissedIds.includes(artifact.id)) return false

  if (streaming && trimmed.length < MIN_STREAMING_OPEN_CHARS) {
    return false
  }

  if (RENDERABLE_AUTO_OPEN_KINDS.has(artifact.kind)) {
    return true
  }

  // Substantial code artifacts (>= 12 lines) benefit from side-by-side inspection;
  // short code snippets remain inline inside the message bubble.
  const lineCount = trimmed.split('\n').length
  return lineCount >= MIN_CODE_AUTO_OPEN_LINES
}

export const ARTIFACT_VIEWPORT_PRESETS: ReadonlyArray<ArtifactViewportFrame> = [
  { preset: 'desktop', width: '100%', label: 'Desktop', widthLabel: 'Full' },
  { preset: 'tablet', width: '768px', label: 'Tablet', widthLabel: '768px' },
  { preset: 'phone', width: '390px', label: 'Phone', widthLabel: '390px' },
]

/** Resolve responsive preview frame dimensions for Desktop / Tablet / Phone presets. */
export function resolveViewportFrameWidth(preset: ArtifactViewportPreset): ArtifactViewportFrame {
  return (
    ARTIFACT_VIEWPORT_PRESETS.find((item) => item.preset === preset) ??
    ARTIFACT_VIEWPORT_PRESETS[0]!
  )
}

/**
 * Compute a readable line-by-line diff between two artifact versions (`before` -> `after`).
 * Uses bounded LCS dynamic programming for clean minimal hunks and falls back safely
 * to a capped linear comparison if either side exceeds `MAX_DIFF_LINES`.
 */
export function computeVersionDiffLines(before: string, after: string): VersionDiffResult {
  const oldLines = before === '' ? [] : before.replace(/\r\n/g, '\n').split('\n')
  const newLines = after === '' ? [] : after.replace(/\r\n/g, '\n').split('\n')

  if (oldLines.length === newLines.length && oldLines.every((line, idx) => line === newLines[idx])) {
    return {
      addedCount: 0,
      removedCount: 0,
      truncated: false,
      lines: oldLines.slice(0, MAX_DIFF_LINES).map((text, idx) => ({
        kind: 'context' as const,
        text,
        oldLine: idx + 1,
        newLine: idx + 1,
      })),
    }
  }

  const truncated = oldLines.length > MAX_DIFF_LINES || newLines.length > MAX_DIFF_LINES
  const a = oldLines.slice(0, MAX_DIFF_LINES)
  const b = newLines.slice(0, MAX_DIFF_LINES)

  const m = a.length
  const n = b.length

  // Guard DP table size for large files while keeping normal artifacts exact.
  if (m * n > 90_000) {
    const out: VersionDiffLine[] = []
    let addedCount = 0
    let removedCount = 0
    const maxLen = Math.max(m, n)
    for (let i = 0; i < maxLen; i += 1) {
      const left = a[i]
      const right = b[i]
      if (left === right && left !== undefined) {
        out.push({ kind: 'context', text: left, oldLine: i + 1, newLine: i + 1 })
      } else {
        if (left !== undefined) {
          removedCount += 1
          out.push({ kind: 'remove', text: left, oldLine: i + 1 })
        }
        if (right !== undefined) {
          addedCount += 1
          out.push({ kind: 'add', text: right, newLine: i + 1 })
        }
      }
    }
    return { addedCount, removedCount, truncated: true, lines: out }
  }

  // Standard LCS table on bounded slices
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1))
  for (let i = m - 1; i >= 0; i -= 1) {
    const row = dp[i]!
    const nextRow = dp[i + 1]!
    const lineA = a[i]
    for (let j = n - 1; j >= 0; j -= 1) {
      if (lineA === b[j]) {
        row[j] = (nextRow[j + 1] ?? 0) + 1
      } else {
        const down = nextRow[j] ?? 0
        const right = row[j + 1] ?? 0
        row[j] = down >= right ? down : right
      }
    }
  }

  const out: VersionDiffLine[] = []
  let i = 0
  let j = 0
  let addedCount = 0
  let removedCount = 0

  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: 'context', text: a[i]!, oldLine: i + 1, newLine: j + 1 })
      i += 1
      j += 1
    } else if ((dp[i + 1]?.[j] ?? 0) >= (dp[i]?.[j + 1] ?? 0)) {
      removedCount += 1
      out.push({ kind: 'remove', text: a[i]!, oldLine: i + 1 })
      i += 1
    } else {
      addedCount += 1
      out.push({ kind: 'add', text: b[j]!, newLine: j + 1 })
      j += 1
    }
  }

  while (i < m) {
    removedCount += 1
    out.push({ kind: 'remove', text: a[i]!, oldLine: i + 1 })
    i += 1
  }
  while (j < n) {
    addedCount += 1
    out.push({ kind: 'add', text: b[j]!, newLine: j + 1 })
    j += 1
  }

  return { addedCount, removedCount, truncated, lines: out }
}

/** Validate a per-run sandbox telemetry token so only safe alphanumeric nonces are accepted. */
export function isValidErrorChannelToken(token: string | null | undefined): token is string {
  return typeof token === 'string' && ERROR_CHANNEL_TOKEN_RE.test(token)
}

/** Generate a 128-bit cryptographic nonce token for a single sandboxed artifact run. */
export function generateErrorChannelToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const bytes = new Uint8Array(16)
    crypto.getRandomValues(bytes)
    let hex = 'mh_'
    for (const byte of bytes) {
      hex += byte.toString(16).padStart(2, '0')
    }
    return hex
  }
  return `mh_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`
}

/**
 * Tiny, zero-network, rate-limited error bridge injected inside the inner
 * sandboxed iframe immediately after `ARTIFACT_GUARD_SCRIPT`.
 *
 * Captures uncaught runtime errors, unhandled promise rejections, and
 * `console.error` calls and forwards structured messages tagged with the
 * per-run nonce token to the hosting hub frame (`parent.parent`).
 */
export function buildSandboxErrorBridgeScript(token: string): string {
  if (!isValidErrorChannelToken(token)) return ''
  return (
    `;(() => {` +
    `'use strict';` +
    `const TOKEN=${JSON.stringify(token)};` +
    `let sent=0;const MAX=25;` +
    `const trim=(v,n)=>{try{const s=typeof v==='string'?v:(v&&typeof v.message==='string'?v.message:String(v));return s.slice(0,n)}catch{return ''}};` +
    `const emit=(source,message,line,col,stack)=>{` +
    `if(sent>=MAX)return;` +
    `const msg=trim(message,400).trim();if(!msg)return;` +
    `sent+=1;` +
    `try{` +
    `const host=(window.parent&&window.parent.parent&&window.parent.parent!==window)?window.parent.parent:window.parent;` +
    `if(host&&host!==window&&typeof host.postMessage==='function'){` +
    `host.postMessage({type:'morehelm:artifact-error',token:TOKEN,source,message:msg,line:typeof line==='number'&&line>0?line:undefined,col:typeof col==='number'&&col>0?col:undefined,stack:stack?trim(stack,800):undefined},'*');` +
    `}` +
    `}catch{}` +
    `};` +
    `window.addEventListener('error',(ev)=>{` +
    `const err=ev&&ev.error;` +
    `emit('error',(err&&err.message)||ev.message||'Runtime error',ev.lineno,ev.colno,err&&err.stack);` +
    `});` +
    `window.addEventListener('unhandledrejection',(ev)=>{` +
    `const reason=ev&&ev.reason;` +
    `emit('unhandledrejection',(reason&&reason.message)||reason||'Unhandled promise rejection',undefined,undefined,reason&&reason.stack);` +
    `});` +
    `if(typeof console!=='undefined'&&typeof console.error==='function'){` +
    `const orig=console.error.bind(console);` +
    `console.error=(...args)=>{` +
    `try{` +
    `const msg=args.map((a)=>{if(a instanceof Error)return a.message;if(typeof a==='string')return a;try{return JSON.stringify(a)}catch{return String(a)}}).join(' ');` +
    `const firstErr=args.find((a)=>a instanceof Error);` +
    `emit('console',msg,undefined,undefined,firstErr&&firstErr.stack);` +
    `}catch{}` +
    `return orig(...args);` +
    `};` +
    `}` +
    `})();`
  )
}

/**
 * Strictly validate an incoming `postMessage` payload from a sandboxed preview
 * iframe before surfacing it in the Artifact Studio error bar.
 */
export function parseArtifactRuntimeErrorMessage(
  data: unknown,
  expectedToken: string,
): ArtifactRuntimeError | null {
  if (!isValidErrorChannelToken(expectedToken)) return null
  if (!data || typeof data !== 'object') return null
  const record = data as Record<string, unknown>
  if (record.type !== 'morehelm:artifact-error') return null
  if (record.token !== expectedToken) return null
  if (typeof record.message !== 'string') return null
  const message = record.message.trim().slice(0, MAX_ERROR_MESSAGE_LEN)
  if (!message) return null

  const rawSource = record.source
  const source: ArtifactRuntimeErrorSource =
    rawSource === 'unhandledrejection' || rawSource === 'console' ? rawSource : 'error'

  const line =
    typeof record.line === 'number' && Number.isInteger(record.line) && record.line > 0
      ? record.line
      : undefined
  const col =
    typeof record.col === 'number' && Number.isInteger(record.col) && record.col > 0
      ? record.col
      : undefined
  const stack =
    typeof record.stack === 'string' && record.stack.trim()
      ? record.stack.trim().slice(0, MAX_ERROR_STACK_LEN)
      : undefined

  return {
    source,
    message,
    line,
    col,
    stack,
    timestamp: Date.now(),
  }
}

/** Format captured sandbox runtime errors into a crisp `@agent` fix prompt. */
export function buildFixArtifactErrorPrompt(input: {
  title: string
  kind?: string
  errors: readonly ArtifactRuntimeError[]
}): string {
  const safeTitle = input.title.trim() || 'Interactive App'
  const kindSuffix = input.kind?.trim() ? ` (${input.kind.trim()})` : ''
  const lines = input.errors.slice(0, 5).map((err) => {
    const loc =
      err.line !== undefined
        ? ` (line ${err.line}${err.col !== undefined ? `, col ${err.col}` : ''})`
        : ''
    return `- [${err.source}] ${err.message}${loc}`
  })
  return [
    `Fix the runtime error${input.errors.length === 1 ? '' : 's'} in artifact "${safeTitle}"${kindSuffix}:`,
    ...lines,
    'Return an updated, self-contained working version of the artifact.',
  ].join('\n')
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  const clamped = Math.max(0, Math.min(100, value))
  return Math.round(clamped * 10) / 10
}

/** Format a `(x%, y%)` click-to-pin visual comment anchor on an HTML/SVG preview canvas. */
export function formatVisualPinAnchor(input: {
  xPercent: number
  yPercent: number
  viewport?: ArtifactViewportPreset
  title?: string
}): VisualPinAnchor {
  const xPercent = clampPercent(input.xPercent)
  const yPercent = clampPercent(input.yPercent)
  const fx = xPercent.toFixed(1)
  const fy = yPercent.toFixed(1)
  const vp = resolveViewportFrameWidth(input.viewport ?? 'desktop')
  const titlePrefix = input.title?.trim() ? `${input.title.trim()} — ` : ''
  return {
    anchorKind: 'general',
    anchorRef: `pin:${fx}%,${fy}%`,
    anchorQuote: `${titlePrefix}Visual pin at (${fx}%, ${fy}%) on ${vp.label} (${vp.widthLabel}) viewport`.slice(
      0,
      400,
    ),
    xPercent,
    yPercent,
  }
}

/** Parse a `pin:42.5%,68.0%` anchor reference back into normalized canvas percentages. */
export function parseVisualPinAnchor(anchorRef: string | null | undefined): ParsedVisualPin | null {
  const trimmed = (anchorRef ?? '').trim()
  if (!trimmed) return null
  const match = /^pin:(\d{1,3}(?:\.\d{1,2})?)%,(\d{1,3}(?:\.\d{1,2})?)%$/.exec(trimmed)
  if (!match) return null
  const xPercent = Number(match[1])
  const yPercent = Number(match[2])
  if (
    !Number.isFinite(xPercent) ||
    !Number.isFinite(yPercent) ||
    xPercent < 0 ||
    xPercent > 100 ||
    yPercent < 0 ||
    yPercent > 100
  ) {
    return null
  }
  return { xPercent, yPercent }
}

/** Format a pinned visual comment into a clear `@agent` targeted refinement prompt. */
export function buildVisualPinAgentPrompt(input: {
  title: string
  anchorRef: string
  viewport?: ArtifactViewportPreset
  note: string
}): string {
  const parsed = parseVisualPinAnchor(input.anchorRef)
  const coordText = parsed
    ? `(${parsed.xPercent.toFixed(1)}%, ${parsed.yPercent.toFixed(1)}%)`
    : input.anchorRef
  const vp = resolveViewportFrameWidth(input.viewport ?? 'desktop')
  const safeTitle = input.title.trim() || 'Artifact'
  const cleanNote = input.note.trim() || 'Refine the layout and styling at this point.'
  return `Update artifact "${safeTitle}" at visual pin ${coordText} on ${vp.label} (${vp.widthLabel}) viewport: ${cleanNote}`
}

/**
 * Build a strictly script-free, CSP-locked HTML wrapper for opening an SVG
 * artifact in a new tab via a `blob:` URL without ever executing top-level
 * `image/svg+xml` scripts on the hub's origin.
 *
 * The SVG bytes are Base64-encoded into an `<img src="data:image/svg+xml;base64,...">`
 * data URL so browsers disable all scripts, event handlers, and external loads,
 * reinforced by `default-src 'none'; script-src 'none'; img-src data:;`.
 */
export function buildSandboxedSvgPopoutDocument(svgContent: string, title?: string): string {
  const safeTitle = (title?.trim() || 'SVG Preview')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

  const utf8Bytes = new TextEncoder().encode(svgContent)
  let binary = ''
  for (let i = 0; i < utf8Bytes.length; i += 1) {
    binary += String.fromCharCode(utf8Bytes[i]!)
  }
  const b64 =
    typeof btoa === 'function'
      ? btoa(binary)
      : Buffer.from(utf8Bytes).toString('base64')

  const csp =
    "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-src 'none'; form-action 'none'; base-uri 'none';"

  return (
    `<!doctype html>` +
    `<meta http-equiv="Content-Security-Policy" content="${csp}">` +
    `<meta charset="utf-8">` +
    `<title>${safeTitle}</title>` +
    `<style>html,body{margin:0;padding:16px;min-height:100vh;box-sizing:border-box;display:flex;align-items:center;justify-content:center;background:#161616;}img{max-width:100%;max-height:calc(100vh - 32px);object-fit:contain;display:block;}</style>` +
    `<img alt="${safeTitle}" src="data:image/svg+xml;base64,${b64}">`
  )
}

/**
 * Hand off a prompt to the active chat composer when `onAskAgent` is provided,
 * otherwise dispatch a clean window event and copy to clipboard as an immediate fallback.
 */
export async function dispatchArtifactAskAgent(
  prompt: string,
  onAskAgent?: (text: string) => void,
): Promise<'sent' | 'copied' | 'dispatched'> {
  if (onAskAgent) {
    onAskAgent(prompt)
    return 'sent'
  }
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    window.dispatchEvent(new CustomEvent('morehelm:artifact-ask-agent', { detail: { prompt } }))
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(prompt)
      return 'copied'
    } catch {
      // Clipboard unavailable — custom event already dispatched
    }
  }
  return 'dispatched'
}
