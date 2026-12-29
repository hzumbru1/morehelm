import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import type { Artifact, Device, RichArtifact, RichArtifactSummary } from '@morehelm/shared'
import {
  artifactFromFileContent,
  buildSheetXlsxBytes,
  isRichArtifactKind,
  parseModel3dManifest,
  richArtifactExceedsStorageCaps,
} from '@morehelm/shared'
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
import {
  exportArtifactWithOptions,
  type ExtendedExportFormat,
  type PptxExportTheme,
} from '../artifact-collab-client.js'
import {
  ARTIFACT_VIEWPORT_PRESETS,
  buildSandboxedSvgPopoutDocument,
  buildVisualPinAgentPrompt,
  computeVersionDiffLines,
  dispatchArtifactAskAgent,
  formatVisualPinAnchor,
  resolveViewportFrameWidth,
  type ArtifactViewMode,
  type ArtifactViewportPreset,
  type VisualPinMarker,
} from '../artifact-studio.js'
import { getAvailableModel3dExports } from '../model3d-helpers.js'
import '../styles/artifacts-studio.css'
import {
  ArtifactDownloadIcon,
  computeArtifactVersions,
  downloadArtifactFile,
  resolveArtifactDownloadMeta,
  type ArtifactVersionInfo,
} from './InlineArtifactCard.js'
import { MarkdownView } from './MarkdownView.js'
import { downloadStandaloneAppHtml } from './OfflineDiagrams.js'
import {
  DocumentView,
  InteractiveAppView,
  Model3dView,
  SheetGrid,
  SlidesView,
  type Model3dExportFormat,
} from './RichArtifactViews.js'
import {
  Banner,
  Button,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuLabel,
  EmptyState,
  Icon,
  Input,
  Tag,
  Tooltip,
} from '../ui/index.js'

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

export interface ArtifactsPanelProps {
  /** Message-derived artifacts for the conversation (recomputed by Chat on every render, streaming included). */
  artifacts: Artifact[]
  /** Optional externally requested artifact ID to select (e.g. from clicking an InlineArtifactCard). */
  selectedArtifactId?: string | null
  /** Optional callback notified whenever the user selects a different artifact. */
  onSelectArtifact?: (artifactId: string | null) => void
  /** Optional conversation id so stored 3D CAD & rich artifacts appear and support rich exports. */
  conversationId?: string
  /** Signed-in user id for deriving editable permissions on stored 3D artifacts. */
  currentUserId?: string
  /** Device for the file-artifacts section; null hides it. */
  device: Device | null
  /** Conversation working directory on the device (file section root). */
  rootPath?: string
  /** Bump to reload the changed-files list and stored 3D models. */
  refreshKey: number
  /** Optional preloaded stored 3D models from Chat so counts/list stay synced across tabs. */
  stored3dItems?: RichArtifactSummary[]
  /** Called after rebuilding a stored 3D artifact so parent summaries stay in sync. */
  onStored3dUpdated?: (updated: RichArtifact) => void
  onClose: () => void
  /** Open a stored 3D model full screen beside the chat. */
  onOpenFullScreen?: (artifactId: string) => void
  /** Optional callback to insert a generated fix/refinement prompt into the chat composer. */
  onAskAgent?: (prompt: string) => void
}

interface FileEntry {
  path: string
  status: string
}

function downloadSheetXlsxClient(content: string, title?: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return
  const bytes = buildSheetXlsxBytes(content, title)
  const blobBytes = new Uint8Array(bytes.byteLength)
  blobBytes.set(bytes)
  const blob = new Blob([blobBytes], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  })
  const slug =
    (title ?? 'sheet')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'sheet'
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `${slug}.xlsx`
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

export function ArtifactsPanel({
  artifacts,
  selectedArtifactId,
  onSelectArtifact,
  conversationId,
  currentUserId,
  device,
  rootPath,
  refreshKey,
  stored3dItems: propStored3dItems,
  onStored3dUpdated,
  onClose,
  onOpenFullScreen,
  onAskAgent,
}: ArtifactsPanelProps) {
  const [selectedId, setSelectedId] = useState<string | null>(selectedArtifactId ?? null)
  const [files, setFiles] = useState<FileEntry[]>([])
  const [filesError, setFilesError] = useState('')
  const [fileArtifact, setFileArtifact] = useState<Artifact | null>(null)
  const [fileLoading, setFileLoading] = useState(false)
  const [localStored3dItems, setLocalStored3dItems] = useState<RichArtifactSummary[]>([])
  const [storedRichItems, setStoredRichItems] = useState<RichArtifactSummary[]>([])
  const [stored3dDetail, setStored3dDetail] = useState<RichArtifact | null>(null)
  const [stored3dLoading, setStored3dLoading] = useState(false)
  const [stored3dError, setStored3dError] = useState('')
  const [stored3dRebuilding, setStored3dRebuilding] = useState(false)
  const [stored3dExporting, setStored3dExporting] = useState(false)

  const stored3dLoadSeqRef = useRef(0)
  const stored3dDetailRef = useRef<RichArtifact | null>(null)
  stored3dDetailRef.current = stored3dDetail
  const selectedIdRef = useRef<string | null>(null)
  selectedIdRef.current = selectedId
  const seenStored3dIdsRef = useRef<Set<string>>(new Set())
  const initializedStored3dRef = useRef(false)

  const stored3dItems = propStored3dItems ?? localStored3dItems
  const canFiles = device?.kind === 'open-terminal'

  const artifactVersions = useMemo(
    () => computeArtifactVersions(artifacts),
    [artifacts],
  )

  const selectArtifactId = useCallback(
    (nextId: string | null) => {
      setSelectedId(nextId)
      onSelectArtifact?.(nextId)
    },
    [onSelectArtifact],
  )

  const loadStored3dDetail = useCallback(async (id: string) => {
    const seq = ++stored3dLoadSeqRef.current
    setStored3dLoading(true)
    setStored3dError('')
    try {
      const loaded = await getRichArtifact(id)
      if (seq !== stored3dLoadSeqRef.current) return
      setStored3dDetail(loaded)
    } catch (err: unknown) {
      if (seq !== stored3dLoadSeqRef.current) return
      setStored3dDetail((prev) => (prev?.id === id ? null : prev))
      setStored3dError(errorMessage(err))
    } finally {
      if (seq === stored3dLoadSeqRef.current) {
        setStored3dLoading(false)
      }
    }
  }, [])

  // Sync external selection requests (e.g. clicking an InlineArtifactCard in Chat).
  useEffect(() => {
    if (!selectedArtifactId || selectedArtifactId === selectedIdRef.current) return
    if (selectedArtifactId.startsWith('stored3d:')) {
      setFileArtifact(null)
      setSelectedId(selectedArtifactId)
      void loadStored3dDetail(selectedArtifactId.slice('stored3d:'.length))
      return
    }
    stored3dLoadSeqRef.current += 1
    setFileArtifact(null)
    setStored3dDetail(null)
    setStored3dError('')
    setSelectedId(selectedArtifactId)
  }, [selectedArtifactId, loadStored3dDetail])

  // Reset stored 3D state cleanly whenever the conversation changes.
  useEffect(() => {
    stored3dLoadSeqRef.current += 1
    seenStored3dIdsRef.current = new Set()
    initializedStored3dRef.current = false
    selectedIdRef.current = selectedArtifactId ?? null
    stored3dDetailRef.current = null
    setSelectedId(selectedArtifactId ?? null)
    setFileArtifact(null)
    setStored3dDetail(null)
    setStored3dError('')
    setStored3dLoading(false)
    setStoredRichItems([])
    if (propStored3dItems === undefined) {
      setLocalStored3dItems([])
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId, propStored3dItems === undefined])

  // Fetch stored 3D CAD artifacts directly only when parent did not pass them.
  useEffect(() => {
    if (propStored3dItems !== undefined) return
    if (!conversationId) {
      setLocalStored3dItems([])
      return
    }
    let cancelled = false
    listRichArtifacts({ kind: 'model3d', conversationId })
      .then((list) => {
        if (!cancelled) setLocalStored3dItems(list)
      })
      .catch(() => {
        if (!cancelled) setLocalStored3dItems([])
      })
    return () => {
      cancelled = true
    }
  }, [conversationId, refreshKey, propStored3dItems])

  // Best-effort lookup of stored conversation rich artifacts (document/slides/sheet)
  // so rich server exporters (.docx, .pdf, .xlsx) are directly reachable in-canvas.
  useEffect(() => {
    if (!conversationId) {
      setStoredRichItems([])
      return
    }
    let cancelled = false
    listRichArtifacts({ conversationId })
      .then((list) => {
        if (!cancelled) setStoredRichItems(list)
      })
      .catch(() => {
        if (!cancelled) setStoredRichItems([])
      })
    return () => {
      cancelled = true
    }
  }, [conversationId, refreshKey])

  // Auto-select newest stored 3D model when nothing is selected or a brand-new model arrives,
  // and refresh the currently open 3D model if its version/updatedAt changed.
  useEffect(() => {
    if (stored3dItems.length === 0) {
      if (selectedIdRef.current?.startsWith('stored3d:')) {
        stored3dLoadSeqRef.current += 1
        selectArtifactId(null)
        setStored3dDetail(null)
        setStored3dError('')
      }
      seenStored3dIdsRef.current = new Set()
      initializedStored3dRef.current = true
      return
    }

    const newlyArrived = initializedStored3dRef.current
      ? stored3dItems.find((item) => !seenStored3dIdsRef.current.has(item.id))
      : undefined
    seenStored3dIdsRef.current = new Set(stored3dItems.map((item) => item.id))
    initializedStored3dRef.current = true

    const currentSel = selectedIdRef.current
    if (newlyArrived) {
      setFileArtifact(null)
      selectArtifactId(`stored3d:${newlyArrived.id}`)
      void loadStored3dDetail(newlyArrived.id)
      return
    }
    if (!currentSel) {
      const newest = stored3dItems[0]!
      setFileArtifact(null)
      selectArtifactId(`stored3d:${newest.id}`)
      void loadStored3dDetail(newest.id)
      return
    }
    if (currentSel.startsWith('stored3d:')) {
      const openId = currentSel.slice('stored3d:'.length)
      const matchingSummary = stored3dItems.find((item) => item.id === openId)
      const openDetail = stored3dDetailRef.current
      if (
        matchingSummary &&
        (!openDetail ||
          openDetail.id !== openId ||
          openDetail.currentVersion !== matchingSummary.currentVersion ||
          openDetail.updatedAt !== matchingSummary.updatedAt)
      ) {
        void loadStored3dDetail(openId)
      }
    }
  }, [stored3dItems, loadStored3dDetail, selectArtifactId])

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
    if (selectedId?.startsWith('stored3d:')) return null
    if (fileArtifact && selectedId === fileArtifact.id) return fileArtifact
    return artifacts.find((artifact) => artifact.id === selectedId) ?? artifacts[artifacts.length - 1] ?? null
  }, [artifacts, selectedId, fileArtifact])

  const selectedVersionInfo = selected ? artifactVersions.get(selected.id) : undefined

  const matchedStoredRich = useMemo(() => {
    if (!selected || selected.source !== 'message' || !isRichArtifactKind(selected.kind)) {
      return null
    }
    const needle = selected.title.trim().toLowerCase()
    return (
      storedRichItems.find(
        (item) => item.kind === selected.kind && item.title.trim().toLowerCase() === needle,
      ) ?? null
    )
  }, [selected, storedRichItems])

  const stored3dExportOptions = useMemo(() => {
    if (!stored3dDetail) return []
    const manifest = parseModel3dManifest(stored3dDetail.content)
    return manifest ? getAvailableModel3dExports(manifest) : []
  }, [stored3dDetail])

  async function handleOpenStored3d(summary: RichArtifactSummary) {
    setFileArtifact(null)
    selectArtifactId(`stored3d:${summary.id}`)
    await loadStored3dDetail(summary.id)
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
      setLocalStored3dItems((prev) =>
        prev.map((item) =>
          item.id === updated.id
            ? {
                ...item,
                title: updated.title,
                currentVersion: updated.currentVersion,
                updatedAt: updated.updatedAt,
              }
            : item,
        ),
      )
      onStored3dUpdated?.(updated)
    } finally {
      setStored3dRebuilding(false)
    }
  }

  async function handleExportStored3d(fmt: Model3dExportFormat) {
    if (!stored3dDetail || stored3dExporting) return
    setStored3dExporting(true)
    setStored3dError('')
    try {
      const file = await exportRichArtifact(stored3dDetail.id, fmt)
      downloadRichArtifactExport(file)
    } catch (err: unknown) {
      setStored3dError(errorMessage(err))
    } finally {
      setStored3dExporting(false)
    }
  }

  function handleDownloadStored3dManifest() {
    if (!stored3dDetail) return
    downloadArtifactFile({
      id: `stored3d:${stored3dDetail.id}`,
      source: 'message',
      language: 'model3d',
      kind: 'model3d',
      title: stored3dDetail.title,
      content: stored3dDetail.content,
    })
  }

  async function handlePrimaryStored3dDownload() {
    if (!stored3dDetail) return
    const glbOption = stored3dExportOptions.find((opt) => opt.format === 'glb')
    const preferred = glbOption ?? stored3dExportOptions[0]
    if (preferred) {
      await handleExportStored3d(preferred.format)
      return
    }
    handleDownloadStored3dManifest()
  }

  async function handleOpenFile(entry: FileEntry) {
    if (!device) return
    setFileLoading(true)
    setFilesError('')
    try {
      const content = await readDeviceFile(device.id, entry.path)
      const artifact = artifactFromFileContent(entry.path, content.content)
      if (!artifact) {
        setFilesError(`${entry.path} is not a text file MoreHelm can preview.`)
        return
      }
      setFileArtifact(artifact)
      selectArtifactId(artifact.id)
    } catch (err: unknown) {
      setFilesError(errorMessage(err))
    } finally {
      setFileLoading(false)
    }
  }

  function handleSelectMessageArtifact(artifactId: string) {
    stored3dLoadSeqRef.current += 1
    setFileArtifact(null)
    setStored3dDetail(null)
    setStored3dError('')
    selectArtifactId(artifactId)
  }

  const totalArtifactCount = artifacts.length + stored3dItems.length
  const headerCountLabel =
    stored3dItems.length > 0 && artifacts.length > 0
      ? `${totalArtifactCount} total (${stored3dItems.length} 3D, ${artifacts.length} from messages)`
      : stored3dItems.length > 0
        ? `${stored3dItems.length} 3D model${stored3dItems.length === 1 ? '' : 's'}`
        : `${artifacts.length} from messages`

  const isStored3dCreator = Boolean(
    stored3dDetail &&
      (!currentUserId || !stored3dDetail.createdBy || stored3dDetail.createdBy === currentUserId),
  )
  const canEditStored3d = Boolean(
    stored3dDetail && (isStored3dCreator || stored3dDetail.orgEditable),
  )

  return (
    <aside className="cowork-pane artifacts-pane" aria-label="Artifacts">
      <div className="cowork-header">
        <strong>Artifacts</strong>
        <span className="muted small">{headerCountLabel}</span>
        <span className="spacer" />
        <Button variant="ghost" size="sm" onClick={onClose}>
          Close
        </Button>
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
                  <Tag tone="neutral">v{item.currentVersion}</Tag>
                </button>
              )
            })}
            {artifacts.map((artifact) => {
              const ver = artifactVersions.get(artifact.id)
              return (
                <button
                  key={artifact.id}
                  type="button"
                  role="option"
                  aria-selected={selected?.id === artifact.id}
                  className={`tree-row${selected?.id === artifact.id ? ' selected' : ''}`}
                  onClick={() => handleSelectMessageArtifact(artifact.id)}
                >
                  <Tag tone="neutral">{artifact.kind}</Tag>
                  <span className="file-name">{artifact.title}</span>
                  {ver && ver.totalVersions > 1 ? (
                    <Tag tone="accent">
                      v{ver.version} of {ver.totalVersions}
                    </Tag>
                  ) : null}
                  <span className="muted small">{artifact.language}</span>
                </button>
              )
            })}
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

      {selectedId?.startsWith('stored3d:') ? (
        <div className="artifacts-view">
          {stored3dDetail && selectedId === `stored3d:${stored3dDetail.id}` ? (
            <div className="artifacts-actions">
              <span className="muted small" title={stored3dDetail.title}>
                {stored3dDetail.title}
              </span>
              <Tag tone="accent">
                {stored3dDetail.versions.length > 1
                  ? `v${stored3dDetail.currentVersion} of ${stored3dDetail.versions.length}`
                  : `v${stored3dDetail.currentVersion}`}
              </Tag>
              <span className="spacer" />
              <div className="artifacts-actions-group">
                {onOpenFullScreen ? (
                  <Button variant="primary" size="sm" onClick={() => onOpenFullScreen(stored3dDetail.id)}>
                    Full screen
                  </Button>
                ) : null}
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={stored3dExporting}
                  onClick={() => void handlePrimaryStored3dDownload()}
                >
                  <ArtifactDownloadIcon />
                  {stored3dExporting ? 'Downloading…' : 'Download'}
                </Button>
                <DropdownMenu
                  align="end"
                  ariaLabel="3D model export formats"
                  trigger={
                    <Button variant="ghost" size="sm" disabled={stored3dExporting}>
                      Export ▾
                    </Button>
                  }
                >
                  {stored3dExportOptions.map((opt) => (
                    <DropdownMenuItem
                      key={opt.format}
                      onClick={() => void handleExportStored3d(opt.format)}
                    >
                      {opt.label}
                    </DropdownMenuItem>
                  ))}
                  <DropdownMenuItem onClick={handleDownloadStored3dManifest}>
                    Manifest (.model3d.json)
                  </DropdownMenuItem>
                </DropdownMenu>
              </div>
            </div>
          ) : null}
          {stored3dError ? <Banner tone="danger">{stored3dError}</Banner> : null}
          {stored3dLoading && (!stored3dDetail || selectedId !== `stored3d:${stored3dDetail.id}`) ? (
            <p className="empty-hint cowork-pane-empty">Loading 3D model…</p>
          ) : stored3dDetail && selectedId === `stored3d:${stored3dDetail.id}` ? (
            <Model3dView
              artifactId={stored3dDetail.id}
              content={stored3dDetail.content}
              editable={canEditStored3d}
              rebuilding={stored3dRebuilding}
              onRebuild={canEditStored3d ? handleRebuildStored3d : undefined}
              onExportFormat={(fmt) => void handleExportStored3d(fmt)}
              onAsk={onAskAgent}
            />
          ) : null}
        </div>
      ) : selected ? (
        <ArtifactView
          key={selected.id}
          artifact={selected}
          versionInfo={selectedVersionInfo}
          siblingArtifacts={
            selectedVersionInfo
              ? selectedVersionInfo.siblingIds
                  .map((id) => artifacts.find((item) => item.id === id))
                  .filter((item): item is Artifact => Boolean(item))
              : [selected]
          }
          storedRichArtifact={matchedStoredRich}
          onSelectVersion={handleSelectMessageArtifact}
          onAskAgent={onAskAgent}
        />
      ) : null}
    </aside>
  )
}

interface ArtifactViewProps {
  artifact: Artifact
  versionInfo?: ArtifactVersionInfo
  siblingArtifacts?: readonly Artifact[]
  storedRichArtifact?: RichArtifactSummary | null
  onSelectVersion?: (artifactId: string) => void
  onAskAgent?: (prompt: string) => void
}

/** One artifact rendered by kind, with Preview/Code/Diff tabs, version switcher, copy, download, and rich exports. */
function ArtifactView({
  artifact,
  versionInfo,
  siblingArtifacts = [artifact],
  storedRichArtifact = null,
  onSelectVersion,
  onAskAgent,
}: ArtifactViewProps) {
  const isPureCode = artifact.kind === 'code'
  const [viewMode, setViewMode] = useState<ArtifactViewMode>(isPureCode ? 'code' : 'preview')
  const [copied, setCopied] = useState(false)
  const [actionError, setActionError] = useState('')
  const [agentNotice, setAgentNotice] = useState('')
  const [exporting, setExporting] = useState(false)

  const downloadMeta = useMemo(() => resolveArtifactDownloadMeta(artifact), [artifact])
  const hasMultipleVersions = Boolean(versionInfo && versionInfo.totalVersions > 1)
  const previousSibling = useMemo(() => {
    if (!versionInfo || versionInfo.version <= 1) return null
    const prevId = versionInfo.siblingIds[versionInfo.version - 2]
    return siblingArtifacts.find((item) => item.id === prevId) ?? null
  }, [versionInfo, siblingArtifacts])

  const defaultCompareId =
    previousSibling?.id ??
    siblingArtifacts.find((item) => item.id !== artifact.id)?.id ??
    null
  const [compareFromId, setCompareFromId] = useState<string | null>(defaultCompareId)

  const compareFromArtifact = useMemo(() => {
    if (!hasMultipleVersions) return null
    return (
      siblingArtifacts.find((item) => item.id === compareFromId) ??
      previousSibling ??
      siblingArtifacts.find((item) => item.id !== artifact.id) ??
      null
    )
  }, [hasMultipleVersions, siblingArtifacts, compareFromId, previousSibling, artifact.id])

  const versionDiff = useMemo(() => {
    if (viewMode !== 'diff' || !compareFromArtifact) return null
    return computeVersionDiffLines(compareFromArtifact.content, artifact.content)
  }, [viewMode, compareFromArtifact, artifact.content])

  // A message-derived rich artifact over the storage caps renders
  // here but was never saved to the library (the server rejects it at
  // materialization). Say so, rather than letting it look stored.
  const tooLargeToSave =
    artifact.source === 'message' &&
    isRichArtifactKind(artifact.kind) &&
    richArtifactExceedsStorageCaps(artifact.kind, artifact.content)

  async function handleCopy() {
    setActionError('')
    try {
      await navigator.clipboard.writeText(artifact.content)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setActionError('Copy failed — the browser denied clipboard access.')
    }
  }

  function handleDownload() {
    setActionError('')
    downloadArtifactFile(artifact)
  }

  async function handleAskRestoreOrIterate(versionNum: number) {
    const prompt = `Use version v${versionNum} of artifact "${artifact.title}" as the active base and produce the next refined version.`
    const status = await dispatchArtifactAskAgent(prompt, onAskAgent)
    setAgentNotice(
      status === 'sent'
        ? `Sent v${versionNum} restore prompt to chat.`
        : status === 'copied'
          ? `Copied v${versionNum} prompt — paste into chat.`
          : `Prepared v${versionNum} prompt for chat.`,
    )
  }

  async function handleServerRichExport(
    format: ExtendedExportFormat,
    theme?: PptxExportTheme,
  ) {
    if (!storedRichArtifact || exporting) return
    setExporting(true)
    setActionError('')
    try {
      const file = await exportArtifactWithOptions(storedRichArtifact.id, format, { theme })
      downloadRichArtifactExport(file)
    } catch (err: unknown) {
      setActionError(errorMessage(err))
    } finally {
      setExporting(false)
    }
  }

  async function handleExportSheetXlsx() {
    if (exporting) return
    setExporting(true)
    setActionError('')
    try {
      if (storedRichArtifact) {
        const file = await exportArtifactWithOptions(storedRichArtifact.id, 'xlsx')
        downloadRichArtifactExport(file)
      } else {
        downloadSheetXlsxClient(artifact.content, artifact.title)
      }
    } catch {
      // Fall back to client-side Excel generation if server export is unavailable.
      try {
        downloadSheetXlsxClient(artifact.content, artifact.title)
      } catch (fallbackErr: unknown) {
        setActionError(errorMessage(fallbackErr))
      }
    } finally {
      setExporting(false)
    }
  }

  const hasRichExportMenu =
    artifact.kind === 'sheet' ||
    artifact.kind === 'app' ||
    artifact.kind === 'html' ||
    (Boolean(storedRichArtifact) &&
      (artifact.kind === 'document' || artifact.kind === 'slides'))

  const compareFromVersionNumber = compareFromArtifact && versionInfo
    ? versionInfo.siblingIds.indexOf(compareFromArtifact.id) + 1
    : null

  return (
    <div className="artifacts-view">
      <div className="artifacts-actions">
        <span className="muted small" title={artifact.filePath ?? artifact.title}>
          {artifact.filePath ?? artifact.title}
        </span>

        {!isPureCode || hasMultipleVersions ? (
          <div className="studio-segmented" role="group" aria-label="Artifact view mode">
            {!isPureCode ? (
              <button
                type="button"
                className={`studio-segmented-btn${viewMode === 'preview' ? ' active' : ''}`}
                aria-pressed={viewMode === 'preview'}
                onClick={() => setViewMode('preview')}
              >
                <Icon name="layers" size={13} />
                Preview
              </button>
            ) : null}
            <button
              type="button"
              className={`studio-segmented-btn${viewMode === 'code' ? ' active' : ''}`}
              aria-pressed={viewMode === 'code'}
              onClick={() => setViewMode('code')}
            >
              <Icon name="file-text" size={13} />
              Code
            </button>
            {hasMultipleVersions ? (
              <button
                type="button"
                className={`studio-segmented-btn${viewMode === 'diff' ? ' active' : ''}`}
                aria-pressed={viewMode === 'diff'}
                onClick={() => setViewMode('diff')}
              >
                <Icon name="diff" size={13} />
                Diff
              </button>
            ) : null}
          </div>
        ) : null}

        {hasMultipleVersions && versionInfo ? (
          <span className="artifacts-version-nav" role="group" aria-label="Artifact versions">
            {onSelectVersion ? (
              <Tooltip content="Previous version" disabled={versionInfo.version <= 1}>
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  aria-label="Previous version"
                  disabled={versionInfo.version <= 1}
                  onClick={() => {
                    const prevId = versionInfo.siblingIds[versionInfo.version - 2]
                    if (prevId) onSelectVersion(prevId)
                  }}
                >
                  ‹
                </Button>
              </Tooltip>
            ) : null}
            <DropdownMenu
              align="start"
              ariaLabel="Switch artifact version"
              trigger={
                <button type="button" className="studio-version-trigger">
                  v{versionInfo.version} of {versionInfo.totalVersions}
                  <Icon name="chevron-down" size={12} />
                </button>
              }
            >
              <DropdownMenuLabel>Versions</DropdownMenuLabel>
              {versionInfo.siblingIds.map((siblingId, idx) => {
                const verNum = idx + 1
                const sibling = siblingArtifacts.find((item) => item.id === siblingId)
                const lines = sibling ? sibling.content.split('\n').length : 0
                const isCurrent = siblingId === artifact.id
                return (
                  <DropdownMenuItem
                    key={siblingId}
                    onClick={() => {
                      if (!isCurrent) onSelectVersion?.(siblingId)
                    }}
                  >
                    {isCurrent ? '✓ ' : ''}v{verNum} · {lines} {lines === 1 ? 'line' : 'lines'}
                  </DropdownMenuItem>
                )
              })}
              <DropdownMenuLabel>Actions</DropdownMenuLabel>
              <DropdownMenuItem onClick={() => setViewMode('diff')}>
                Compare versions (Diff)
              </DropdownMenuItem>
              {versionInfo.version < versionInfo.totalVersions ? (
                <DropdownMenuItem
                  onClick={() => void handleAskRestoreOrIterate(versionInfo.version)}
                >
                  Restore v{versionInfo.version} via agent
                </DropdownMenuItem>
              ) : null}
            </DropdownMenu>
            {onSelectVersion ? (
              <Tooltip
                content="Next version"
                disabled={versionInfo.version >= versionInfo.totalVersions}
              >
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  aria-label="Next version"
                  disabled={versionInfo.version >= versionInfo.totalVersions}
                  onClick={() => {
                    const nextId = versionInfo.siblingIds[versionInfo.version]
                    if (nextId) onSelectVersion(nextId)
                  }}
                >
                  ›
                </Button>
              </Tooltip>
            ) : null}
          </span>
        ) : null}
        <span className="spacer" />
        <div className="artifacts-actions-group">
          <Button variant="ghost" size="sm" onClick={() => void handleCopy()}>
            <Icon name={copied ? 'check' : 'copy'} size={14} />
            {copied ? 'Copied' : 'Copy'}
          </Button>
          <Tooltip content={`Download ${downloadMeta.filename}`}>
            <Button variant="secondary" size="sm" onClick={handleDownload}>
              <ArtifactDownloadIcon />
              Download
            </Button>
          </Tooltip>
          {hasRichExportMenu ? (
            <DropdownMenu
              align="end"
              ariaLabel="Additional export formats"
              trigger={
                <Button variant="ghost" size="sm" disabled={exporting}>
                  <Icon name="download" size={14} />
                  {exporting ? 'Exporting…' : 'Export'}
                  <Icon name="chevron-down" size={12} />
                </Button>
              }
            >
              {artifact.kind === 'sheet' ? (
                <>
                  <DropdownMenuItem onClick={() => void handleExportSheetXlsx()}>
                    <Icon name="grid" size={14} />
                    Excel workbook (.xlsx)
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={handleDownload}>
                    <Icon name="file-text" size={14} />
                    CSV ({downloadMeta.filename})
                  </DropdownMenuItem>
                </>
              ) : null}
              {artifact.kind === 'document' && storedRichArtifact ? (
                <>
                  <DropdownMenuItem onClick={() => void handleServerRichExport('docx')}>
                    <Icon name="file-text" size={14} />
                    Word document (.docx)
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void handleServerRichExport('pdf')}>
                    <Icon name="download" size={14} />
                    PDF document (.pdf)
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={handleDownload}>
                    <Icon name="file-text" size={14} />
                    Markdown ({downloadMeta.filename})
                  </DropdownMenuItem>
                </>
              ) : null}
              {artifact.kind === 'slides' && storedRichArtifact ? (
                <>
                  <DropdownMenuItem onClick={() => void handleServerRichExport('pptx', 'dark')}>
                    <Icon name="layers" size={14} />
                    PowerPoint (.pptx — Dark)
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void handleServerRichExport('pptx', 'light')}>
                    <Icon name="sun" size={14} />
                    PowerPoint (.pptx — Light)
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void handleServerRichExport('pdf')}>
                    <Icon name="download" size={14} />
                    PDF slides (.pdf)
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={handleDownload}>
                    <Icon name="file-text" size={14} />
                    Markdown ({downloadMeta.filename})
                  </DropdownMenuItem>
                </>
              ) : null}
              {artifact.kind === 'app' || artifact.kind === 'html' ? (
                <>
                  <DropdownMenuItem
                    onClick={() => downloadStandaloneAppHtml(artifact.content, artifact.title)}
                  >
                    <Icon name="download" size={14} />
                    Standalone offline app (.html)
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={handleDownload}>
                    <Icon name="file-text" size={14} />
                    Raw HTML ({downloadMeta.filename})
                  </DropdownMenuItem>
                </>
              ) : null}
            </DropdownMenu>
          ) : null}
        </div>
      </div>
      {actionError ? <Banner tone="danger">{actionError}</Banner> : null}
      {agentNotice ? (
        <Banner tone="ok" role="status">
          {agentNotice}
        </Banner>
      ) : null}
      {tooLargeToSave ? (
        <Banner tone="warn" role="status">
          Too large to save to the library — shown in this chat only.
        </Banner>
      ) : null}
      {viewMode === 'code' ? (
        <pre className="artifacts-code">{artifact.content}</pre>
      ) : viewMode === 'diff' && versionDiff && compareFromArtifact && versionInfo ? (
        <div className="studio-diff-view" role="region" aria-label="Artifact version diff">
          <div className="studio-diff-bar">
            <strong>
              v{compareFromVersionNumber ?? '?'} → v{versionInfo.version}
            </strong>
            <Tag tone="ok">+{versionDiff.addedCount}</Tag>
            <Tag tone="danger">-{versionDiff.removedCount}</Tag>
            {versionDiff.truncated ? <Tag tone="warn">Large diff capped</Tag> : null}
            <span className="spacer" />
            {siblingArtifacts.length > 2 ? (
              <DropdownMenu
                align="end"
                ariaLabel="Choose base version for diff"
                trigger={
                  <Button variant="ghost" size="sm">
                    Base: v{compareFromVersionNumber ?? '?'} ▾
                  </Button>
                }
              >
                {versionInfo.siblingIds.map((siblingId, idx) => {
                  if (siblingId === artifact.id) return null
                  return (
                    <DropdownMenuItem
                      key={siblingId}
                      onClick={() => setCompareFromId(siblingId)}
                    >
                      Compare from v{idx + 1}
                    </DropdownMenuItem>
                  )
                })}
              </DropdownMenu>
            ) : null}
          </div>
          <div className="studio-diff-scroll">
            {versionDiff.lines.map((line, idx) => (
              <div
                key={idx}
                className={
                  line.kind === 'add'
                    ? 'studio-diff-row studio-diff-row-add'
                    : line.kind === 'remove'
                      ? 'studio-diff-row studio-diff-row-remove'
                      : 'studio-diff-row'
                }
              >
                <span className="studio-diff-ln">{line.oldLine ?? ''}</span>
                <span className="studio-diff-ln">{line.newLine ?? ''}</span>
                <span className="studio-diff-marker">
                  {line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' '}
                </span>
                <span>{line.text}</span>
              </div>
            ))}
          </div>
        </div>
      ) : artifact.kind === 'html' ? (
        <InteractiveAppView
          content={artifact.content}
          title={artifact.title}
          onAskAgent={onAskAgent}
        />
      ) : artifact.kind === 'svg' ? (
        <SvgArtifactView
          content={artifact.content}
          title={artifact.title}
          onAskAgent={onAskAgent}
        />
      ) : artifact.kind === 'markdown' ? (
        <div className="artifacts-markdown">
          <MarkdownView source={artifact.content} />
        </div>
      ) : artifact.kind === 'document' ? (
        <div className="artifacts-markdown">
          <DocumentView content={artifact.content} />
        </div>
      ) : artifact.kind === 'sheet' ? (
        <SheetGrid
          content={artifact.content}
          title={artifact.title}
          onExportXlsx={
            storedRichArtifact ? () => handleServerRichExport('xlsx') : undefined
          }
        />
      ) : artifact.kind === 'slides' ? (
        <SlidesView content={artifact.content} />
      ) : artifact.kind === 'app' ? (
        <InteractiveAppView
          content={artifact.content}
          title={artifact.title}
          onAskAgent={onAskAgent}
        />
      ) : artifact.kind === 'model3d' ? (
        <Model3dView content={artifact.content} onAsk={onAskAgent} />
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
 *
 * Includes responsive viewport framing, 1-click pop-out, and click-to-pin visual comments.
 */
function SvgArtifactView({
  content,
  title,
  onAskAgent,
}: {
  content: string
  title: string
  onAskAgent?: (prompt: string) => void
}) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  const [viewport, setViewport] = useState<ArtifactViewportPreset>('desktop')
  const [pinMode, setPinMode] = useState(false)
  const [pins, setPins] = useState<VisualPinMarker[]>([])
  const [activePin, setActivePin] = useState<VisualPinMarker | null>(null)
  const [pinNote, setPinNote] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    const blob = new Blob([content], { type: 'image/svg+xml;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    setBlobUrl(url)
    setPins([])
    setActivePin(null)
    setPinNote('')
    setNotice('')
    return () => {
      URL.revokeObjectURL(url)
    }
  }, [content])

  const vpFrame = resolveViewportFrameWidth(viewport)

  function handlePopOut() {
    if (!content.trim() || typeof window === 'undefined' || typeof URL === 'undefined') return
    // Security: NEVER call `window.open` directly on a raw `image/svg+xml` blob URL,
    // which would execute inline `<svg onload=...>` scripts on the hub's origin.
    // Open a script-free CSP-locked HTML wrapper embedding the SVG strictly via `<img>`.
    const safeDoc = buildSandboxedSvgPopoutDocument(content, title)
    const wrapperBlob = new Blob([safeDoc], { type: 'text/html;charset=utf-8' })
    const wrapperUrl = URL.createObjectURL(wrapperBlob)
    window.open(wrapperUrl, '_blank', 'noopener,noreferrer')
    window.setTimeout(() => URL.revokeObjectURL(wrapperUrl), 60_000)
  }

  function handleCanvasPin(event: ReactMouseEvent<HTMLButtonElement>) {
    const rect = event.currentTarget.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    const xPercent = ((event.clientX - rect.left) / rect.width) * 100
    const yPercent = ((event.clientY - rect.top) / rect.height) * 100
    const anchor = formatVisualPinAnchor({ xPercent, yPercent, viewport, title })
    const marker: VisualPinMarker = {
      id: `svg-pin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      number: pins.length + 1,
      xPercent: anchor.xPercent,
      yPercent: anchor.yPercent,
      anchorRef: anchor.anchorRef,
      viewport,
    }
    setPins((prev) => [...prev, marker])
    setActivePin(marker)
    setPinNote('')
    setNotice('')
  }

  async function handleAskForPin() {
    if (!activePin) return
    const prompt = buildVisualPinAgentPrompt({
      title,
      anchorRef: activePin.anchorRef,
      viewport: activePin.viewport ?? viewport,
      note: pinNote,
    })
    const status = await dispatchArtifactAskAgent(prompt, onAskAgent)
    setNotice(
      status === 'sent'
        ? 'Pinned SVG feedback added to chat.'
        : status === 'copied'
          ? 'Pinned SVG prompt copied — paste into chat.'
          : 'Pinned SVG prompt ready.',
    )
    setPinNote('')
  }

  return (
    <div className="interactive-app-view">
      <div className="small interactive-app-toolbar">
        <div className="studio-segmented" role="group" aria-label="SVG preview viewport size">
          {ARTIFACT_VIEWPORT_PRESETS.map((preset) => (
            <button
              key={preset.preset}
              type="button"
              className={`studio-segmented-btn${viewport === preset.preset ? ' active' : ''}`}
              aria-pressed={viewport === preset.preset}
              onClick={() => setViewport(preset.preset)}
            >
              {preset.label}
            </button>
          ))}
        </div>
        <Button
          variant={pinMode ? 'tonal' : 'ghost'}
          size="sm"
          aria-pressed={pinMode}
          onClick={() => setPinMode((prev) => !prev)}
        >
          <Icon name="message" size={14} />
          {pinMode ? 'Pinning' : 'Pin comment'}
        </Button>
        <span className="spacer" />
        <Button variant="ghost" size="sm" disabled={!blobUrl} onClick={handlePopOut}>
          <Icon name="external-link" size={14} />
          Pop out
        </Button>
      </div>

      {notice ? (
        <Banner tone="ok" role="status">
          {notice}
        </Banner>
      ) : null}

      {activePin ? (
        <div className="artifact-pin-composer" role="region" aria-label="Visual pin on SVG">
          <div className="artifact-pin-composer-head">
            <Tag tone="accent">
              Pin #{activePin.number} · {activePin.xPercent.toFixed(1)}%, {activePin.yPercent.toFixed(1)}%
            </Tag>
            <span className="spacer" />
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setPins((prev) => prev.filter((p) => p.id !== activePin.id))
                setActivePin(null)
              }}
            >
              Remove
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setActivePin(null)}>
              Done
            </Button>
          </div>
          <div className="artifact-pin-composer-row">
            <Input
              className="artifact-pin-input"
              aria-label="Feedback for pinned SVG point"
              placeholder="Describe the change for this spot…"
              value={pinNote}
              onChange={(e) => setPinNote(e.target.value)}
            />
            <Button
              variant="primary"
              size="sm"
              disabled={!pinNote.trim()}
              onClick={() => void handleAskForPin()}
            >
              <Icon name="sparkles" size={14} />
              Ask agent
            </Button>
          </div>
        </div>
      ) : null}

      <div
        className={
          viewport === 'desktop'
            ? 'studio-viewport-stage studio-viewport-stage-full'
            : 'studio-viewport-stage'
        }
      >
        <div className="studio-viewport-canvas" style={{ width: vpFrame.width }}>
          <div className="studio-viewport-frame-wrap">
            <div className="artifacts-frame artifacts-svg">
              {blobUrl ? (
                <img
                  src={blobUrl}
                  alt={`SVG artifact: ${title}`}
                  className="artifacts-svg-img"
                />
              ) : null}
            </div>
            {pinMode ? (
              <button
                type="button"
                className="studio-pin-capture"
                aria-label="Click SVG preview to place a visual comment pin"
                onClick={handleCanvasPin}
              />
            ) : null}
            {pins.length > 0 ? (
              <div className="studio-pin-layer" aria-label="SVG visual pins">
                {pins.map((pin) => (
                  <button
                    key={pin.id}
                    type="button"
                    className={`artifact-pin-badge${activePin?.id === pin.id ? ' active' : ''}`}
                    style={{ left: `${pin.xPercent}%`, top: `${pin.yPercent}%` }}
                    aria-label={`Pin ${pin.number} at ${pin.xPercent.toFixed(1)}%, ${pin.yPercent.toFixed(1)}%`}
                    onClick={() => setActivePin(pin)}
                  >
                    {pin.number}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}
