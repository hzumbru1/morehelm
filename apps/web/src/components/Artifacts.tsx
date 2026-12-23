import { useEffect, useMemo, useState } from 'react'
import type { Artifact, Device, RichArtifact, RichArtifactSummary } from '@overseeker/shared'
import {
  artifactFilename,
  artifactFromFileContent,
  isRichArtifactKind,
  richArtifactExceedsStorageCaps,
} from '@overseeker/shared'
import {
  downloadRichArtifactExport,
  errorMessage,
  exportRichArtifact,
  getDeviceGitStatus,
  getRichArtifact,
  listRichArtifacts,
  readDeviceFile,
  rebuildModel3dArtifact,
} from '../api.js'
import { MarkdownView } from './MarkdownView.js'
import {
  DocumentView,
  InteractiveAppView,
  Model3dView,
  SheetGrid,
  SlidesView,
  type Model3dExportFormat,
} from './RichArtifactViews.js'
import { Banner, EmptyState, Tag } from '../ui/index.js'

/**
 * Artifacts panel (docs/artifacts.md): a side panel in the chat view
 * listing the current conversation's artifacts — fenced blocks derived
 * from assistant messages (see packages/shared/src/artifacts.ts) plus,
 * on open-terminal devices, the workspace files git reports as changed
 * in the conversation's working directory.
 *
 * Security model (the crux of this slice):
 * - HTML/app renders ONLY in `<iframe sandbox="allow-scripts">` via srcDoc
 *   with an injected network-blocking CSP, a wrapper document whose
 *   `frame-src 'none'` stops it navigating its own frame away (#61), and
 *   explicit click-to-run gating: no `allow-same-origin`, so the document
 *   gets an opaque origin and cannot reach the hub's DOM, storage or
 *   cookies. A static strip plus an in-frame guard close the channels
 *   neither policy governs (Chrome prerender, WebRTC/DNS); that part is
 *   a patched realm rather than a browser boundary, and
 *   sandboxed-html.ts is honest about the difference.
 * - SVG renders ONLY as an `<img src={blobUrl}>` (`image/svg+xml`): browsers
 *   disable all SVG scripts, event handlers, external loads, and meta refresh
 *   inside `<img>`. Raw SVG is never injected into the hub DOM or HTML iframe.
 * - Markdown renders through {@link MarkdownView}, a small renderer that
 *   builds React elements from escaped text — no
 *   `dangerouslySetInnerHTML` anywhere in this file.
 * - Code renders as plain text in <pre>. No highlighter dependency
 *   exists in the web app today, and none is added here.
 */

interface ArtifactsPanelProps {
  /** Message-derived artifacts for the conversation (recomputed by Chat on every render, streaming included). */
  artifacts: Artifact[]
  /** Optional conversation id so stored 3D CAD artifacts created by overseeker-cad MCP appear live. */
  conversationId?: string
  /** Device for the file-artifacts section; null hides it. */
  device: Device | null
  /** Conversation working directory on the device (file section root). */
  rootPath?: string
  /** Bump to reload the changed-files list (after a run finishes). */
  refreshKey: number
  onClose: () => void
}

interface FileEntry {
  path: string
  status: string
}

export function ArtifactsPanel({
  artifacts,
  conversationId,
  device,
  rootPath,
  refreshKey,
  onClose,
}: ArtifactsPanelProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [files, setFiles] = useState<FileEntry[]>([])
  const [filesError, setFilesError] = useState('')
  const [fileArtifact, setFileArtifact] = useState<Artifact | null>(null)
  const [fileLoading, setFileLoading] = useState(false)
  const [stored3dItems, setStored3dItems] = useState<RichArtifactSummary[]>([])
  const [stored3dDetail, setStored3dDetail] = useState<RichArtifact | null>(null)
  const [stored3dError, setStored3dError] = useState('')
  const [stored3dRebuilding, setStored3dRebuilding] = useState(false)

  const canFiles = device?.kind === 'open-terminal'

  // Stored 3D CAD artifacts created inside this conversation (e.g. via overseeker-cad MCP).
  useEffect(() => {
    if (!conversationId) {
      setStored3dItems([])
      setStored3dDetail(null)
      return
    }
    let cancelled = false
    listRichArtifacts({ kind: 'model3d', conversationId })
      .then((list) => {
        if (cancelled) return
        setStored3dItems(list)
        if (stored3dDetail && list.some((item) => item.id === stored3dDetail.id)) {
          void getRichArtifact(stored3dDetail.id)
            .then((fresh) => {
              if (!cancelled) setStored3dDetail(fresh)
            })
            .catch(() => {
              /* ignore refresh error */
            })
        }
      })
      .catch(() => {
        if (!cancelled) setStored3dItems([])
      })
    return () => {
      cancelled = true
    }
  }, [conversationId, refreshKey])

  // Changed workspace files (the same git report ConversationFiles
  // shows), refreshed whenever a run finishes.
  useEffect(() => {
    if (!canFiles || !device) {
      setFiles([])
      return
    }
    let cancelled = false
    getDeviceGitStatus(device.id, rootPath)
      .then((status) => {
        if (cancelled) return
        setFilesError('')
        setFiles(
          status.files
            .filter((file) => file.status !== 'deleted')
            .map((file) => ({ path: file.path, status: file.status })),
        )
      })
      .catch((err: unknown) => {
        if (!cancelled) setFilesError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [canFiles, device, rootPath, refreshKey])

  // Keep the selection valid as artifacts stream in: keep the current
  // pick when it still exists, otherwise select the newest artifact.
  const selected = useMemo(() => {
    if (stored3dDetail && selectedId === `stored3d:${stored3dDetail.id}`) return null
    if (fileArtifact && selectedId === fileArtifact.id) return fileArtifact
    return artifacts.find((artifact) => artifact.id === selectedId) ?? artifacts[artifacts.length - 1] ?? null
  }, [artifacts, selectedId, fileArtifact, stored3dDetail])

  async function handleOpenStored3d(summary: RichArtifactSummary) {
    setStored3dError('')
    setFileArtifact(null)
    setSelectedId(`stored3d:${summary.id}`)
    try {
      const loaded = await getRichArtifact(summary.id)
      setStored3dDetail(loaded)
    } catch (err: unknown) {
      setStored3dError(errorMessage(err))
    }
  }

  async function handleRebuildStored3d(params: Record<string, number>) {
    if (!stored3dDetail || stored3dRebuilding) return
    setStored3dRebuilding(true)
    setStored3dError('')
    try {
      const updated = await rebuildModel3dArtifact(
        stored3dDetail.id,
        params,
        stored3dDetail.currentVersion,
      )
      setStored3dDetail(updated)
    } finally {
      setStored3dRebuilding(false)
    }
  }

  async function handleExportStored3d(fmt: Model3dExportFormat) {
    if (!stored3dDetail) return
    setStored3dError('')
    try {
      const file = await exportRichArtifact(stored3dDetail.id, fmt)
      downloadRichArtifactExport(file)
    } catch (err: unknown) {
      setStored3dError(errorMessage(err))
    }
  }

  async function handleOpenFile(entry: FileEntry) {
    if (!device) return
    setFileLoading(true)
    setFilesError('')
    try {
      const content = await readDeviceFile(device.id, entry.path)
      const artifact = artifactFromFileContent(entry.path, content.content)
      if (!artifact) {
        setFilesError(`${entry.path} is not a text file Overseeker can preview.`)
        return
      }
      setFileArtifact(artifact)
      setSelectedId(artifact.id)
    } catch (err: unknown) {
      setFilesError(errorMessage(err))
    } finally {
      setFileLoading(false)
    }
  }

  return (
    <aside className="cowork-pane artifacts-pane" aria-label="Artifacts">
      <div className="cowork-header">
        <strong>Artifacts</strong>
        <span className="muted small">{artifacts.length} from messages</span>
        <span className="spacer" />
        <button type="button" className="ghost" onClick={onClose}>
          Close
        </button>
      </div>

      <div className="artifacts-list" role="listbox" aria-label="Artifacts in this conversation">
        {artifacts.length === 0 && stored3dItems.length === 0 ? (
          <div className="cowork-pane-empty">
            <EmptyState
              title="No artifacts yet"
              description="When the assistant replies with a fenced code block (HTML, Markdown, a document, sheet, slides, SVG, or code) or generates a 3D model, it appears here as a renderable artifact."
              className="compact-empty"
            />
          </div>
        ) : (
          <>
            {stored3dItems.map((item) => {
              const rowKey = `stored3d:${item.id}`
              return (
                <button
                  key={rowKey}
                  type="button"
                  role="option"
                  aria-selected={selectedId === rowKey}
                  className={`tree-row${selectedId === rowKey ? ' selected' : ''}`}
                  onClick={() => void handleOpenStored3d(item)}
                >
                  <Tag tone="accent">model3d</Tag>
                  <span className="file-name">{item.title}</span>
                  <span className="muted small">v{item.currentVersion}</span>
                </button>
              )
            })}
            {artifacts.map((artifact) => (
              <button
                key={artifact.id}
                type="button"
                role="option"
                aria-selected={selected?.id === artifact.id}
                className={`tree-row${selected?.id === artifact.id ? ' selected' : ''}`}
                onClick={() => {
                  setFileArtifact(null)
                  setStored3dDetail(null)
                  setSelectedId(artifact.id)
                }}
              >
                <Tag tone="neutral">{artifact.kind}</Tag>
                <span className="file-name">{artifact.title}</span>
                <span className="muted small">{artifact.language}</span>
              </button>
            ))}
          </>
        )}

        {canFiles ? (
          <>
            <div className="artifacts-section">Changed files</div>
            {filesError ? <Banner tone="danger">{filesError}</Banner> : null}
            {files.length === 0 && !filesError ? (
              <p className="empty-hint cowork-pane-empty">No changed files in the workspace right now.</p>
            ) : (
              files.map((entry) => (
                <button
                  key={entry.path}
                  type="button"
                  className={`tree-row${selected?.filePath === entry.path ? ' selected' : ''}`}
                  onClick={() => void handleOpenFile(entry)}
                  title={`${entry.path} (${entry.status})`}
                >
                  <Tag tone="neutral">{entry.status}</Tag>
                  <span className="file-name">{entry.path}</span>
                </button>
              ))
            )}
            {fileLoading ? <p className="empty-hint cowork-pane-empty">Loading file…</p> : null}
          </>
        ) : null}
      </div>

      {stored3dDetail && selectedId === `stored3d:${stored3dDetail.id}` ? (
        <div className="artifacts-view">
          <div className="artifacts-actions">
            <span className="muted small" title={stored3dDetail.title}>
              {stored3dDetail.title} · v{stored3dDetail.currentVersion}
            </span>
          </div>
          {stored3dError ? <Banner tone="danger">{stored3dError}</Banner> : null}
          <Model3dView
            artifactId={stored3dDetail.id}
            content={stored3dDetail.content}
            editable
            rebuilding={stored3dRebuilding}
            onRebuild={handleRebuildStored3d}
            onExportFormat={(fmt) => void handleExportStored3d(fmt)}
          />
        </div>
      ) : selected ? (
        <ArtifactView key={selected.id} artifact={selected} />
      ) : null}
    </aside>
  )
}

/** One artifact rendered by kind, with copy + download actions. */
function ArtifactView({ artifact }: { artifact: Artifact }) {
  const [copied, setCopied] = useState(false)
  const [copyError, setCopyError] = useState('')
  // A message-derived rich artifact over the storage caps renders
  // here but was never saved to the library (the server rejects it at
  // materialization). Say so, rather than letting it look stored.
  const tooLargeToSave =
    artifact.source === 'message' &&
    isRichArtifactKind(artifact.kind) &&
    richArtifactExceedsStorageCaps(artifact.kind, artifact.content)

  async function handleCopy() {
    setCopyError('')
    try {
      await navigator.clipboard.writeText(artifact.content)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setCopyError('Copy failed — the browser denied clipboard access.')
    }
  }

  function handleDownload() {
    const blob = new Blob([artifact.content], { type: 'text/plain;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = artifactFilename(artifact)
    anchor.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }

  return (
    <div className="artifacts-view">
      <div className="artifacts-actions">
        <span className="muted small" title={artifact.filePath ?? artifact.title}>
          {artifact.filePath ?? artifact.title}
        </span>
        <span className="spacer" />
        <button type="button" className="ghost small" onClick={() => void handleCopy()}>
          {copied ? 'Copied' : 'Copy'}
        </button>
        <button type="button" className="ghost small" onClick={handleDownload}>
          Download
        </button>
      </div>
      {copyError ? <Banner tone="danger">{copyError}</Banner> : null}
      {tooLargeToSave ? (
        <Banner tone="warn" role="status">
          Too large to save to the library — shown in this chat only.
        </Banner>
      ) : null}
      {artifact.kind === 'html' ? (
        <InteractiveAppView content={artifact.content} title={artifact.title} />
      ) : artifact.kind === 'svg' ? (
        <SvgArtifactView content={artifact.content} title={artifact.title} />
      ) : artifact.kind === 'markdown' ? (
        <div className="artifacts-markdown">
          <MarkdownView source={artifact.content} />
        </div>
      ) : artifact.kind === 'document' ? (
        <div className="artifacts-markdown">
          <DocumentView content={artifact.content} />
        </div>
      ) : artifact.kind === 'sheet' ? (
        <SheetGrid content={artifact.content} title={artifact.title} />
      ) : artifact.kind === 'slides' ? (
        <SlidesView content={artifact.content} />
      ) : artifact.kind === 'app' ? (
        <InteractiveAppView content={artifact.content} title={artifact.title} />
      ) : artifact.kind === 'model3d' ? (
        <Model3dView content={artifact.content} />
      ) : (
        <pre className="artifacts-code">{artifact.content}</pre>
      )}
    </div>
  )
}

/**
 * Render an SVG artifact as a static `<img>` backed by a revocable
 * `image/svg+xml` blob URL so scripts, event handlers, external fetches, and
 * `<meta http-equiv="refresh">` cannot execute or navigate.
 */
function SvgArtifactView({ content, title }: { content: string; title: string }) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null)

  useEffect(() => {
    const blob = new Blob([content], { type: 'image/svg+xml;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    setBlobUrl(url)
    return () => {
      URL.revokeObjectURL(url)
    }
  }, [content])

  return (
    <div className="artifacts-frame artifacts-svg">
      {blobUrl ? (
        <img
          src={blobUrl}
          alt={`SVG artifact: ${title}`}
          className="artifacts-svg-img"
        />
      ) : null}
    </div>
  )
}
