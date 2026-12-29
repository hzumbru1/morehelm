import type { Artifact, ArtifactKind } from '@morehelm/shared'
import { artifactFilename } from '@morehelm/shared'
import '../styles/artifacts-studio.css'
import { Button, Icon, StatusDot, Tag, Tooltip } from '../ui/index.js'

export { shouldAutoOpenArtifact, type AutoOpenArtifactInput } from '../artifact-studio.js'

/**
 * Claude Desktop-style compact inline artifact card rendered inside assistant
 * messages (via MarkdownView) when a fenced artifact is present, plus shared
 * artifact download and version-numbering helpers reused by ArtifactsPanel.
 *
 * Design contract (docs/DESIGN.md):
 * - Sharp 0px structural Carbon-bordered surface (`--radius: 0px`); pill radius
 *   is reserved strictly for `<Tag>` badges.
 * - Composes `Button`, `Tag`, and `Tooltip` primitives from `apps/web/src/ui/`.
 * - Zero hardcoded #hex colors, zero external CDNs, zero inline zIndex/borderRadius.
 */

export interface InlineArtifactCardProps {
  artifact: Artifact
  version?: number
  totalVersions?: number
  active?: boolean
  streaming?: boolean
  onOpen: (artifact: Artifact) => void
  onDownload?: (artifact: Artifact) => void
  /** Optional inline raw-source expansion state (used by MarkdownView). */
  showSource?: boolean
  /** Optional toggle callback to inspect/hide raw source directly under the card. */
  onToggleSource?: () => void
}

export interface ArtifactVersionInfo {
  version: number
  totalVersions: number
  /** Chronological list of artifact IDs belonging to the same title + kind group. */
  siblingIds: string[]
}

export interface ArtifactDownloadMeta {
  filename: string
  mimeType: string
  extension: string
}

const LANGUAGE_DOWNLOAD_META: Readonly<
  Record<string, { ext: string; mimeType: string }>
> = {
  html: { ext: 'html', mimeType: 'text/html;charset=utf-8' },
  htm: { ext: 'html', mimeType: 'text/html;charset=utf-8' },
  app: { ext: 'html', mimeType: 'text/html;charset=utf-8' },
  interactive: { ext: 'html', mimeType: 'text/html;charset=utf-8' },
  svg: { ext: 'svg', mimeType: 'image/svg+xml;charset=utf-8' },
  markdown: { ext: 'md', mimeType: 'text/markdown;charset=utf-8' },
  md: { ext: 'md', mimeType: 'text/markdown;charset=utf-8' },
  document: { ext: 'md', mimeType: 'text/markdown;charset=utf-8' },
  slides: { ext: 'md', mimeType: 'text/markdown;charset=utf-8' },
  sheet: { ext: 'csv', mimeType: 'text/csv;charset=utf-8' },
  csv: { ext: 'csv', mimeType: 'text/csv;charset=utf-8' },
  tsv: { ext: 'tsv', mimeType: 'text/tab-separated-values;charset=utf-8' },
  model3d: { ext: 'model3d.json', mimeType: 'application/json;charset=utf-8' },
  json: { ext: 'json', mimeType: 'application/json;charset=utf-8' },
  xml: { ext: 'xml', mimeType: 'application/xml;charset=utf-8' },
  css: { ext: 'css', mimeType: 'text/css;charset=utf-8' },
  javascript: { ext: 'js', mimeType: 'text/javascript;charset=utf-8' },
  js: { ext: 'js', mimeType: 'text/javascript;charset=utf-8' },
  mjs: { ext: 'mjs', mimeType: 'text/javascript;charset=utf-8' },
  typescript: { ext: 'ts', mimeType: 'text/typescript;charset=utf-8' },
  ts: { ext: 'ts', mimeType: 'text/typescript;charset=utf-8' },
  jsx: { ext: 'jsx', mimeType: 'text/javascript;charset=utf-8' },
  tsx: { ext: 'tsx', mimeType: 'text/typescript;charset=utf-8' },
  python: { ext: 'py', mimeType: 'text/x-python;charset=utf-8' },
  py: { ext: 'py', mimeType: 'text/x-python;charset=utf-8' },
  bash: { ext: 'sh', mimeType: 'text/x-shellscript;charset=utf-8' },
  sh: { ext: 'sh', mimeType: 'text/x-shellscript;charset=utf-8' },
  shell: { ext: 'sh', mimeType: 'text/x-shellscript;charset=utf-8' },
  zsh: { ext: 'sh', mimeType: 'text/x-shellscript;charset=utf-8' },
  sql: { ext: 'sql', mimeType: 'application/sql;charset=utf-8' },
  yaml: { ext: 'yaml', mimeType: 'application/yaml;charset=utf-8' },
  yml: { ext: 'yml', mimeType: 'application/yaml;charset=utf-8' },
  toml: { ext: 'toml', mimeType: 'application/toml;charset=utf-8' },
  go: { ext: 'go', mimeType: 'text/plain;charset=utf-8' },
  rust: { ext: 'rs', mimeType: 'text/plain;charset=utf-8' },
  rs: { ext: 'rs', mimeType: 'text/plain;charset=utf-8' },
  java: { ext: 'java', mimeType: 'text/plain;charset=utf-8' },
  c: { ext: 'c', mimeType: 'text/plain;charset=utf-8' },
  cpp: { ext: 'cpp', mimeType: 'text/plain;charset=utf-8' },
  'c++': { ext: 'cpp', mimeType: 'text/plain;charset=utf-8' },
  csharp: { ext: 'cs', mimeType: 'text/plain;charset=utf-8' },
  cs: { ext: 'cs', mimeType: 'text/plain;charset=utf-8' },
  ruby: { ext: 'rb', mimeType: 'text/plain;charset=utf-8' },
  rb: { ext: 'rb', mimeType: 'text/plain;charset=utf-8' },
  php: { ext: 'php', mimeType: 'text/plain;charset=utf-8' },
  swift: { ext: 'swift', mimeType: 'text/plain;charset=utf-8' },
  kotlin: { ext: 'kt', mimeType: 'text/plain;charset=utf-8' },
  diff: { ext: 'diff', mimeType: 'text/x-diff;charset=utf-8' },
  text: { ext: 'txt', mimeType: 'text/plain;charset=utf-8' },
  txt: { ext: 'txt', mimeType: 'text/plain;charset=utf-8' },
}

const CODE_LANGUAGE_LABELS: Readonly<Record<string, string>> = {
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  jsx: 'JSX',
  tsx: 'TSX',
  json: 'JSON',
  python: 'Python',
  bash: 'Shell',
  sql: 'SQL',
  yaml: 'YAML',
  toml: 'TOML',
  css: 'CSS',
  xml: 'XML',
  go: 'Go',
  rust: 'Rust',
  java: 'Java',
  c: 'C',
  cpp: 'C++',
  csharp: 'C#',
  ruby: 'Ruby',
  php: 'PHP',
  swift: 'Swift',
  kotlin: 'Kotlin',
  diff: 'Diff',
  text: 'Plain Text',
}

function slugifyTitle(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'artifact'
  )
}

function looksLikeJsonPayload(content: string): boolean {
  const trimmed = content.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return false
  try {
    JSON.parse(trimmed)
    return true
  } catch {
    return false
  }
}

/** Resolve canonical download filename, extension, and MIME type for any Artifact. */
export function resolveArtifactDownloadMeta(artifact: Artifact): ArtifactDownloadMeta {
  const normalizedLang = artifact.language.trim().toLowerCase()

  if (artifact.filePath) {
    const base = artifact.filePath.split('/').pop() || 'artifact.txt'
    const dot = base.lastIndexOf('.')
    const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : 'txt'
    const mime = LANGUAGE_DOWNLOAD_META[ext]?.mimeType ?? 'text/plain;charset=utf-8'
    return { filename: base, mimeType: mime, extension: ext }
  }

  // Slides are markdown by default in MoreHelm, or JSON if serialized as a JSON deck.
  if (artifact.kind === 'slides' && looksLikeJsonPayload(artifact.content)) {
    return {
      filename: `${slugifyTitle(artifact.title)}.json`,
      mimeType: 'application/json;charset=utf-8',
      extension: 'json',
    }
  }

  const byLang = LANGUAGE_DOWNLOAD_META[normalizedLang]
  if (byLang) {
    return {
      filename: `${slugifyTitle(artifact.title)}.${byLang.ext}`,
      mimeType: byLang.mimeType,
      extension: byLang.ext,
    }
  }

  if (artifact.kind === 'html' || artifact.kind === 'app') {
    return {
      filename: `${slugifyTitle(artifact.title)}.html`,
      mimeType: 'text/html;charset=utf-8',
      extension: 'html',
    }
  }
  if (artifact.kind === 'svg') {
    return {
      filename: `${slugifyTitle(artifact.title)}.svg`,
      mimeType: 'image/svg+xml;charset=utf-8',
      extension: 'svg',
    }
  }
  if (artifact.kind === 'document' || artifact.kind === 'markdown' || artifact.kind === 'slides') {
    return {
      filename: `${slugifyTitle(artifact.title)}.md`,
      mimeType: 'text/markdown;charset=utf-8',
      extension: 'md',
    }
  }
  if (artifact.kind === 'sheet') {
    return {
      filename: `${slugifyTitle(artifact.title)}.csv`,
      mimeType: 'text/csv;charset=utf-8',
      extension: 'csv',
    }
  }
  if (artifact.kind === 'model3d') {
    return {
      filename: `${slugifyTitle(artifact.title)}.model3d.json`,
      mimeType: 'application/json;charset=utf-8',
      extension: 'model3d.json',
    }
  }

  const fallbackFilename = artifactFilename(artifact)
  const fallbackDot = fallbackFilename.lastIndexOf('.')
  const fallbackExt = fallbackDot > 0 ? fallbackFilename.slice(fallbackDot + 1) : 'txt'
  return {
    filename: fallbackFilename,
    mimeType: 'text/plain;charset=utf-8',
    extension: fallbackExt,
  }
}

/**
 * Pure 1-click artifact file download across all artifact kinds (`.html`, `.svg`,
 * `.md`, `.csv`, `.json`, and code extensions derived from language) via a Blob URL
 * with immediate teardown & revocation.
 */
export function downloadArtifactFile(artifact: Artifact): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return
  const { filename, mimeType } = resolveArtifactDownloadMeta(artifact)
  const blob = new Blob([artifact.content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  try {
    document.body.appendChild(anchor)
    anchor.click()
  } finally {
    anchor.remove()
    if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
      window.setTimeout(() => URL.revokeObjectURL(url), 100)
    } else {
      URL.revokeObjectURL(url)
    }
  }
}

/** Human-readable display label for an artifact's kind/language. */
export function artifactKindLabel(artifact: Pick<Artifact, 'kind' | 'language'>): string {
  switch (artifact.kind) {
    case 'html':
      return 'HTML'
    case 'app':
      return 'Interactive App'
    case 'svg':
      return 'SVG'
    case 'document':
      return 'Document'
    case 'markdown':
      return 'Markdown'
    case 'sheet':
      return 'Spreadsheet'
    case 'slides':
      return 'Slides'
    case 'model3d':
      return '3D Model'
    case 'code': {
      const normalized = artifact.language.trim().toLowerCase()
      return CODE_LANGUAGE_LABELS[normalized] ?? (normalized ? normalized.toUpperCase() : 'Code')
    }
  }
}

function artifactVersionGroupKey(
  artifact: Pick<Artifact, 'kind' | 'title' | 'filePath'>,
): string {
  if (artifact.filePath) return `file::${artifact.filePath.trim().toLowerCase()}`
  return `${artifact.kind}::${artifact.title.trim().toLowerCase()}`
}

/**
 * Compute chronological version numbers (`v1`, `v2 of 2`, …) for every artifact
 * in a conversation, grouping iterations that share the same kind and title.
 */
export function computeArtifactVersions(
  artifacts: readonly Artifact[],
): Map<string, ArtifactVersionInfo> {
  const groups = new Map<string, Artifact[]>()
  for (const artifact of artifacts) {
    const key = artifactVersionGroupKey(artifact)
    const bucket = groups.get(key)
    if (bucket) bucket.push(artifact)
    else groups.set(key, [artifact])
  }

  const versions = new Map<string, ArtifactVersionInfo>()
  for (const bucket of groups.values()) {
    const totalVersions = bucket.length
    const siblingIds = bucket.map((item) => item.id)
    bucket.forEach((item, index) => {
      versions.set(item.id, {
        version: index + 1,
        totalVersions,
        siblingIds,
      })
    })
  }
  return versions
}

/** Crisp 16×16 inline SVG type icon matching MoreHelm's sharp Carbon geometry. */
export function ArtifactTypeIcon({ kind }: { kind: ArtifactKind }) {
  switch (kind) {
    case 'html':
      return (
        <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <rect x="1.5" y="2.5" width="13" height="11" />
          <line x1="1.5" y1="5.5" x2="14.5" y2="5.5" />
          <polyline points="6,8 4.2,9.5 6,11" />
          <polyline points="10,8 11.8,9.5 10,11" />
          <line x1="8.6" y1="7.5" x2="7.4" y2="11.5" />
        </svg>
      )
    case 'app':
      return (
        <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <rect x="1.5" y="2" width="13" height="12" />
          <line x1="1.5" y1="5" x2="14.5" y2="5" />
          <polygon points="6.5,7.2 11,9.5 6.5,11.8" fill="currentColor" stroke="none" />
        </svg>
      )
    case 'svg':
      return (
        <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <circle cx="5.75" cy="6.25" r="3.25" />
          <rect x="7" y="7" width="6.5" height="6.5" />
        </svg>
      )
    case 'document':
    case 'markdown':
      return (
        <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <path d="M3 1.75h6.5L13 5.25v9H3z" />
          <polyline points="9.5,1.75 9.5,5.25 13,5.25" />
          <line x1="5.25" y1="8.25" x2="10.75" y2="8.25" />
          <line x1="5.25" y1="10.75" x2="10.75" y2="10.75" />
        </svg>
      )
    case 'sheet':
      return (
        <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <rect x="1.75" y="2.25" width="12.5" height="11.5" />
          <line x1="1.75" y1="6" x2="14.25" y2="6" />
          <line x1="1.75" y1="9.75" x2="14.25" y2="9.75" />
          <line x1="6" y1="2.25" x2="6" y2="13.75" />
          <line x1="10.25" y1="2.25" x2="10.25" y2="13.75" />
        </svg>
      )
    case 'slides':
      return (
        <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <rect x="1.75" y="2.25" width="12.5" height="8.5" />
          <line x1="8" y1="10.75" x2="8" y2="13.75" />
          <line x1="5" y1="13.75" x2="11" y2="13.75" />
          <line x1="4.5" y1="5.5" x2="9.5" y2="5.5" />
          <line x1="4.5" y1="8" x2="11.5" y2="8" />
        </svg>
      )
    case 'model3d':
      return (
        <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <polygon points="8,1.75 13.75,4.9 13.75,11.1 8,14.25 2.25,11.1 2.25,4.9" />
          <polyline points="2.25,4.9 8,8 13.75,4.9" />
          <line x1="8" y1="8" x2="8" y2="14.25" />
        </svg>
      )
    case 'code':
    default:
      return (
        <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <polyline points="5.25,4.25 1.75,8 5.25,11.75" />
          <polyline points="10.75,4.25 14.25,8 10.75,11.75" />
          <line x1="9.25" y1="3.25" x2="6.75" y2="12.75" />
        </svg>
      )
  }
}

/** Crisp 14×14 inline SVG download icon reused by InlineArtifactCard and ArtifactsPanel. */
export function ArtifactDownloadIcon() {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
      <line x1="8" y1="2.25" x2="8" y2="10.5" />
      <polyline points="4.75,7.5 8,10.75 11.25,7.5" />
      <polyline points="2.5,11.25 2.5,13.5 13.5,13.5 13.5,11.25" />
    </svg>
  )
}

function formatVersionBadge(version: number, totalVersions?: number): string {
  if (totalVersions !== undefined && totalVersions > 1) {
    return `v${version} of ${totalVersions}`
  }
  return `v${version}`
}

export function InlineArtifactCard({
  artifact,
  version,
  totalVersions,
  active = false,
  streaming = false,
  onOpen,
  onDownload,
  showSource = false,
  onToggleSource,
}: InlineArtifactCardProps) {
  const typeLabel = artifactKindLabel(artifact)
  const downloadMeta = resolveArtifactDownloadMeta(artifact)
  const lineCount = artifact.content.length > 0 ? artifact.content.split('\n').length : 0

  const cardClasses = [
    'inline-artifact-card',
    'studio-inline-card',
    active ? 'inline-artifact-card-active' : '',
    streaming ? 'inline-artifact-card-streaming' : '',
  ]
    .filter(Boolean)
    .join(' ')

  function handleDownload() {
    if (onDownload) {
      onDownload(artifact)
    } else {
      downloadArtifactFile(artifact)
    }
  }

  return (
    <div
      className={cardClasses}
      role="region"
      aria-label={`Artifact: ${artifact.title}`}
    >
      <button
        type="button"
        className="inline-artifact-card-main"
        onClick={() => onOpen(artifact)}
        aria-pressed={active || undefined}
      >
        <span className="inline-artifact-icon studio-inline-card-icon" aria-hidden="true">
          <ArtifactTypeIcon kind={artifact.kind} />
        </span>
        <span className="inline-artifact-meta">
          <span className="inline-artifact-title" title={artifact.title}>
            {artifact.title}
          </span>
          <span className="inline-artifact-sub">
            <span>{typeLabel}</span>
            {!streaming && lineCount > 0 ? (
              <span>· {lineCount} {lineCount === 1 ? 'line' : 'lines'}</span>
            ) : null}
            {version !== undefined ? (
              <Tag tone={active ? 'accent' : 'neutral'}>
                {formatVersionBadge(version, totalVersions)}
              </Tag>
            ) : null}
            {streaming ? (
              <Tag tone="accent" className="studio-inline-status">
                <StatusDot state="working" pulse size="sm" />
                Generating…
              </Tag>
            ) : null}
          </span>
        </span>
      </button>

      <div className="inline-artifact-actions">
        {onToggleSource ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={onToggleSource}
            aria-expanded={showSource}
          >
            {showSource ? 'Hide source' : 'Show source'}
          </Button>
        ) : null}
        <Tooltip
          disabled={streaming}
          content={`Download ${downloadMeta.filename}`}
        >
          <Button
            variant="ghost"
            size="sm"
            disabled={streaming}
            aria-label={`Download ${artifact.title}`}
            onClick={handleDownload}
          >
            <ArtifactDownloadIcon />
            Download
          </Button>
        </Tooltip>
        <Button
          variant={active ? 'tonal' : 'secondary'}
          size="sm"
          onClick={() => onOpen(artifact)}
        >
          Open
          <Icon name="arrow-right" size={14} />
        </Button>
      </div>
    </div>
  )
}
