import { useEffect, useMemo, useRef, useState } from 'react'
import { parseModel3dManifest, type Model3dEdit, type RichArtifact, type RichArtifactSummary } from '@morehelm/shared'
import {
  artifactBlobUrl,
  downloadRichArtifactExport,
  errorMessage,
  exportRichArtifact,
  getRichArtifact,
  getRichArtifactVersion,
  rebuildModel3dArtifact,
} from '../api.js'
import {
  compareModel3dManifests,
  formatModel3dBoundsMm,
  type Model3dSelection,
} from '../model3d-helpers.js'
import { Model3dView } from './RichArtifactViews.js'
import '../styles/artifacts-studio.css'
import { Banner, Button, Dialog, Icon, Select, StatusDot, Tag } from '../ui/index.js'

/** The stored model, loaded again whenever `refreshKey` says it may have a new version. */
function useModel(artifactId: string, refreshKey: unknown) {
  const [detail, setDetail] = useState<RichArtifact | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let cancelled = false
    getRichArtifact(artifactId)
      .then((loaded) => {
        if (cancelled) return
        setDetail(loaded)
        setError('')
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [artifactId, refreshKey])
  return { detail, setDetail, error, setError }
}

interface Model3dWorkspaceProps {
  artifactId: string
  refreshKey: number
  currentUserId?: string
  /** Phones show the model or the chat, not both. */
  chatOpen: boolean
  chatNeedsYou: boolean
  onToggleChat: () => void
  onClose: () => void
  /** The model got a new version here, so the chat's own list of models is out of date. */
  onRebuilt: () => void
  /** True while hand edits are not saved, so nothing else may take this view's place. */
  onUnsaved: (unsaved: boolean) => void
  /** The selected part, for the chat message being written. */
  onSelect: (selection: Model3dSelection | null) => void
  /** Adds text to the chat message being written. */
  onAsk: (text: string) => void
}

/** A model filling the screen; the chat sits beside it (docs/artifacts.md). */
export function Model3dWorkspace({
  artifactId,
  refreshKey,
  currentUserId,
  chatOpen,
  chatNeedsYou,
  onToggleChat,
  onClose,
  onRebuilt,
  onSelect,
  onUnsaved,
  onAsk,
}: Model3dWorkspaceProps) {
  const { detail, setDetail, error, setError } = useModel(artifactId, refreshKey)
  const [compareVersion, setCompareVersion] = useState(0)
  const [older, setOlder] = useState<{ version: number; content: string } | null>(null)
  const [rebuilding, setRebuilding] = useState(false)
  const [unsaved, setUnsaved] = useState(false)
  const [confirmClose, setConfirmClose] = useState(false)
  const rootRef = useRef<HTMLElement | null>(null)
  const [part, setPart] = useState<{ label: string; size: string | null } | null>(null)

  const title = detail?.title
  const version = detail?.currentVersion
  useEffect(() => {
    onSelect(
      part && title !== undefined && version !== undefined
        ? { artifactId, title, version, part: part.label, size: part.size }
        : null,
    )
  }, [part, artifactId, title, version, onSelect])
  useEffect(() => () => onSelect(null), [onSelect])

  useEffect(() => {
    onUnsaved(unsaved)
    if (!unsaved) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [unsaved, onUnsaved])
  useEffect(() => () => onUnsaved(false), [onUnsaved])

  // The workspace covers the whole app, so keyboard and screen reader must not reach what is under it.
  useEffect(() => {
    const covered: HTMLElement[] = []
    let node: HTMLElement | null | undefined = rootRef.current?.closest<HTMLElement>('.chat')
    for (; node && node !== document.body; node = node.parentElement) {
      for (const sibling of node.parentElement?.children ?? []) {
        if (sibling !== node && sibling instanceof HTMLElement && !sibling.inert) {
          sibling.inert = true
          covered.push(sibling)
        }
      }
    }
    return () => {
      for (const el of covered) el.inert = false
    }
  }, [])

  useEffect(() => {
    if (!compareVersion) return
    let cancelled = false
    getRichArtifactVersion(artifactId, compareVersion)
      .then((found) => {
        if (!cancelled) setOlder({ version: found.version, content: found.content })
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [artifactId, compareVersion, setError])

  const compare = useMemo(() => {
    if (!detail || !compareVersion || older?.version !== compareVersion) return null
    const before = parseModel3dManifest(older.content)
    const after = parseModel3dManifest(detail.content)
    if (!before || !after) return null
    return {
      glbUrl: artifactBlobUrl(artifactId, before.geometry.glbBlobId, older.version),
      label: `version ${older.version}`,
      changes: compareModel3dManifests(before, after),
    }
  }, [artifactId, compareVersion, detail, older])

  const editable = Boolean(
    detail && (detail.orgEditable || !detail.createdBy || !currentUserId || detail.createdBy === currentUserId),
  )
  const otherVersions = detail?.versions.filter((v) => v.version !== detail.currentVersion) ?? []

  /** A refused save may mean someone else saved first: load their version, so the next try can work. */
  async function save(params: Record<string, number>, baseVersion: number, edits?: Model3dEdit[]) {
    try {
      setDetail(await rebuildModel3dArtifact(artifactId, params, baseVersion, edits))
    } catch (err) {
      await getRichArtifact(artifactId).then(setDetail, () => {})
      throw err
    }
    onRebuilt()
  }

  async function rebuild(params: Record<string, number>) {
    if (!detail) return
    setRebuilding(true)
    try {
      await save(params, detail.currentVersion)
    } finally {
      setRebuilding(false)
    }
  }

  async function saveEdits(edits: Model3dEdit[]) {
    if (!detail) return
    // No new setting values: the rebuild keeps the ones the model has.
    await save({}, detail.currentVersion, edits)
  }

  return (
    <section ref={rootRef} className="model3d-workspace" aria-label="3D model">
      <header className="model3d-workspace-head">
        <Button variant="ghost" size="sm" onClick={unsaved ? () => setConfirmClose(true) : onClose}>
          <Icon name="x" size={14} />
          Close
        </Button>
        <Icon name="package" size={16} />
        <strong className="model3d-workspace-title">{detail?.title ?? '3D model'}</strong>
        {detail ? <Tag tone="accent">v{detail.currentVersion}</Tag> : null}
        {unsaved ? (
          <Tag tone="warn" className="studio-inline-status">
            <StatusDot state="waiting" size="sm" />
            Unsaved edits
          </Tag>
        ) : null}
        {otherVersions.length > 0 ? (
          <Select
            className="model3d-workspace-compare"
            aria-label="Compare with another version"
            value={compareVersion}
            onChange={(e) => setCompareVersion(Number(e.target.value))}
          >
            <option value={0}>Compare…</option>
            {otherVersions.map((v) => (
              <option key={v.version} value={v.version}>
                With version {v.version}
              </option>
            ))}
          </Select>
        ) : null}
        <Button variant={chatNeedsYou ? 'primary' : 'secondary'} size="sm" className="model3d-workspace-chat" onClick={onToggleChat}>
          {chatOpen ? 'Model' : chatNeedsYou ? 'Chat needs you' : 'Chat'}
        </Button>
      </header>
      <div className="model3d-workspace-body">
        {error ? <Banner tone="danger">{error}</Banner> : null}
        {detail ? (
          <Model3dView
            immersive
            artifactId={artifactId}
            content={detail.content}
            compare={compare}
            onSelectPart={setPart}
            editable={editable}
            rebuilding={rebuilding}
            onRebuild={editable ? rebuild : undefined}
            onSaveEdits={editable ? saveEdits : undefined}
            onUnsavedChange={setUnsaved}
            onAsk={(text) =>
              onAsk(`About the 3D model "${detail.title}" (artifactId ${artifactId}, version ${detail.currentVersion}). ${text}`)
            }
            onExportFormat={(format) =>
              void exportRichArtifact(artifactId, format)
                .then(downloadRichArtifactExport)
                .catch((err: unknown) => setError(errorMessage(err)))
            }
          />
        ) : error ? null : (
          <p className="muted small" role="status">
            Loading 3D model…
          </p>
        )}
      </div>
      <Dialog
        open={confirmClose}
        onOpenChange={setConfirmClose}
        title="Close without saving?"
        size="sm"
        footer={
          <>
            <Button variant="secondary" onClick={() => setConfirmClose(false)}>
              Keep editing
            </Button>
            <Button variant="danger" onClick={onClose}>
              Discard changes
            </Button>
          </>
        }
      >
        <p>Your changes to this model are not saved yet.</p>
      </Dialog>
    </section>
  )
}

/** A model made or changed in this chat: what it is, how big, and a way in. */
export function Model3dCard({ summary, onOpen }: { summary: RichArtifactSummary; onOpen: () => void }) {
  const { detail } = useModel(summary.id, `${summary.currentVersion} ${summary.updatedAt}`)
  const geometry = detail ? parseModel3dManifest(detail.content)?.geometry : undefined
  const size = formatModel3dBoundsMm(geometry?.boundsMm)
  const parts = geometry?.parts?.length ?? 0
  return (
    <div className="model3d-card model3d-card-studio">
      <span className="model3d-card-icon" aria-hidden="true">
        <Icon name="package" size={16} />
      </span>
      <div className="model3d-card-text">
        <strong>{summary.title}</strong>
        <span className="muted small">
          {['3D model', `v${summary.currentVersion}`, size, parts > 1 ? `${parts} parts` : null]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </div>
      <Button variant="secondary" size="sm" onClick={onOpen}>
        Open 3D
        <Icon name="arrow-right" size={14} />
      </Button>
    </div>
  )
}
