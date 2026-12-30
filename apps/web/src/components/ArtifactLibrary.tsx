import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import {
  parseSheetRangeRef,
  type ArtifactComment,
  type ArtifactCommentAnchorKind,
  type Device,
  type RichArtifact,
  type RichArtifactKind,
  type RichArtifactSummary,
} from '@morehelm/shared'
import {
  addRichArtifactVersion,
  applyAiArtifactCommentPatch,
  artifactCollabSocketUrl,
  createArtifactComment,
  createRichArtifact,
  deleteArtifactComment,
  deleteRichArtifact,
  downloadRichArtifactExport,
  ensureCsrfToken,
  errorMessage,
  getRichArtifact,
  getRichArtifactVersion,
  getSharedRichArtifact,
  getSharedRichArtifactVersion,
  importModel3dArtifact,
  listArtifactComments,
  listRichArtifacts,
  publishRichArtifact,
  rebuildModel3dArtifact,
  renameRichArtifact,
  unpublishRichArtifact,
  updateArtifactComment,
  updateRichArtifact,
} from '../api.js'
import {
  askAiOnArtifactCommentWithMode,
  bannerFromAiEditFrame,
  exportArtifactWithOptions,
  parseExtendedCollabFrame,
  readCurrentPptxTheme,
  requestArtifactAiLiveEdit,
  type ExtendedExportFormat,
  type LiveAiActivityBanner,
  type LiveAiEditMode,
  type LiveArtifactCollabPeer,
  type LiveArtifactPresenceCursor,
  type PptxExportTheme,
} from '../artifact-collab-client.js'
import { applySheetCellUpdatePreservingStyles } from '../rich-sheet-model.js'
import '../styles/artifacts-studio.css'
import {
  ArtifactCollabBar,
  type ArtifactCollabConnectionState,
} from './ArtifactCollabBar.js'
import {
  ArtifactCommentsPanel,
  type CommentAnchorDraft,
} from './ArtifactCommentsPanel.js'
import {
  parseVisualPinAnchor,
  type VisualPinAnchor,
  type VisualPinMarker,
} from '../artifact-studio.js'
import { parseSlideAnchor, type SlideCommentAnchor } from '../chat-artifact-collab.js'
import {
  DocumentView,
  InteractiveAppView,
  Model3dView,
  SheetGrid,
  SlidesView,
  type DocumentSelectionAnchor,
  type Model3dExportFormat,
  type Model3dPointAnchor,
  type SheetRangeAnchor,
} from './RichArtifactViews.js'
import {
  Banner,
  Button,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuLabel,
  EmptyState,
  Icon,
  ResizeHandle,
  Tag,
  useResizablePane,
} from '../ui/index.js'

/**
 * Artifacts library (docs/artifacts.md, "Stored rich artifacts"): a
 * browsable view of every stored document / sheet / slides / app artifact in
 * the org — filterable by kind, searchable by title, each opening into
 * the same renderers the chat panel uses, with real-time multi-user
 * co-editing, anchored inline comments + `@ai` targeted patching,
 * version history, source editing (an edit is a new version) and exports.
 */

const KIND_FILTERS: { id: RichArtifactKind | 'all'; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'document', label: 'Documents' },
  { id: 'sheet', label: 'Sheets' },
  { id: 'slides', label: 'Slides' },
  { id: 'app', label: 'Interactive apps' },
  { id: 'model3d', label: '3D Models' },
]

interface ArtifactLibraryProps {
  onClose: () => void
  onOpenConversation: (conversationId: string) => void
  /** Start a new chat with the AI agent pre-seeded to create an artifact (auto-opens Artifacts pane). */
  onCreateWithAi?: (input: { kind: RichArtifactKind; title?: string; prompt: string }) => Promise<void>
  /** Open a chat seeded with an existing artifact so the AI agent can iterate on it. */
  onEditWithAi?: (artifact: RichArtifact) => Promise<unknown>
  onOpenModel?: (artifact: RichArtifact) => Promise<void>
  currentUserId?: string
  devices?: Device[]
  initialSharedToken?: string | null
  onSharedTokenConsumed?: () => void
  /** Optional stored artifact UUID to select immediately (e.g. `morehelm://artifact/<uuid>`). */
  initialArtifactId?: string | null
  onInitialArtifactIdConsumed?: () => void
}

export function ArtifactLibrary({
  onClose,
  onOpenConversation,
  onCreateWithAi,
  onEditWithAi,
  onOpenModel,
  currentUserId,
  devices = [],
  initialSharedToken,
  onSharedTokenConsumed,
  initialArtifactId,
  onInitialArtifactIdConsumed,
}: ArtifactLibraryProps) {
  const [items, setItems] = useState<RichArtifactSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [kind, setKind] = useState<RichArtifactKind | 'all'>('all')
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [sharedDetail, setSharedDetail] = useState<RichArtifact | null>(null)
  const [sharedToken, setSharedToken] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [importing3d, setImporting3d] = useState(false)
  const import3dInputRef = useRef<HTMLInputElement | null>(null)
  const listPane = useResizablePane({
    storageKey: 'morehelm-pane-library',
    defaultWidth: 352,
    minWidth: 220,
    maxWidth: 560,
    direction: 'left',
    maxViewportRatio: 0.5,
  })

  const onSharedTokenConsumedRef = useRef(onSharedTokenConsumed)
  onSharedTokenConsumedRef.current = onSharedTokenConsumed
  const onInitialArtifactIdConsumedRef = useRef(onInitialArtifactIdConsumed)
  onInitialArtifactIdConsumedRef.current = onInitialArtifactIdConsumed

  useEffect(() => {
    if (!initialArtifactId) return
    setCreating(false)
    setSharedDetail(null)
    setSharedToken(null)
    setSelectedId(initialArtifactId)
    setError('')
    onInitialArtifactIdConsumedRef.current?.()
  }, [initialArtifactId])

  useEffect(() => {
    if (!initialSharedToken) return
    let cancelled = false
    const token = initialSharedToken
    getSharedRichArtifact(token)
      .then((loaded) => {
        if (cancelled) return
        setCreating(false)
        setSharedDetail(loaded)
        setSharedToken(token)
        setSelectedId(loaded.id)
        setError('')
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })
      .finally(() => {
        if (!cancelled) onSharedTokenConsumedRef.current?.()
      })
    return () => {
      cancelled = true
    }
  }, [initialSharedToken])

  // Only the latest reload may render: without sequencing, a slow
  // earlier search resolving after a newer one overwrote the list
  // with stale results (and cleared `loading` mid-flight).
  const reloadSeq = useRef(0)
  const reload = useCallback(async () => {
    const seq = ++reloadSeq.current
    setLoading(true)
    try {
      const list = await listRichArtifacts({
        kind: kind === 'all' ? undefined : kind,
        q: query.trim() || undefined,
      })
      if (seq !== reloadSeq.current) return
      setItems(list)
      setError('')
    } catch (err) {
      if (seq !== reloadSeq.current) return
      setError(errorMessage(err))
    } finally {
      if (seq === reloadSeq.current) setLoading(false)
    }
  }, [kind, query])

  // Debounce the search box into the list request.
  useEffect(() => {
    const timer = setTimeout(() => void reload(), 200)
    return () => clearTimeout(timer)
  }, [reload])

  async function handleImport3dFile(file: File | undefined) {
    if (!file || importing3d) return
    setImporting3d(true)
    setError('')
    try {
      const created = await importModel3dArtifact(file)
      setCreating(false)
      setSharedDetail(null)
      setSharedToken(null)
      setSelectedId(created.id)
      await reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setImporting3d(false)
    }
  }

  return (
    <section className="drawer library-drawer" aria-label="Artifacts library">
      <div className="drawer-header view-header">
        <div className="library-header-title">
          <strong>Artifacts</strong>
          <span className="muted small">
            Documents, sheets, slides, interactive apps, and 3D models from every conversation
          </span>
        </div>
        <div className="library-header-actions">
          <input
            ref={import3dInputRef}
            type="file"
            className="attach-input"
            accept=".glb,.step,.stp,.stl,.3mf"
            aria-label="Import 3D model file"
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              void handleImport3dFile(file)
            }}
          />
          <Button
            variant="secondary"
            disabled={importing3d}
            onClick={() => import3dInputRef.current?.click()}
            title="Import a .glb, .step, .stp, .stl, or .3mf 3D CAD file"
          >
            {importing3d ? 'Importing 3D…' : 'Import 3D model'}
          </Button>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              setCreating(true)
              setSelectedId(null)
            }}
          >
            New artifact
          </button>
          <button type="button" className="ghost" onClick={onClose}>
            Close
          </button>
        </div>
      </div>

      <div className="library-toolbar">
        <input
          type="search"
          className="library-search"
          placeholder="Search by title…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          aria-label="Search artifacts by title"
        />
        <div className="library-chips" role="group" aria-label="Filter by kind">
          {KIND_FILTERS.map((filter) => (
            <button
              key={filter.id}
              type="button"
              className={`ghost small library-chip${kind === filter.id ? ' active' : ''}`}
              aria-pressed={kind === filter.id}
              onClick={() => setKind(filter.id)}
            >
              {filter.label}
            </button>
          ))}
        </div>
      </div>

      {error ? (
        <Banner tone="danger" className="pane-banner">
          {error}
        </Banner>
      ) : null}

      <div
        className="library-body"
        style={{ '--library-list-width': `${listPane.width}px` } as CSSProperties}
      >
        <div className="library-list" role="listbox" aria-label="Stored artifacts">
          {loading ? (
            <p className="empty-hint">Loading artifacts…</p>
          ) : items.length === 0 ? (
            <div className="library-empty-wrap">
              <EmptyState
                title="No stored artifacts yet"
                description="When a reply contains a document, sheet or slides block it is stored here — or create one with “New artifact”."
                className="compact-empty"
              />
            </div>
          ) : (
            items.map((item) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={selectedId === item.id}
                className={`tree-row${selectedId === item.id ? ' selected' : ''}`}
                onClick={() => {
                  setCreating(false)
                  setSharedDetail(null)
                  setSharedToken(null)
                  setSelectedId(item.id)
                }}
              >
                <Tag tone="neutral">{item.kind}</Tag>
                <span className="file-name">{item.title}</span>
                {item.orgEditable ? <Tag tone="ok">Co-edit</Tag> : null}
                <span className="muted small">
                  {item.conversationTitle ?? item.projectName ?? (item.origin === 'run' ? 'From a run' : 'Manual')}
                </span>
              </button>
            ))
          )}
        </div>
        <ResizeHandle
          label="Resize artifact list"
          handleProps={listPane.handleProps}
          className="library-resize-handle"
        />

        <div className="library-detail">
          {creating ? (
            <CreateArtifactForm
              onCancel={() => setCreating(false)}
              onCreateWithAi={onCreateWithAi}
              onCreated={(artifact) => {
                setCreating(false)
                setSelectedId(artifact.id)
                void reload()
              }}
            />
          ) : selectedId ? (
            <ArtifactDetail
              key={selectedId}
              artifactId={selectedId}
              initialDetail={sharedDetail?.id === selectedId ? sharedDetail : undefined}
              shareToken={sharedDetail?.id === selectedId ? (sharedToken ?? undefined) : undefined}
              currentUserId={currentUserId}
              devices={devices}
              onOpenConversation={onOpenConversation}
              onEditWithAi={onEditWithAi}
              onOpenModel={onOpenModel}
              onChanged={() => void reload()}
              onDeleted={() => {
                setSelectedId(null)
                setSharedDetail(null)
                setSharedToken(null)
                void reload()
              }}
            />
          ) : (
            <EmptyState
              title="Select an artifact"
              description="Select an artifact to read it, collaborate live, comment with @ai, see versions, or export it."
              className="library-detail-hint"
            />
          )}
        </div>
      </div>
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* Create form                                                         */
/* ------------------------------------------------------------------ */

const AI_CREATE_EXAMPLES: Record<RichArtifactKind, string[]> = {
  document: [
    'Draft a one-page technical RFC with goals, architecture, risks, and rollout plan',
    'Write a clear onboarding checklist for new team members',
  ],
  sheet: [
    'Build a Q4 budget tracker with columns for Category, Planned, Actual, Variance (=C2-B2), and a Total row using =SUM()',
    'Create a project milestone & effort estimator with =SUM() and =AVERAGE() formulas',
  ],
  slides: [
    'Create an 8-slide executive product update with problem, metrics, roadmap, and asks',
    'Draft a 6-slide security review deck summarizing controls and next milestones',
  ],
  app: [
    'Build an interactive mortgage & payoff calculator with sliders and a summary table',
    'Create a clean interactive Kanban board with add/move/delete cards',
  ],
  model3d: [
    'Design a parametric electronics enclosure with mounting standoffs and ventilation slots',
    'Create a parametric L-bracket with adjustable width, thickness, and bolt hole spacing',
  ],
}

function CreateArtifactForm({
  onCancel,
  onCreateWithAi,
  onCreated,
}: {
  onCancel: () => void
  onCreateWithAi?: (input: { kind: RichArtifactKind; title?: string; prompt: string }) => Promise<void>
  onCreated: (artifact: RichArtifact) => void
}) {
  const [mode, setMode] = useState<'ai' | 'manual'>(onCreateWithAi ? 'ai' : 'manual')
  const [kind, setKind] = useState<RichArtifactKind>('document')
  const [title, setTitle] = useState('')
  const [prompt, setPrompt] = useState('')
  const [content, setContent] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const manual3dInputRef = useRef<HTMLInputElement | null>(null)

  async function handleImport3dManual(file: File | undefined) {
    if (!file || busy) return
    setBusy(true)
    setError('')
    try {
      const artifact = await importModel3dArtifact(file, {
        title: title.trim() || undefined,
      })
      onCreated(artifact)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleCreateManual() {
    setBusy(true)
    setError('')
    try {
      const artifact = await createRichArtifact({
        kind,
        title: title.trim() || undefined,
        content,
      })
      onCreated(artifact)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleCreateAi() {
    if (!onCreateWithAi || !prompt.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      await onCreateWithAi({
        kind,
        title: title.trim() || undefined,
        prompt: prompt.trim(),
      })
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  return (
    <div className="artifact-create">
      <div className="artifact-create-head">
        <h2>New artifact</h2>
        {onCreateWithAi ? (
          <div className="artifact-create-modes" role="group" aria-label="Creation mode">
            <button
              type="button"
              className={`ghost small library-chip${mode === 'ai' ? ' active' : ''}`}
              aria-pressed={mode === 'ai'}
              onClick={() => setMode('ai')}
            >
              Create with AI
            </button>
            <button
              type="button"
              className={`ghost small library-chip${mode === 'manual' ? ' active' : ''}`}
              aria-pressed={mode === 'manual'}
              onClick={() => setMode('manual')}
            >
              Create manually
            </button>
          </div>
        ) : null}
      </div>
      {error ? <Banner tone="danger">{error}</Banner> : null}
      <label className="field">
        <span>Kind</span>
        <select value={kind} onChange={(event) => setKind(event.target.value as RichArtifactKind)}>
          <option value="document">Document (formatted Markdown / Charts / Mermaid / PDF / DOCX)</option>
          <option value="sheet">Sheet (interactive formula spreadsheet)</option>
          <option value="slides">Slides (presentation deck / PDF)</option>
          <option value="app">Interactive app (sandboxed HTML/CSS/JS)</option>
          <option value="model3d">3D Model (parametric build123d / CAD viewer)</option>
        </select>
      </label>
      <label className="field">
        <span>Title (optional — derived automatically when blank)</span>
        <input
          type="text"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="Artifact title"
        />
      </label>
      {mode === 'ai' && onCreateWithAi ? (
        <>
          <label className="field">
            <span>What should the AI build?</span>
            <textarea
              className="artifact-editor"
              rows={6}
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder="Describe the document, spreadsheet (including formulas), slide deck, or interactive app you want. Clicking Create in chat opens a chat with the Artifacts panel ready so you can iterate live."
            />
          </label>
          <div className="artifact-prompt-chips">
            {AI_CREATE_EXAMPLES[kind].map((example) => (
              <button
                key={example}
                type="button"
                className="ghost small"
                onClick={() => setPrompt(example)}
              >
                {example}
              </button>
            ))}
          </div>
          <div className="artifact-actions-row">
            <button
              type="button"
              className="primary"
              onClick={() => void handleCreateAi()}
              disabled={busy || !prompt.trim()}
            >
              {busy ? 'Opening chat…' : 'Create in chat'}
            </button>
            <button type="button" className="ghost" onClick={onCancel} disabled={busy}>
              Cancel
            </button>
          </div>
        </>
      ) : kind === 'model3d' ? (
        <div className="library-import-3d-box">
          <input
            ref={manual3dInputRef}
            type="file"
            className="attach-input"
            accept=".glb,.step,.stp,.stl,.3mf"
            aria-label="Choose a 3D CAD file to import"
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              void handleImport3dManual(file)
            }}
          />
          <p className="muted small">
            Upload a <code>.glb</code>, <code>.step</code>, <code>.stp</code>, <code>.stl</code>,
            or <code>.3mf</code> model directly (e.g. exported from SolidWorks, Autodesk Fusion,
            Inventor, or Blender), or switch to <strong>Create with AI</strong> to generate a
            parametric <code>build123d</code> part.
          </p>
          <div className="artifact-actions-row">
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => manual3dInputRef.current?.click()}
            >
              {busy ? 'Importing 3D model…' : 'Choose 3D file (.glb / .step / .stl / .3mf)'}
            </Button>
            <Button variant="ghost" onClick={onCancel} disabled={busy}>
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <>
          <label className="field">
            <span>
              {kind === 'sheet'
                ? 'Spreadsheet data (CSV, supports =SUM(), =AVERAGE(), =IF(), cell refs)'
                : kind === 'app'
                  ? 'HTML content'
                  : 'Markdown content'}
            </span>
            <textarea
              className="artifact-editor"
              rows={14}
              value={content}
              onChange={(event) => setContent(event.target.value)}
              placeholder={
                kind === 'sheet'
                  ? 'Item,Budget,Actual,Variance\nHosting,1200,980,=B2-C2\nTools,450,510,=B3-C3\nTotal,=SUM(B2:B3),=SUM(C2:C3),=SUM(D2:D3)'
                  : kind === 'slides'
                    ? '# Slide one\n---\n# Slide two'
                    : kind === 'app'
                      ? '<!doctype html>\n<html><head><title>My App</title></head><body><h1>Hello</h1></body></html>'
                      : '# Title\n\nWrite the document…'
              }
            />
          </label>
          <div className="artifact-actions-row">
            <button
              type="button"
              className="primary"
              onClick={() => void handleCreateManual()}
              disabled={busy || !content.trim()}
            >
              {busy ? 'Creating…' : 'Create artifact'}
            </button>
            <button type="button" className="ghost" onClick={onCancel} disabled={busy}>
              Cancel
            </button>
          </div>
        </>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Detail: live collab, comments + @ai, view, versions, edit, export   */
/* ------------------------------------------------------------------ */

type EditMode = 'source' | 'preview' | 'split'

function applyCellUpdateToCsv(csv: string, row: number, col: number, value: string): string {
  try {
    return applySheetCellUpdatePreservingStyles(csv, row, col, value)
  } catch {
    return csv
  }
}

function ArtifactDetail({
  artifactId,
  initialDetail,
  shareToken,
  currentUserId,
  devices = [],
  onOpenConversation,
  onEditWithAi,
  onOpenModel,
  onChanged,
  onDeleted,
}: {
  artifactId: string
  initialDetail?: RichArtifact
  shareToken?: string
  currentUserId?: string
  devices?: Device[]
  onOpenConversation: (conversationId: string) => void
  onEditWithAi?: (artifact: RichArtifact) => Promise<unknown>
  onOpenModel?: (artifact: RichArtifact) => Promise<void>
  onChanged: () => void
  onDeleted: () => void
}) {
  const [detail, setDetail] = useState<RichArtifact | null>(initialDetail ?? null)
  const [error, setError] = useState('')
  const [viewVersion, setViewVersion] = useState<number | null>(null)
  const [viewContent, setViewContent] = useState(initialDetail?.content ?? '')
  const [editing, setEditing] = useState(false)
  const [editText, setEditText] = useState('')
  const [editBaseVersion, setEditBaseVersion] = useState<number | null>(null)
  const [editMode, setEditMode] = useState<EditMode>('split')
  const [busy, setBusy] = useState(false)
  const [rebuilding3d, setRebuilding3d] = useState(false)
  const [deleteArmed, setDeleteArmed] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [renameText, setRenameText] = useState('')
  const [copiedLink, setCopiedLink] = useState(false)

  // Live collaboration & inline comments state
  const [connectionState, setConnectionState] =
    useState<ArtifactCollabConnectionState>('disconnected')
  const [peers, setPeers] = useState<LiveArtifactCollabPeer[]>([])
  const [comments, setComments] = useState<ArtifactComment[]>([])
  const [commentsOpen, setCommentsOpen] = useState(false)
  const [pendingAnchor, setPendingAnchor] = useState<CommentAnchorDraft | null>(null)
  const [aiBanner, setAiBanner] = useState<LiveAiActivityBanner | null>(null)
  const [aiRunning, setAiRunning] = useState(false)
  const [undoingAi, setUndoingAi] = useState(false)
  const [highlightSheetRange, setHighlightSheetRange] = useState<{
    startRow: number
    startCol: number
    endRow: number
    endCol: number
  } | null>(null)
  const [highlightModel3dAnchor, setHighlightModel3dAnchor] = useState<string | null>(null)
  const [highlightModel3dNonce, setHighlightModel3dNonce] = useState(0)
  const [highlightAppPinRef, setHighlightAppPinRef] = useState<string | null>(null)
  const [jumpToSlide, setJumpToSlide] = useState<{ index: number; nonce: number } | null>(null)

  const wsRef = useRef<WebSocket | null>(null)
  const collabRevisionRef = useRef<number>(initialDetail?.currentVersion ?? 1)
  const collabClientIdRef = useRef<string>('')
  const viewVersionRef = useRef<number | null>(null)
  const editingRef = useRef<boolean>(false)
  const docPatchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  viewVersionRef.current = viewVersion
  editingRef.current = editing

  const sendCollabFrame = useCallback((frame: Record<string, unknown>) => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(JSON.stringify(frame))
    } catch {
      // ignore send failure on closing socket
    }
  }, [])

  const handleCursorChange = useCallback(
    (cursor: LiveArtifactPresenceCursor | null) => {
      sendCollabFrame({ type: 'presence', cursor })
    },
    [sendCollabFrame],
  )

  // Load artifact detail
  useEffect(() => {
    if (initialDetail && initialDetail.id === artifactId) {
      setDetail(initialDetail)
      setViewContent(initialDetail.content)
      collabRevisionRef.current = initialDetail.currentVersion
      setError('')
      return
    }
    let cancelled = false
    getRichArtifact(artifactId)
      .then((loaded) => {
        if (cancelled) return
        setDetail(loaded)
        setViewContent(loaded.content)
        collabRevisionRef.current = loaded.currentVersion
        setError('')
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [artifactId, initialDetail])

  // Load inline comments (skip for read-only share-link viewers without direct visibility)
  useEffect(() => {
    if (!detail) return
    const directReadOnlyShare = Boolean(
      shareToken &&
        currentUserId &&
        detail.createdBy &&
        detail.createdBy !== currentUserId &&
        !detail.orgEditable,
    )
    if (directReadOnlyShare) {
      setComments([])
      setCommentsOpen(false)
      return
    }
    let cancelled = false
    listArtifactComments(artifactId)
      .then((list) => {
        if (!cancelled) setComments(list)
      })
      .catch(() => {
        // Read-only link viewers without direct visibility stay quiet.
      })
    return () => {
      cancelled = true
    }
  }, [artifactId, detail?.id, shareToken, currentUserId, detail?.createdBy, detail?.orgEditable])

  // Live WebSocket room connection with clean backoff & teardown
  useEffect(() => {
    if (!detail || typeof WebSocket === 'undefined') return
    // When opened strictly via an org share link and not editable/owned, skip noisy WS attempts.
    const directReadOnlyShare =
      Boolean(shareToken) &&
      Boolean(currentUserId && detail.createdBy && detail.createdBy !== currentUserId) &&
      !detail.orgEditable
    if (directReadOnlyShare) {
      setConnectionState('disconnected')
      setPeers([])
      return
    }

    let disposed = false
    let openedOnce = false
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let attempt = 0

    const connect = () => {
      if (disposed) return
      setConnectionState(attempt === 0 ? 'connecting' : 'reconnecting')
      void (async () => {
        try {
          await ensureCsrfToken()
        } catch {
          // Handshake fails closed on missing CSRF token; onclose handles it cleanly.
        }
        if (disposed) return
        let socket: WebSocket
        try {
          socket = new WebSocket(artifactCollabSocketUrl(artifactId))
        } catch {
          setConnectionState('disconnected')
          return
        }
        wsRef.current = socket

        socket.onopen = () => {
          if (disposed) {
            socket.close()
            return
          }
          openedOnce = true
          attempt = 0
          setConnectionState('connected')
        }

        socket.onmessage = (event) => {
          if (disposed || typeof event.data !== 'string') return
          const frame = parseExtendedCollabFrame(event.data)
          if (!frame) return
          if (frame.type === 'init') {
            collabRevisionRef.current = frame.revision
            collabClientIdRef.current = frame.clientId
            setPeers(frame.peers)
            setDetail((prev) =>
              prev
                ? {
                    ...prev,
                    orgEditable: frame.orgEditable,
                    content: frame.content,
                    currentVersion: Math.max(prev.currentVersion, frame.persistedVersion),
                  }
                : prev,
            )
            if (viewVersionRef.current === null) {
              setViewContent(frame.content)
            }
            return
          }
          if (frame.type === 'presence') {
            setPeers(frame.peers)
            return
          }
          if (frame.type === 'ai.edit') {
            if (frame.revision !== undefined) {
              collabRevisionRef.current = Math.max(collabRevisionRef.current, frame.revision)
            }
            setAiRunning(frame.status === 'started')
            setAiBanner(bannerFromAiEditFrame(frame))
            return
          }
          if (frame.type === 'permissions') {
            setDetail((prev) => (prev ? { ...prev, orgEditable: frame.orgEditable } : prev))
            if (!frame.canEdit && editingRef.current) {
              setEditing(false)
            }
            return
          }
          if (frame.type === 'cell.updated') {
            collabRevisionRef.current = frame.revision
            const fromSelf = frame.clientId === collabClientIdRef.current && !frame.isAi
            setDetail((prev) => {
              if (!prev || prev.kind !== 'sheet') return prev
              const nextCsv = applyCellUpdateToCsv(prev.content, frame.row, frame.col, frame.value)
              if (!fromSelf && viewVersionRef.current === null) {
                setViewContent(nextCsv)
              }
              return { ...prev, content: nextCsv }
            })
            if (frame.isAi) {
              setAiBanner({
                id: `cell-${frame.revision}-${frame.ts}`,
                status: 'applied',
                label: frame.userName || 'AI',
                summary: frame.summary || 'AI updated sheet cells',
                checkpointVersion: frame.checkpointVersion ?? null,
              })
            }
            return
          }
          if (frame.type === 'doc.synced' || frame.type === 'doc.resync') {
            collabRevisionRef.current = frame.revision
            setDetail((prev) =>
              prev
                ? {
                    ...prev,
                    content: frame.content,
                    currentVersion: Math.max(prev.currentVersion, frame.persistedVersion),
                  }
                : prev,
            )
            if (viewVersionRef.current === null) {
              setViewContent(frame.content)
            }
            const fromSelf =
              frame.type === 'doc.synced' &&
              frame.clientId === collabClientIdRef.current &&
              !frame.rebased
            if (editingRef.current && !fromSelf) {
              setEditText(frame.content)
            }
            if (frame.type === 'doc.synced' && frame.isAi) {
              setAiRunning(false)
              setAiBanner({
                id: `doc-${frame.revision}`,
                status: 'applied',
                label: frame.userName || 'AI',
                summary: frame.summary || 'AI applied live edits',
                checkpointVersion: frame.checkpointVersion ?? null,
                appliedVersion: frame.persistedVersion,
              })
            }
            return
          }
          if (frame.type === 'version.persisted') {
            collabRevisionRef.current = Math.max(collabRevisionRef.current, frame.revision)
            setDetail((prev) => {
              if (!prev) return prev
              const hasVersion = prev.versions.some((v) => v.version === frame.version)
              const nextVersions = hasVersion
                ? prev.versions
                : [
                    ...prev.versions,
                    {
                      version: frame.version,
                      ...(frame.updatedBy ? { createdBy: frame.updatedBy } : {}),
                      createdAt: frame.updatedAt,
                    },
                  ]
              return {
                ...prev,
                currentVersion: Math.max(prev.currentVersion, frame.version),
                updatedAt: frame.updatedAt,
                versions: nextVersions,
              }
            })
            return
          }
          if (frame.type === 'comment.event') {
            if (frame.action === 'deleted' && frame.commentId) {
              setComments((prev) =>
                prev.filter((c) => c.id !== frame.commentId && c.parentId !== frame.commentId),
              )
            } else if (frame.comment) {
              const incoming = frame.comment
              setComments((prev) => {
                const idx = prev.findIndex((c) => c.id === incoming.id)
                if (idx === -1) return [...prev, incoming]
                const copy = [...prev]
                copy[idx] = incoming
                return copy
              })
            }
          }
        }

        socket.onclose = (ev) => {
          if (wsRef.current === socket) wsRef.current = null
          if (disposed) return
          // Policy violation (1008) or rejected before opening: do not retry in a loop.
          if (ev.code === 1008 || !openedOnce) {
            setConnectionState('disconnected')
            setPeers([])
            return
          }
          attempt += 1
          setConnectionState('reconnecting')
          const delay = Math.min(8_000, 750 * attempt)
          reconnectTimer = setTimeout(connect, delay)
        }

        socket.onerror = () => {
          // Handled cleanly in onclose.
        }
      })()
    }

    connect()
    return () => {
      disposed = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      if (docPatchTimerRef.current) {
        clearTimeout(docPatchTimerRef.current)
        docPatchTimerRef.current = null
      }
      const ws = wsRef.current
      wsRef.current = null
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        try {
          ws.close()
        } catch {
          // ignore
        }
      }
    }
  }, [artifactId, detail?.id, shareToken, currentUserId, detail?.orgEditable])

  // Broadcast viewing vs editing presence whenever edit mode changes
  useEffect(() => {
    if (connectionState !== 'connected') return
    sendCollabFrame({ type: 'presence', status: editing ? 'editing' : 'viewing' })
  }, [editing, connectionState, sendCollabFrame])

  const openCommentsCount = useMemo(
    () => comments.filter((c) => !c.parentId && c.status === 'open').length,
    [comments],
  )
  const rootCommentsCount = useMemo(
    () => comments.filter((c) => !c.parentId).length,
    [comments],
  )
  const externalAppPins = useMemo<VisualPinMarker[]>(() => {
    const out: VisualPinMarker[] = []
    for (const c of comments) {
      if (c.parentId || c.status !== 'open' || !c.anchorRef) continue
      const parsed = parseVisualPinAnchor(c.anchorRef)
      if (!parsed) continue
      out.push({
        id: c.id,
        number: out.length + 1,
        xPercent: parsed.xPercent,
        yPercent: parsed.yPercent,
        anchorRef: c.anchorRef,
        note: c.body,
      })
    }
    return out
  }, [comments])

  if (!detail) {
    return error ? <div className="error">{error}</div> : <p className="empty-hint">Loading…</p>
  }

  const isCreator = !currentUserId || !detail.createdBy || detail.createdBy === currentUserId
  const canEdit = isCreator || Boolean(detail.orgEditable)
  const directReadOnlyShare = Boolean(shareToken && !isCreator && !detail.orgEditable)
  const viewerShareToken = shareToken && !isCreator ? shareToken : undefined
  const remotePeers = peers.filter((p) => p.clientId !== collabClientIdRef.current)

  async function handleEditWithAiClick() {
    if (!onEditWithAi || !detail || busy) return
    setBusy(true)
    setError('')
    try {
      await onEditWithAi(detail)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleToggleOrgEditable(next: boolean) {
    if (!detail || !isCreator || busy) return
    setBusy(true)
    setError('')
    try {
      const updated = await updateRichArtifact(detail.id, { orgEditable: next })
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              orgEditable: Boolean(updated.orgEditable),
              updatedAt: updated.updatedAt,
            }
          : prev,
      )
      onChanged()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handlePublishOrgLink(rotate = false) {
    if (!detail || busy) return
    setBusy(true)
    setError('')
    try {
      const link = await publishRichArtifact(detail.id, rotate ? { rotate: true } : undefined)
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              orgShareToken: link.orgShareToken,
              orgSharedAt: link.orgSharedAt,
              orgShareExpiresAt: link.orgShareExpiresAt,
            }
          : prev,
      )
      const fullUrl = `${window.location.origin}${link.url}`
      try {
        await navigator.clipboard.writeText(fullUrl)
        setCopiedLink(true)
        setTimeout(() => setCopiedLink(false), 2500)
      } catch {
        /* clipboard unavailable */
      }
      onChanged()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleCopyOrgLink() {
    if (!detail?.orgShareToken) return
    const fullUrl = `${window.location.origin}/#artifact=${encodeURIComponent(detail.orgShareToken)}`
    try {
      await navigator.clipboard.writeText(fullUrl)
      setCopiedLink(true)
      setTimeout(() => setCopiedLink(false), 2500)
    } catch {
      setError(`Share link: ${fullUrl}`)
    }
  }

  async function handleUnpublishOrgLink() {
    if (!detail || busy) return
    setBusy(true)
    setError('')
    try {
      await unpublishRichArtifact(detail.id)
      setDetail((prev) => {
        if (!prev) return prev
        const next = { ...prev }
        delete next.orgShareToken
        delete next.orgSharedAt
        delete next.orgShareExpiresAt
        return next
      })
      onChanged()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const viewingOld = viewVersion !== null && viewVersion !== detail.currentVersion
  const shownVersion = viewingOld ? viewVersion : detail.currentVersion

  async function handleSelectVersion(version: number) {
    setEditing(false)
    if (version === detail!.currentVersion) {
      setViewVersion(null)
      setViewContent(detail!.content)
      return
    }
    setBusy(true)
    try {
      const found =
        shareToken && !isCreator
          ? await getSharedRichArtifactVersion(shareToken, version)
          : await getRichArtifactVersion(artifactId, version)
      setViewVersion(version)
      setViewContent(found.content)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  function handleEditTextChange(nextText: string) {
    setEditText(nextText)
    if (connectionState === 'connected' && canEdit) {
      if (docPatchTimerRef.current) clearTimeout(docPatchTimerRef.current)
      docPatchTimerRef.current = setTimeout(() => {
        docPatchTimerRef.current = null
        if (!nextText.trim()) return
        sendCollabFrame({
          type: 'doc.patch',
          baseRevision: collabRevisionRef.current,
          content: nextText,
          clientId: collabClientIdRef.current || undefined,
        })
      }, 450)
    }
  }

  function handleLiveDocumentPatch(nextMarkdown: string) {
    if (connectionState !== 'connected' || !canEdit) return
    sendCollabFrame({ type: 'presence', status: 'editing' })
    if (docPatchTimerRef.current) clearTimeout(docPatchTimerRef.current)
    docPatchTimerRef.current = setTimeout(() => {
      docPatchTimerRef.current = null
      if (!nextMarkdown.trim()) return
      sendCollabFrame({
        type: 'doc.patch',
        baseRevision: collabRevisionRef.current,
        content: nextMarkdown,
        clientId: collabClientIdRef.current || undefined,
      })
    }, 450)
  }

  async function handleSaveDocument(nextMarkdown: string) {
    if (!detail) return
    if (docPatchTimerRef.current) {
      clearTimeout(docPatchTimerRef.current)
      docPatchTimerRef.current = null
    }
    const updated = await addRichArtifactVersion(artifactId, nextMarkdown, detail.currentVersion)
    setDetail(updated)
    setViewVersion(null)
    setViewContent(updated.content)
    collabRevisionRef.current = Math.max(collabRevisionRef.current, updated.currentVersion)
    onChanged()
  }

  async function handleSaveEdit() {
    setBusy(true)
    setError('')
    try {
      if (docPatchTimerRef.current) {
        clearTimeout(docPatchTimerRef.current)
        docPatchTimerRef.current = null
      }
      const updated = await addRichArtifactVersion(artifactId, editText, editBaseVersion ?? undefined)
      setDetail(updated)
      setViewVersion(null)
      setViewContent(updated.content)
      collabRevisionRef.current = Math.max(collabRevisionRef.current, updated.currentVersion)
      setEditing(false)
      onChanged()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleRestore() {
    setBusy(true)
    setError('')
    try {
      const updated = await addRichArtifactVersion(artifactId, viewContent, detail!.currentVersion)
      setDetail(updated)
      setViewVersion(null)
      setViewContent(updated.content)
      onChanged()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleExport(format: ExtendedExportFormat, theme?: PptxExportTheme) {
    setError('')
    try {
      const targetVersion = viewingOld ? viewVersion : undefined
      const file = await exportArtifactWithOptions(artifactId, format, {
        version: targetVersion,
        theme,
        shareToken: shareToken && !isCreator ? shareToken : undefined,
      })
      downloadRichArtifactExport(file)
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  async function handleRunLiveAiEdit(instruction: string, mode: LiveAiEditMode) {
    if (!detail || !canEdit || aiRunning) return
    setError('')
    if (mode === 'suggest' && detail.kind !== 'model3d') {
      setAiRunning(true)
      try {
        const created = await createArtifactComment(artifactId, {
          anchorKind: pendingAnchor?.anchorKind ?? 'general',
          anchorRef: pendingAnchor?.anchorRef,
          anchorQuote: pendingAnchor?.anchorQuote,
          body: `@ai ${instruction}`,
        })
        setComments((prev) => (prev.some((c) => c.id === created.id) ? prev : [...prev, created]))
        setPendingAnchor(null)
        setCommentsOpen(true)
        const result = await askAiOnArtifactCommentWithMode(artifactId, created.id, {
          ...(devices[0]?.id ? { deviceId: devices[0].id } : {}),
          mode: 'suggest',
        })
        setComments((prev) =>
          prev.map((c) => (c.id === result.comment.id ? result.comment : c)),
        )
      } catch (err) {
        setAiBanner({
          id: `ai-err-${Date.now()}`,
          status: 'failed',
          label: 'AI',
          error: errorMessage(err),
        })
      } finally {
        setAiRunning(false)
      }
      return
    }

    setAiRunning(true)
    setAiBanner({
      id: `ai-start-${Date.now()}`,
      status: 'started',
      label: 'AI',
      activity: 'Co-editing live…',
    })
    try {
      const res = await requestArtifactAiLiveEdit(artifactId, {
        instruction,
        baseRevision: collabRevisionRef.current,
        anchorKind: pendingAnchor?.anchorKind,
        anchorRef: pendingAnchor?.anchorRef,
        anchorQuote: pendingAnchor?.anchorQuote,
        ...(devices[0]?.id ? { deviceId: devices[0].id } : {}),
      })
      collabRevisionRef.current = Math.max(collabRevisionRef.current, res.revision)
      if (res.artifact) {
        setDetail(res.artifact)
        setViewVersion(null)
        setViewContent(res.artifact.content)
        onChanged()
      } else if (res.applied && res.content) {
        setDetail((prev) =>
          prev
            ? {
                ...prev,
                content: res.content,
                currentVersion: Math.max(prev.currentVersion, res.appliedVersion ?? prev.currentVersion),
              }
            : prev,
        )
        setViewVersion(null)
        setViewContent(res.content)
        onChanged()
      }
      setAiBanner({
        id: `ai-done-${res.revision}-${Date.now()}`,
        status: res.conflict ? 'conflict' : 'applied',
        label: 'AI',
        summary: res.summary || (res.conflict ? 'Concurrent conflict — review edits' : 'AI applied live changes'),
        checkpointVersion: res.checkpointVersion,
        appliedVersion: res.appliedVersion,
      })
    } catch (err) {
      setAiBanner({
        id: `ai-fail-${Date.now()}`,
        status: 'failed',
        label: 'AI',
        error: errorMessage(err),
      })
    } finally {
      setAiRunning(false)
    }
  }

  async function handleUndoAiCheckpoint(checkpointVersion: number) {
    if (!detail || !canEdit || undoingAi) return
    const safeVersion = Number.parseInt(String(checkpointVersion), 10)
    if (!Number.isSafeInteger(safeVersion) || safeVersion < 1 || safeVersion > 1_000_000) return
    setUndoingAi(true)
    setError('')
    try {
      const checkpoint = await getRichArtifactVersion(artifactId, safeVersion)
      const restored = await addRichArtifactVersion(
        artifactId,
        checkpoint.content,
        detail.currentVersion,
      )
      setDetail(restored)
      setViewVersion(null)
      setViewContent(restored.content)
      collabRevisionRef.current = Math.max(collabRevisionRef.current, restored.currentVersion)
      setAiBanner({
        id: `ai-undo-${restored.currentVersion}`,
        status: 'applied',
        label: 'Undo complete',
        summary: `Restored checkpoint v${safeVersion} as v${restored.currentVersion}`,
        checkpointVersion: null,
        appliedVersion: restored.currentVersion,
      })
      onChanged()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setUndoingAi(false)
    }
  }

  async function handleRename() {
    setBusy(true)
    setError('')
    try {
      const summary = await renameRichArtifact(artifactId, renameText)
      setDetail({ ...detail!, title: summary.title, updatedAt: summary.updatedAt })
      setRenaming(false)
      onChanged()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleDelete() {
    if (!deleteArmed) {
      setDeleteArmed(true)
      return
    }
    setBusy(true)
    try {
      await deleteRichArtifact(artifactId)
      onDeleted()
    } catch (err) {
      setError(errorMessage(err))
      setBusy(false)
    }
  }

  function handleRequestDocumentComment(anchor: DocumentSelectionAnchor) {
    setPendingAnchor({
      anchorKind: anchor.anchorKind,
      anchorRef: anchor.anchorRef,
      anchorQuote: anchor.anchorQuote,
    })
    setCommentsOpen(true)
  }

  function handleRequestSheetComment(anchor: SheetRangeAnchor) {
    setPendingAnchor({
      anchorKind: anchor.anchorKind,
      anchorRef: anchor.anchorRef,
      anchorQuote: anchor.anchorQuote,
    })
    setCommentsOpen(true)
  }

  function handleRequestModel3dComment(anchor: Model3dPointAnchor) {
    setPendingAnchor({
      anchorKind: anchor.anchorKind,
      anchorRef: anchor.anchorRef,
      anchorQuote: anchor.anchorQuote,
    })
    setCommentsOpen(true)
  }

  function handleRequestAppPinComment(anchor: VisualPinAnchor) {
    setPendingAnchor({
      anchorKind: anchor.anchorKind,
      anchorRef: anchor.anchorRef,
      anchorQuote: anchor.anchorQuote,
    })
    setCommentsOpen(true)
  }

  async function handleRebuildModel3d(params: Record<string, number>) {
    if (!detail || rebuilding3d) return
    setRebuilding3d(true)
    setError('')
    try {
      const updated = await rebuildModel3dArtifact(artifactId, params, detail.currentVersion)
      setDetail(updated)
      setViewVersion(null)
      setViewContent(updated.content)
      collabRevisionRef.current = Math.max(collabRevisionRef.current, updated.currentVersion)
      onChanged()
    } finally {
      setRebuilding3d(false)
    }
  }

  function handleLiveSheetCellEdit(row: number, col: number, value: string) {
    if (connectionState !== 'connected' || !canEdit) return
    sendCollabFrame({ type: 'presence', status: 'editing' })
    sendCollabFrame({
      type: 'cell.set',
      row,
      col,
      value,
      ts: Date.now(),
      clientId: collabClientIdRef.current || 'web',
    })
  }

  function handleJumpToAnchor(anchorKind: ArtifactCommentAnchorKind, anchorRef?: string) {
    if (anchorKind === 'sheet_range' && anchorRef) {
      const parsed = parseSheetRangeRef(anchorRef)
      if (parsed) setHighlightSheetRange(parsed)
    } else if (anchorKind === 'model3d_point' && anchorRef) {
      setHighlightModel3dAnchor(anchorRef)
      setHighlightModel3dNonce((n) => n + 1)
    } else if (anchorRef) {
      const slideIdx = parseSlideAnchor(anchorRef)
      if (slideIdx !== null) {
        setJumpToSlide((prev) => ({ index: slideIdx, nonce: (prev?.nonce ?? 0) + 1 }))
      } else if (parseVisualPinAnchor(anchorRef)) {
        setHighlightAppPinRef(anchorRef)
      }
    }
  }

  return (
    <div className="artifact-detail">
      <div className="artifact-detail-head">
        {renaming ? (
          <>
            <input
              type="text"
              className="artifact-rename-input"
              value={renameText}
              onChange={(event) => setRenameText(event.target.value)}
              aria-label="Artifact title"
            />
            <button type="button" className="ghost small" onClick={() => void handleRename()} disabled={busy}>
              Save title
            </button>
            <button type="button" className="ghost small" onClick={() => setRenaming(false)} disabled={busy}>
              Cancel
            </button>
          </>
        ) : (
          <>
            <h2>{detail.title}</h2>
            {canEdit ? (
              <button
                type="button"
                className="ghost small"
                onClick={() => {
                  setRenameText(detail.title)
                  setRenaming(true)
                }}
              >
                Rename
              </button>
            ) : null}
          </>
        )}
        <span className="spacer" />
        {isCreator ? (
          detail.orgShareToken ? (
            <>
              <span
                className="badge"
                title={
                  detail.orgShareExpiresAt
                    ? `Any signed-in org member with this link can open it read-only until ${new Date(detail.orgShareExpiresAt).toLocaleDateString()}`
                    : 'Any signed-in member of your workspace with this link can open it read-only (never public)'
                }
              >
                Shared inside org
                {detail.orgShareExpiresAt
                  ? ` (expires ${new Date(detail.orgShareExpiresAt).toLocaleDateString()})`
                  : ''}
              </span>
              <button
                type="button"
                className="ghost small"
                onClick={() => void handleCopyOrgLink()}
                disabled={busy}
              >
                {copiedLink ? 'Copied link!' : 'Copy org link'}
              </button>
              <button
                type="button"
                className="ghost small"
                onClick={() => void handlePublishOrgLink(true)}
                disabled={busy}
                title="Mint a fresh share link and immediately revoke the previous link"
              >
                Rotate link
              </button>
              <button
                type="button"
                className="ghost small"
                onClick={() => void handleUnpublishOrgLink()}
                disabled={busy}
              >
                Unpublish
              </button>
            </>
          ) : (
            <button
              type="button"
              className="ghost small"
              onClick={() => void handlePublishOrgLink(false)}
              disabled={busy}
              title="Create a 30-day link openable only by signed-in members of your workspace"
            >
              Share with org
            </button>
          )
        ) : detail.orgSharedAt ? (
          <span className="badge">Shared inside org</span>
        ) : null}
        {isCreator ? (
          <button
            type="button"
            className={`ghost small${deleteArmed ? ' danger' : ''}`}
            onClick={() => void handleDelete()}
            disabled={busy}
          >
            {deleteArmed ? 'Confirm delete' : 'Delete'}
          </button>
        ) : null}
      </div>

      <p className="muted small artifact-meta">
        <span className="badge">{detail.kind}</span>{' '}
        {detail.origin === 'run' ? 'From a run' : 'Created manually'} · Version {detail.currentVersion} ·
        Updated {new Date(detail.updatedAt).toLocaleString()}
        {detail.projectName ? <> · Project: {detail.projectName}</> : null}
        {detail.conversationId ? (
          <>
            {' · '}
            <button
              type="button"
              className="link-button"
              onClick={() => onOpenConversation(detail.conversationId!)}
            >
              Open conversation{detail.conversationTitle ? `: ${detail.conversationTitle}` : ''}
            </button>
          </>
        ) : null}
      </p>

      <ArtifactCollabBar
        isCreator={isCreator}
        orgEditable={Boolean(detail.orgEditable)}
        onToggleOrgEditable={handleToggleOrgEditable}
        connectionState={connectionState}
        peers={peers}
        currentUserId={currentUserId}
        commentsCount={rootCommentsCount}
        openCommentsCount={openCommentsCount}
        commentsOpen={commentsOpen && !directReadOnlyShare}
        onToggleComments={() => setCommentsOpen((prev) => !prev)}
        showCommentsButton={!directReadOnlyShare}
        busy={busy}
        canEdit={canEdit && !viewingOld && !directReadOnlyShare}
        artifactKind={detail.kind}
        onRunAiEdit={canEdit && !viewingOld && !directReadOnlyShare ? handleRunLiveAiEdit : undefined}
        aiRunning={aiRunning}
        aiBanner={aiBanner}
        undoingAi={undoingAi}
        onUndoAiCheckpoint={canEdit ? handleUndoAiCheckpoint : undefined}
        onDismissAiBanner={() => setAiBanner(null)}
      />

      {error ? <Banner tone="danger">{error}</Banner> : null}

      <div className="artifact-actions-row">
        {detail.kind === 'model3d' && onOpenModel && canEdit && !directReadOnlyShare ? (
          <Button
            variant="primary"
            size="sm"
            disabled={busy}
            onClick={() =>
              void onOpenModel(detail).catch((err: unknown) => setError(errorMessage(err)))
            }
          >
            Open full screen
          </Button>
        ) : null}
        {onEditWithAi && !editing && !directReadOnlyShare ? (
          <button
            type="button"
            className="primary small"
            disabled={busy}
            onClick={() => void handleEditWithAiClick()}
          >
            Edit with AI
          </button>
        ) : null}
        {canEdit && !editing ? (
          <button
            type="button"
            className="ghost small"
            disabled={viewingOld || busy}
            onClick={() => {
              setEditText(detail.content)
              setEditBaseVersion(detail.currentVersion)
              setEditing(true)
            }}
          >
            Edit source
          </button>
        ) : null}
        {detail.kind === 'document' ? (
          <>
            <Button variant="secondary" size="sm" onClick={() => void handleExport('docx')}>
              <Icon name="file-text" size={14} />
              Export Word (.docx)
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void handleExport('pdf')}>
              <Icon name="download" size={14} />
              Export PDF
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void handleExport('source')}>
              Download .md
            </Button>
          </>
        ) : null}
        {detail.kind === 'slides' ? (
          <>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void handleExport('pptx', readCurrentPptxTheme())}
            >
              <Icon name="layers" size={14} />
              Export PowerPoint (.pptx)
            </Button>
            <DropdownMenu
              align="start"
              ariaLabel="More slide export options"
              trigger={
                <Button variant="ghost" size="sm">
                  <Icon name="download" size={14} />
                  Export
                  <Icon name="chevron-down" size={12} />
                </Button>
              }
            >
              <DropdownMenuLabel>PowerPoint theme</DropdownMenuLabel>
              <DropdownMenuItem onClick={() => void handleExport('pptx', 'dark')}>
                <Icon name="moon" size={14} />
                PowerPoint (.pptx — Dark)
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void handleExport('pptx', 'light')}>
                <Icon name="sun" size={14} />
                PowerPoint (.pptx — Light)
              </DropdownMenuItem>
              <DropdownMenuLabel>Other formats</DropdownMenuLabel>
              <DropdownMenuItem onClick={() => void handleExport('pdf')}>
                <Icon name="download" size={14} />
                Export PDF (.pdf)
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => void handleExport('source')}>
                <Icon name="file-text" size={14} />
                Download .md
              </DropdownMenuItem>
            </DropdownMenu>
          </>
        ) : null}
        {detail.kind === 'sheet' ? (
          <>
            <Button variant="secondary" size="sm" onClick={() => void handleExport('xlsx')}>
              <Icon name="grid" size={14} />
              Export Excel (.xlsx)
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void handleExport('csv')}>
              <Icon name="download" size={14} />
              Download CSV
            </Button>
          </>
        ) : null}
        {detail.kind === 'app' ? (
          <Button variant="ghost" size="sm" onClick={() => void handleExport('html')}>
            <Icon name="download" size={14} />
            Download HTML
          </Button>
        ) : null}
        {detail.kind === 'model3d' ? (
          <Button variant="ghost" size="sm" onClick={() => void handleExport('source')}>
            <Icon name="download" size={14} />
            Download manifest (.json)
          </Button>
        ) : null}
      </div>

      {viewingOld ? (
        <Banner
          tone="accent"
          role="status"
          action={
            <>
              {canEdit ? (
                <button
                  type="button"
                  className="ghost small"
                  onClick={() => void handleRestore()}
                  disabled={busy}
                >
                  Restore as new version
                </button>
              ) : null}
              <button
                type="button"
                className="ghost small"
                onClick={() => void handleSelectVersion(detail.currentVersion)}
                disabled={busy}
              >
                Back to current
              </button>
            </>
          }
        >
          Viewing version {shownVersion} of {detail.currentVersion} (read-only).
        </Banner>
      ) : null}

      <div
        className={
          commentsOpen && !directReadOnlyShare
            ? 'artifact-collab-workspace artifact-collab-workspace-with-comments'
            : 'artifact-collab-workspace'
        }
      >
        <div className="artifact-collab-main">
          {editing ? (
            <div className="artifact-edit">
              <div className="artifact-edit-modes" role="group" aria-label="Editor layout">
                {(['source', 'split', 'preview'] as EditMode[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    className={`ghost small library-chip${editMode === mode ? ' active' : ''}`}
                    aria-pressed={editMode === mode}
                    onClick={() => setEditMode(mode)}
                  >
                    {mode === 'source' ? 'Source' : mode === 'split' ? 'Split' : 'Preview'}
                  </button>
                ))}
                <span className="spacer" />
                <button type="button" onClick={() => void handleSaveEdit()} disabled={busy || !editText.trim()}>
                  {busy ? 'Saving…' : 'Save as new version'}
                </button>
                <button type="button" className="ghost" onClick={() => setEditing(false)} disabled={busy}>
                  Cancel
                </button>
              </div>
              <div
                className={
                  editMode === 'source'
                    ? 'artifact-edit-panes mode-source'
                    : editMode === 'preview'
                      ? 'artifact-edit-panes mode-preview'
                      : 'artifact-edit-panes mode-split'
                }
              >
                {editMode !== 'preview' ? (
                  <textarea
                    className="artifact-editor"
                    value={editText}
                    onChange={(event) => handleEditTextChange(event.target.value)}
                    aria-label="Artifact source"
                    rows={18}
                  />
                ) : null}
                {editMode !== 'source' ? (
                  <div className="artifact-edit-preview">
                    <KindView
                      kind={detail.kind}
                      artifactId={detail.id}
                      shareToken={viewerShareToken}
                      title={detail.title}
                      content={editText}
                    />
                  </div>
                ) : null}
              </div>
            </div>
          ) : (
            <div className="artifact-body">
              <KindView
                kind={detail.kind}
                artifactId={detail.id}
                shareToken={viewerShareToken}
                version={viewingOld ? shownVersion : undefined}
                title={detail.title}
                content={viewContent}
                editableDocument={detail.kind === 'document' && canEdit && !viewingOld}
                onSaveDocument={
                  detail.kind === 'document' && canEdit && !viewingOld
                    ? handleSaveDocument
                    : undefined
                }
                onLiveDocPatch={
                  detail.kind === 'document' && canEdit && !viewingOld
                    ? handleLiveDocumentPatch
                    : undefined
                }
                editableSheet={detail.kind === 'sheet' && canEdit && !viewingOld}
                editableSlides={detail.kind === 'slides' && canEdit && !viewingOld}
                editableModel3d={detail.kind === 'model3d' && canEdit && !viewingOld}
                rebuildingModel3d={rebuilding3d}
                onRebuildModel3d={
                  detail.kind === 'model3d' && canEdit && !viewingOld
                    ? handleRebuildModel3d
                    : undefined
                }
                onRequestModel3dComment={
                  !viewingOld && !directReadOnlyShare ? handleRequestModel3dComment : undefined
                }
                onExportModel3d={
                  detail.kind === 'model3d'
                    ? (fmt: Model3dExportFormat) => void handleExport(fmt)
                    : undefined
                }
                onExportXlsx={detail.kind === 'sheet' ? () => handleExport('xlsx') : undefined}
                onSaveSheet={
                  detail.kind === 'sheet' && canEdit && !viewingOld
                    ? async (nextCsv) => {
                        const updated = await addRichArtifactVersion(
                          artifactId,
                          nextCsv,
                          detail.currentVersion,
                        )
                        setDetail(updated)
                        setViewVersion(null)
                        setViewContent(updated.content)
                        collabRevisionRef.current = Math.max(
                          collabRevisionRef.current,
                          updated.currentVersion,
                        )
                        onChanged()
                      }
                    : undefined
                }
                onSaveSlides={
                  detail.kind === 'slides' && canEdit && !viewingOld
                    ? async (nextMarkdown) => {
                        const updated = await addRichArtifactVersion(
                          artifactId,
                          nextMarkdown,
                          detail.currentVersion,
                        )
                        setDetail(updated)
                        setViewVersion(null)
                        setViewContent(updated.content)
                        collabRevisionRef.current = Math.max(
                          collabRevisionRef.current,
                          updated.currentVersion,
                        )
                        onChanged()
                      }
                    : undefined
                }
                onRequestSlideComment={
                  detail.kind === 'slides' && !viewingOld && !directReadOnlyShare
                    ? (anchor: SlideCommentAnchor) => {
                        setPendingAnchor({
                          anchorKind: anchor.anchorKind,
                          anchorRef: anchor.anchorRef,
                          anchorQuote: anchor.anchorQuote,
                        })
                        setCommentsOpen(true)
                      }
                    : undefined
                }
                onCellEdit={
                  detail.kind === 'sheet' && canEdit && !viewingOld
                    ? handleLiveSheetCellEdit
                    : undefined
                }
                onRequestDocumentComment={
                  !viewingOld && !directReadOnlyShare ? handleRequestDocumentComment : undefined
                }
                onRequestSheetComment={
                  !viewingOld && !directReadOnlyShare ? handleRequestSheetComment : undefined
                }
                onRequestAppPinComment={
                  !viewingOld && !directReadOnlyShare ? handleRequestAppPinComment : undefined
                }
                externalAppPins={externalAppPins}
                highlightAppPinRef={highlightAppPinRef}
                onCursorChange={handleCursorChange}
                remotePeers={remotePeers}
                highlightSheetRange={highlightSheetRange}
                highlightModel3dAnchor={highlightModel3dAnchor}
                highlightModel3dNonce={highlightModel3dNonce}
                jumpToSlideIndex={jumpToSlide?.index ?? null}
                jumpToSlideNonce={jumpToSlide?.nonce ?? 0}
              />
            </div>
          )}
        </div>

        {commentsOpen && !directReadOnlyShare ? (
          <ArtifactCommentsPanel
            artifact={detail}
            comments={comments}
            currentUserId={currentUserId}
            canEdit={canEdit}
            isCreator={isCreator}
            devices={devices}
            pendingAnchor={pendingAnchor}
            onClearPendingAnchor={() => setPendingAnchor(null)}
            onCreateComment={async (input) => {
              const created = await createArtifactComment(artifactId, input)
              setComments((prev) =>
                prev.some((c) => c.id === created.id) ? prev : [...prev, created],
              )
              return created
            }}
            onResolveComment={async (commentId, nextStatus) => {
              const updated = await updateArtifactComment(artifactId, commentId, {
                status: nextStatus,
              })
              setComments((prev) => prev.map((c) => (c.id === updated.id ? updated : c)))
            }}
            onDeleteComment={async (commentId) => {
              await deleteArtifactComment(artifactId, commentId)
              setComments((prev) =>
                prev.filter((c) => c.id !== commentId && c.parentId !== commentId),
              )
            }}
            onAskAi={async (commentId, options) => {
              const result = await askAiOnArtifactCommentWithMode(artifactId, commentId, options)
              setComments((prev) =>
                prev.map((c) => (c.id === result.comment.id ? result.comment : c)),
              )
              if (result.applied) {
                if (result.artifact) {
                  setDetail(result.artifact)
                  setViewVersion(null)
                  setViewContent(result.artifact.content)
                } else if (result.proposedContent) {
                  setDetail((prev) =>
                    prev
                      ? {
                          ...prev,
                          content: result.proposedContent,
                          currentVersion: Math.max(
                            prev.currentVersion,
                            result.appliedVersion ?? prev.currentVersion,
                          ),
                        }
                      : prev,
                  )
                  setViewVersion(null)
                  setViewContent(result.proposedContent)
                }
                if (result.revision !== undefined) {
                  collabRevisionRef.current = Math.max(collabRevisionRef.current, result.revision)
                }
                setAiBanner({
                  id: `comment-ai-${commentId}-${Date.now()}`,
                  status: result.conflict ? 'conflict' : 'applied',
                  label: 'AI',
                  summary: result.comment.aiSummary || 'AI applied live comment edit',
                  checkpointVersion: result.checkpointVersion ?? null,
                  appliedVersion: result.appliedVersion ?? null,
                })
                onChanged()
              }
            }}
            onApplyAi={async (commentId) => {
              const result = await applyAiArtifactCommentPatch(artifactId, commentId)
              setDetail(result.artifact)
              setViewVersion(null)
              setViewContent(result.artifact.content)
              collabRevisionRef.current = Math.max(
                collabRevisionRef.current,
                result.artifact.currentVersion,
              )
              if (result.comment) {
                setComments((prev) =>
                  prev.map((c) => (c.id === result.comment!.id ? result.comment! : c)),
                )
              }
              onChanged()
            }}
            onDismissAi={async (commentId) => {
              const updated = await updateArtifactComment(artifactId, commentId, {
                dismissAiProposal: true,
              })
              setComments((prev) => prev.map((c) => (c.id === updated.id ? updated : c)))
            }}
            onSelectAnchor={handleJumpToAnchor}
            onClose={() => setCommentsOpen(false)}
          />
        ) : null}
      </div>

      <div className="artifact-versions">
        <h3>Version history</h3>
        <ul>
          {[...detail.versions].reverse().map((version) => (
            <li key={version.version}>
              <button
                type="button"
                className={`ghost small${shownVersion === version.version && !editing ? ' library-chip active' : ''}`}
                onClick={() => void handleSelectVersion(version.version)}
                disabled={busy}
              >
                Version {version.version}
                {version.version === detail.currentVersion ? ' (current)' : ''}
              </button>
              <span className="muted small">{new Date(version.createdAt).toLocaleString()}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}

/** Render content by kind — the same views the chat panel uses. */
function KindView({
  kind,
  artifactId,
  shareToken,
  version,
  title,
  content,
  editableDocument = false,
  onSaveDocument,
  onLiveDocPatch,
  editableSheet = false,
  editableSlides = false,
  editableModel3d = false,
  rebuildingModel3d = false,
  onSaveSheet,
  onSaveSlides,
  onRequestSlideComment,
  onExportXlsx,
  onCellEdit,
  onRequestDocumentComment,
  onRequestSheetComment,
  onRequestAppPinComment,
  externalAppPins = [],
  highlightAppPinRef = null,
  onRebuildModel3d,
  onRequestModel3dComment,
  onExportModel3d,
  onCursorChange,
  remotePeers = [],
  highlightSheetRange = null,
  highlightModel3dAnchor = null,
  highlightModel3dNonce = 0,
  jumpToSlideIndex = null,
  jumpToSlideNonce = 0,
}: {
  kind: RichArtifactKind
  artifactId?: string
  shareToken?: string
  version?: number
  title?: string
  content: string
  editableDocument?: boolean
  onSaveDocument?: (nextMarkdown: string) => Promise<void>
  onLiveDocPatch?: (nextMarkdown: string) => void
  editableSheet?: boolean
  editableSlides?: boolean
  editableModel3d?: boolean
  rebuildingModel3d?: boolean
  onSaveSheet?: (nextCsv: string) => Promise<void>
  onSaveSlides?: (nextMarkdown: string) => Promise<void>
  onRequestSlideComment?: (anchor: SlideCommentAnchor) => void
  onExportXlsx?: () => Promise<void>
  onCellEdit?: (row: number, col: number, value: string) => void
  onRequestDocumentComment?: (anchor: DocumentSelectionAnchor) => void
  onRequestSheetComment?: (anchor: SheetRangeAnchor) => void
  onRequestAppPinComment?: (anchor: VisualPinAnchor) => void
  externalAppPins?: readonly VisualPinMarker[]
  highlightAppPinRef?: string | null
  onRebuildModel3d?: (params: Record<string, number>) => Promise<void>
  onRequestModel3dComment?: (anchor: Model3dPointAnchor) => void
  onExportModel3d?: (fmt: Model3dExportFormat) => void
  onCursorChange?: (cursor: LiveArtifactPresenceCursor | null) => void
  remotePeers?: LiveArtifactCollabPeer[]
  highlightSheetRange?: { startRow: number; startCol: number; endRow: number; endCol: number } | null
  highlightModel3dAnchor?: string | null
  highlightModel3dNonce?: number
  jumpToSlideIndex?: number | null
  jumpToSlideNonce?: number
}) {
  if (kind === 'document') {
    return (
      <DocumentView
        content={content}
        editable={editableDocument}
        onSave={onSaveDocument}
        onLivePatch={onLiveDocPatch}
        onRequestComment={onRequestDocumentComment}
        onCursorChange={onCursorChange}
        remotePeers={remotePeers}
      />
    )
  }
  if (kind === 'sheet') {
    return (
      <SheetGrid
        content={content}
        title={title}
        editable={editableSheet}
        onSave={onSaveSheet}
        onExportXlsx={onExportXlsx}
        onCellEdit={onCellEdit}
        onRequestComment={onRequestSheetComment}
        onSelectionChange={(cursor) => onCursorChange?.(cursor)}
        remotePeers={remotePeers}
        highlightRange={highlightSheetRange}
      />
    )
  }
  if (kind === 'app') {
    return (
      <InteractiveAppView
        content={content}
        title={title}
        onRequestComment={onRequestAppPinComment}
        externalPins={externalAppPins}
        highlightPinRef={highlightAppPinRef}
        remotePeers={remotePeers}
      />
    )
  }
  if (kind === 'model3d') {
    return (
      <Model3dView
        artifactId={artifactId}
        shareToken={shareToken}
        version={version}
        content={content}
        editable={editableModel3d}
        rebuilding={rebuildingModel3d}
        highlightAnchor={highlightModel3dAnchor}
        highlightAnchorNonce={highlightModel3dNonce}
        onRebuild={onRebuildModel3d}
        onRequestComment={onRequestModel3dComment}
        onExportFormat={onExportModel3d}
      />
    )
  }
  return (
    <SlidesView
      content={content}
      title={title}
      editable={editableSlides}
      onSave={onSaveSlides}
      remotePeers={remotePeers}
      onCursorChange={onCursorChange}
      onRequestComment={onRequestSlideComment}
      jumpToSlideIndex={jumpToSlideIndex}
      jumpToSlideNonce={jumpToSlideNonce}
    />
  )
}
