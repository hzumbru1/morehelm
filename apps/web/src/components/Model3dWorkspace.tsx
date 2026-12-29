import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  parseModel3dManifest,
  type Model3dEdit,
  type RichArtifact,
  type RichArtifactSummary,
} from '@morehelm/shared'
import {
  addRichArtifactVersion,
  artifactBlobUrl,
  artifactCollabSocketUrl,
  downloadRichArtifactExport,
  ensureCsrfToken,
  errorMessage,
  exportRichArtifact,
  getRichArtifact,
  getRichArtifactVersion,
  rebuildModel3dArtifact,
  updateRichArtifact,
} from '../api.js'
import {
  bannerFromAiEditFrame,
  parseExtendedCollabFrame,
  requestArtifactAiLiveEdit,
  type LiveAiActivityBanner,
  type LiveAiEditMode,
  type LiveArtifactCollabPeer,
} from '../artifact-collab-client.js'
import {
  compareModel3dManifests,
  formatModel3dBoundsMm,
  type Model3dSelection,
} from '../model3d-helpers.js'
import {
  ArtifactCollabBar,
  type ArtifactCollabConnectionState,
} from './ArtifactCollabBar.js'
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
  /** Desktop shows the chat rail beside the model until hidden. */
  desktopChatOpen: boolean
  chatNeedsYou: boolean
  onToggleChat: () => void
  onToggleDesktopChat: () => void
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
  desktopChatOpen,
  chatNeedsYou,
  onToggleChat,
  onToggleDesktopChat,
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

  // Live Team + AI collaboration state for 3D workspace
  const [connectionState, setConnectionState] =
    useState<ArtifactCollabConnectionState>('disconnected')
  const [peers, setPeers] = useState<LiveArtifactCollabPeer[]>([])
  const [aiBanner, setAiBanner] = useState<LiveAiActivityBanner | null>(null)
  const [aiRunning, setAiRunning] = useState(false)
  const [undoingAi, setUndoingAi] = useState(false)
  const [collabBusy, setCollabBusy] = useState(false)
  const wsRef = useRef<WebSocket | null>(null)
  const collabRevisionRef = useRef<number>(1)
  const onRebuiltRef = useRef(onRebuilt)
  onRebuiltRef.current = onRebuilt

  const sendCollabFrame = useCallback((frame: Record<string, unknown>) => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(JSON.stringify(frame))
    } catch {
      // ignore send failure on closing socket
    }
  }, [])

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
    if (version !== undefined) {
      collabRevisionRef.current = Math.max(collabRevisionRef.current, version)
    }
  }, [version])

  // Live WebSocket room connection (`WS /api/artifacts/:id/collab`) for 3D co-editing
  useEffect(() => {
    if (!detail?.id || typeof WebSocket === 'undefined') return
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
            return
          }
          if (frame.type === 'presence') {
            setPeers(frame.peers)
            return
          }
          if (frame.type === 'permissions') {
            setDetail((prev) => (prev ? { ...prev, orgEditable: frame.orgEditable } : prev))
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
            if (frame.type === 'doc.synced' && frame.isAi) {
              setAiRunning(false)
              setAiBanner({
                id: `model3d-ai-${frame.revision}`,
                status: 'applied',
                label: frame.userName || 'AI',
                summary: frame.summary || 'AI updated 3D model',
                checkpointVersion: frame.checkpointVersion ?? null,
                appliedVersion: frame.persistedVersion,
              })
            }
            return
          }
          if (frame.type === 'version.persisted') {
            collabRevisionRef.current = Math.max(collabRevisionRef.current, frame.revision)
            void getRichArtifact(artifactId)
              .then((loaded) => {
                if (!disposed) {
                  setDetail(loaded)
                  onRebuiltRef.current()
                }
              })
              .catch(() => {})
          }
        }

        socket.onclose = (ev) => {
          if (wsRef.current === socket) wsRef.current = null
          if (disposed) return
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
  }, [artifactId, detail?.id, setDetail])

  // Broadcast live 3D part cursor presence to teammates & AI peers
  useEffect(() => {
    if (connectionState !== 'connected') return
    sendCollabFrame({
      type: 'presence',
      status: part || unsaved ? 'editing' : 'viewing',
      cursor: part ? { kind: 'model3d', partId: part.label } : { kind: 'model3d' },
    })
  }, [part, unsaved, connectionState, sendCollabFrame])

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

  const isCreator = Boolean(
    detail && (!currentUserId || !detail.createdBy || detail.createdBy === currentUserId),
  )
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

  async function handleToggleOrgEditable(next: boolean) {
    if (!detail || !isCreator || collabBusy) return
    setCollabBusy(true)
    setError('')
    try {
      const updated = await updateRichArtifact(detail.id, { orgEditable: next })
      setDetail((prev) =>
        prev
          ? { ...prev, orgEditable: Boolean(updated.orgEditable), updatedAt: updated.updatedAt }
          : prev,
      )
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setCollabBusy(false)
    }
  }

  async function handleRunLiveAiEdit(instruction: string, mode: LiveAiEditMode) {
    if (!detail || !editable || aiRunning) return
    if (mode === 'suggest') {
      const partContext = part ? ` Focus on part "${part.label}".` : ''
      onAsk(
        `About the 3D model "${detail.title}" (artifactId ${artifactId}, version ${detail.currentVersion}).${partContext} ${instruction}`,
      )
      setAiBanner({
        id: `model3d-suggest-${Date.now()}`,
        status: 'applied',
        label: 'Sent to chat',
        summary: 'Drafted 3D change request in chat for review.',
        checkpointVersion: null,
      })
      return
    }
    setAiRunning(true)
    setAiBanner({
      id: `model3d-start-${Date.now()}`,
      status: 'started',
      label: 'AI',
      activity: part ? `Updating 3D ${part.label}…` : 'Updating 3D model…',
    })
    try {
      const res = await requestArtifactAiLiveEdit(artifactId, {
        instruction,
        baseRevision: collabRevisionRef.current,
        activity: part ? `Updating 3D ${part.label}` : 'Updating 3D model',
        cursor: part ? { kind: 'model3d', partId: part.label } : { kind: 'model3d' },
      })
      collabRevisionRef.current = Math.max(collabRevisionRef.current, res.revision)
      if (res.artifact) {
        setDetail(res.artifact)
        onRebuilt()
      } else if (res.applied) {
        const refreshed = await getRichArtifact(artifactId)
        setDetail(refreshed)
        onRebuilt()
      }
      setAiBanner({
        id: `model3d-done-${res.revision}-${Date.now()}`,
        status: res.conflict ? 'conflict' : 'applied',
        label: 'AI',
        summary: res.summary || 'AI updated 3D model',
        checkpointVersion: res.checkpointVersion,
        appliedVersion: res.appliedVersion,
      })
    } catch (err) {
      setAiBanner({
        id: `model3d-fail-${Date.now()}`,
        status: 'failed',
        label: 'AI',
        error: errorMessage(err),
      })
    } finally {
      setAiRunning(false)
    }
  }

  async function handleUndoAiCheckpoint(checkpointVersion: number) {
    if (!detail || !editable || undoingAi) return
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
      collabRevisionRef.current = Math.max(collabRevisionRef.current, restored.currentVersion)
      setAiBanner({
        id: `model3d-undo-${restored.currentVersion}`,
        status: 'applied',
        label: 'Undo complete',
        summary: `Restored checkpoint v${safeVersion} as v${restored.currentVersion}`,
        checkpointVersion: null,
      })
      onRebuilt()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setUndoingAi(false)
    }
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
        <Button
          variant={!desktopChatOpen && chatNeedsYou ? 'primary' : 'secondary'}
          size="sm"
          className="model3d-workspace-chat-desktop"
          aria-pressed={desktopChatOpen}
          onClick={onToggleDesktopChat}
        >
          <Icon name="panel-right" size={14} />
          {desktopChatOpen ? 'Hide chat' : chatNeedsYou ? 'Chat needs you' : 'Show chat'}
        </Button>
        <Button
          variant={chatNeedsYou && !chatOpen ? 'primary' : 'secondary'}
          size="sm"
          className="model3d-workspace-chat"
          aria-pressed={chatOpen}
          onClick={onToggleChat}
        >
          <Icon name="message" size={14} />
          {chatOpen ? 'Model' : chatNeedsYou ? 'Chat needs you' : 'Show chat'}
        </Button>
      </header>
      {detail ? (
        <div className="model3d-collab-strip">
          <ArtifactCollabBar
            isCreator={isCreator}
            orgEditable={Boolean(detail.orgEditable)}
            onToggleOrgEditable={handleToggleOrgEditable}
            connectionState={connectionState}
            peers={peers}
            currentUserId={currentUserId}
            commentsCount={0}
            openCommentsCount={0}
            commentsOpen={false}
            onToggleComments={() => {}}
            showCommentsButton={false}
            busy={rebuilding || collabBusy}
            canEdit={editable}
            artifactKind="model3d"
            onRunAiEdit={editable ? handleRunLiveAiEdit : undefined}
            aiRunning={aiRunning}
            aiBanner={aiBanner}
            undoingAi={undoingAi}
            onUndoAiCheckpoint={editable ? handleUndoAiCheckpoint : undefined}
            onDismissAiBanner={() => setAiBanner(null)}
          />
        </div>
      ) : null}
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
