import { useCallback, useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type {
  RichArtifact,
  RichArtifactKind,
  RichArtifactSummary,
} from '@overseeker/shared'
import {
  addRichArtifactVersion,
  createRichArtifact,
  deleteRichArtifact,
  downloadRichArtifactExport,
  errorMessage,
  exportRichArtifact,
  exportSharedRichArtifact,
  getRichArtifact,
  getRichArtifactVersion,
  getSharedRichArtifact,
  getSharedRichArtifactVersion,
  listRichArtifacts,
  publishRichArtifact,
  renameRichArtifact,
  unpublishRichArtifact,
  type RichArtifactExportFormat,
} from '../api.js'
import { DocumentView, InteractiveAppView, SheetGrid, SlidesView } from './RichArtifactViews.js'
import { Banner, EmptyState, ResizeHandle, Tag, useResizablePane } from '../ui/index.js'

/**
 * Artifacts library (docs/artifacts.md, "Stored rich artifacts"): a
 * browsable view of every stored document / sheet / slides artifact in
 * the org — filterable by kind, searchable by title, each opening into
 * the same renderers the chat panel uses, with version history,
 * source editing (an edit is a new version) and exports.
 */

const KIND_FILTERS: { id: RichArtifactKind | 'all'; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'document', label: 'Documents' },
  { id: 'sheet', label: 'Sheets' },
  { id: 'slides', label: 'Slides' },
  { id: 'app', label: 'Interactive apps' },
]

interface ArtifactLibraryProps {
  onClose: () => void
  onOpenConversation: (conversationId: string) => void
  /** Start a new chat with the AI agent pre-seeded to create an artifact (auto-opens Artifacts pane). */
  onCreateWithAi?: (input: { kind: RichArtifactKind; title?: string; prompt: string }) => Promise<void>
  /** Open a chat seeded with an existing artifact so the AI agent can iterate on it. */
  onEditWithAi?: (artifact: RichArtifact) => Promise<void>
  currentUserId?: string
  initialSharedToken?: string | null
  onSharedTokenConsumed?: () => void
}

export function ArtifactLibrary({
  onClose,
  onOpenConversation,
  onCreateWithAi,
  onEditWithAi,
  currentUserId,
  initialSharedToken,
  onSharedTokenConsumed,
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
  const listPane = useResizablePane({
    storageKey: 'overseeker-pane-library',
    defaultWidth: 352,
    minWidth: 220,
    maxWidth: 560,
    direction: 'left',
    maxViewportRatio: 0.5,
  })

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
        onSharedTokenConsumed?.()
      })
    return () => {
      cancelled = true
    }
  }, [initialSharedToken, onSharedTokenConsumed])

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

  return (
    <section className="drawer library-drawer" aria-label="Artifacts library">
      <div className="drawer-header view-header">
        <div className="library-header-title">
          <strong>Artifacts</strong>
          <span className="muted small">Documents, sheets, slides, and interactive apps from every conversation</span>
        </div>
        <div className="library-header-actions">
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
              onOpenConversation={onOpenConversation}
              onEditWithAi={onEditWithAi}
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
              description="Select an artifact to read it, see its versions, edit it, or export it."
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
          <option value="document">Document (formatted Markdown / PDF / DOCX)</option>
          <option value="sheet">Sheet (interactive formula spreadsheet)</option>
          <option value="slides">Slides (presentation deck / PDF)</option>
          <option value="app">Interactive app (sandboxed HTML/CSS/JS)</option>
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
/* Detail: view, versions, edit, export                                */
/* ------------------------------------------------------------------ */

type EditMode = 'source' | 'preview' | 'split'

function ArtifactDetail({
  artifactId,
  initialDetail,
  shareToken,
  currentUserId,
  onOpenConversation,
  onEditWithAi,
  onChanged,
  onDeleted,
}: {
  artifactId: string
  initialDetail?: RichArtifact
  shareToken?: string
  currentUserId?: string
  onOpenConversation: (conversationId: string) => void
  onEditWithAi?: (artifact: RichArtifact) => Promise<void>
  onChanged: () => void
  onDeleted: () => void
}) {
  const [detail, setDetail] = useState<RichArtifact | null>(initialDetail ?? null)
  const [error, setError] = useState('')
  const [viewVersion, setViewVersion] = useState<number | null>(null)
  const [viewContent, setViewContent] = useState(initialDetail?.content ?? '')
  const [editing, setEditing] = useState(false)
  const [editText, setEditText] = useState('')
  /** The version the in-progress edit was seeded from; sent as the save's base so a newer save by someone else 409s instead of being silently displaced. */
  const [editBaseVersion, setEditBaseVersion] = useState<number | null>(null)
  const [editMode, setEditMode] = useState<EditMode>('split')
  const [busy, setBusy] = useState(false)
  const [deleteArmed, setDeleteArmed] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [renameText, setRenameText] = useState('')
  const [copiedLink, setCopiedLink] = useState(false)

  useEffect(() => {
    if (initialDetail && initialDetail.id === artifactId) {
      setDetail(initialDetail)
      setViewContent(initialDetail.content)
      setError('')
      return
    }
    let cancelled = false
    getRichArtifact(artifactId)
      .then((loaded) => {
        if (cancelled) return
        setDetail(loaded)
        setViewContent(loaded.content)
        setError('')
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [artifactId, initialDetail])

  if (!detail) {
    return error ? <div className="error">{error}</div> : <p className="empty-hint">Loading…</p>
  }

  const isCreator = !currentUserId || !detail.createdBy || detail.createdBy === currentUserId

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
    // Fragment, not query: the token is live for weeks and a query
    // string rides in every proxy's request line.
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

  async function handleSaveEdit() {
    setBusy(true)
    setError('')
    try {
      const updated = await addRichArtifactVersion(artifactId, editText, editBaseVersion ?? undefined)
      setDetail(updated)
      setViewVersion(null)
      setViewContent(updated.content)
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

  async function handleExport(format: RichArtifactExportFormat) {
    setError('')
    try {
      const targetVersion = viewingOld ? viewVersion : undefined
      const file =
        shareToken && !isCreator
          ? await exportSharedRichArtifact(shareToken, format, targetVersion)
          : await exportRichArtifact(artifactId, format, targetVersion)
      downloadRichArtifactExport(file)
    } catch (err) {
      setError(errorMessage(err))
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
            {isCreator ? (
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
          <span className="badge">Shared inside org (read-only)</span>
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

      {error ? <Banner tone="danger">{error}</Banner> : null}

      <div className="artifact-actions-row">
        {onEditWithAi && !editing ? (
          <button
            type="button"
            className="primary small"
            disabled={busy}
            onClick={() => void onEditWithAi(detail)}
          >
            Edit with AI
          </button>
        ) : null}
        {isCreator && !editing ? (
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
            <button type="button" className="ghost small" onClick={() => void handleExport('pdf')}>
              Export PDF
            </button>
            <button type="button" className="ghost small" onClick={() => void handleExport('docx')}>
              Export DOCX
            </button>
            <button type="button" className="ghost small" onClick={() => void handleExport('source')}>
              Download .md
            </button>
          </>
        ) : null}
        {detail.kind === 'slides' ? (
          <>
            <button type="button" className="ghost small" onClick={() => void handleExport('pdf')}>
              Export PDF
            </button>
            <button type="button" className="ghost small" onClick={() => void handleExport('source')}>
              Download .md
            </button>
          </>
        ) : null}
        {detail.kind === 'sheet' ? (
          <button type="button" className="ghost small" onClick={() => void handleExport('csv')}>
            Download CSV
          </button>
        ) : null}
        {detail.kind === 'app' ? (
          <button type="button" className="ghost small" onClick={() => void handleExport('html')}>
            Download HTML
          </button>
        ) : null}
      </div>

      {viewingOld ? (
        <Banner
          tone="accent"
          role="status"
          action={
            <>
              <button
                type="button"
                className="ghost small"
                onClick={() => void handleRestore()}
                disabled={busy}
              >
                Restore as new version
              </button>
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
                onChange={(event) => setEditText(event.target.value)}
                aria-label="Artifact source"
                rows={18}
              />
            ) : null}
            {editMode !== 'source' ? (
              <div className="artifact-edit-preview">
                <KindView kind={detail.kind} content={editText} title={detail.title} />
              </div>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="artifact-body">
          <KindView
            kind={detail.kind}
            content={viewContent}
            title={detail.title}
            editableSheet={detail.kind === 'sheet' && isCreator && !viewingOld}
            onExportXlsx={detail.kind === 'sheet' ? () => handleExport('xlsx') : undefined}
            onSaveSheet={
              detail.kind === 'sheet' && isCreator && !viewingOld
                ? async (nextCsv) => {
                    const updated = await addRichArtifactVersion(
                      artifactId,
                      nextCsv,
                      detail.currentVersion,
                    )
                    setDetail(updated)
                    setViewVersion(null)
                    setViewContent(updated.content)
                    onChanged()
                  }
                : undefined
            }
          />
        </div>
      )}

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
  content,
  title,
  editableSheet = false,
  onSaveSheet,
  onExportXlsx,
}: {
  kind: RichArtifactKind
  content: string
  title?: string
  editableSheet?: boolean
  onSaveSheet?: (nextCsv: string) => Promise<void>
  onExportXlsx?: () => Promise<void>
}) {
  if (kind === 'document') return <DocumentView content={content} />
  if (kind === 'sheet') {
    return (
      <SheetGrid
        content={content}
        title={title}
        editable={editableSheet}
        onSave={onSaveSheet}
        onExportXlsx={onExportXlsx}
      />
    )
  }
  if (kind === 'app') return <InteractiveAppView content={content} title={title} />
  return <SlidesView content={content} />
}
