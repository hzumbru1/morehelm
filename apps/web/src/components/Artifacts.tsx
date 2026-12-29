import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import type {
  Artifact,
  ArtifactComment,
  ArtifactCommentAnchorKind,
  Device,
  RichArtifact,
  RichArtifactSummary,
} from '@morehelm/shared'
import {
  artifactFromFileContent,
  buildSheetXlsxBytes,
  parseCsv,
  parseModel3dManifest,
  parseSheetRangeRef,
  richArtifactExceedsStorageCaps,
  serializeCsv,
} from '@morehelm/shared'
import {
  addRichArtifactVersion,
  applyAiArtifactCommentPatch,
  artifactCollabSocketUrl,
  createArtifactComment,
  createRichArtifact,
  deleteArtifactComment,
  downloadRichArtifactExport,
  ensureCsrfToken,
  errorMessage,
  exportRichArtifact,
  getDeviceGitStatus,
  getRichArtifact,
  getRichArtifactVersion,
  listArtifactComments,
  listRichArtifacts,
  publishRichArtifact,
  readDeviceFile,
  rebuildModel3dArtifact,
  unpublishRichArtifact,
  updateArtifactComment,
  updateRichArtifact,
} from '../api.js'
import {
  askAiOnArtifactCommentWithMode,
  bannerFromAiEditFrame,
  exportArtifactWithOptions,
  parseExtendedCollabFrame,
  requestArtifactAiLiveEdit,
  type ExtendedExportFormat,
  type LiveAiActivityBanner,
  type LiveAiEditMode,
  type LiveArtifactCollabPeer,
  type LiveArtifactPresenceCursor,
  type PptxExportTheme,
} from '../artifact-collab-client.js'
import {
  ARTIFACT_VIEWPORT_PRESETS,
  buildSandboxedSvgPopoutDocument,
  buildVisualPinAgentPrompt,
  computeVersionDiffLines,
  dispatchArtifactAskAgent,
  formatVisualPinAnchor,
  parseVisualPinAnchor,
  resolveViewportFrameWidth,
  type ArtifactViewMode,
  type ArtifactViewportPreset,
  type VisualPinAnchor,
  type VisualPinMarker,
} from '../artifact-studio.js'
import {
  buildOrgArtifactShareUrl,
  buildPromotableArtifactPayload,
  matchStoredRichArtifact,
  parseSlideAnchor,
  shouldShowArtifactListInPane,
  shouldShowChangedFilesInArtifactsPane,
  type SlideCommentAnchor,
} from '../chat-artifact-collab.js'
import { getAvailableModel3dExports } from '../model3d-helpers.js'
import {
  parseMultiSheetWorkbook,
  replaceSheetInWorkbook,
  serializeMultiSheetWorkbook,
} from '../multi-sheet.js'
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
  ArtifactDownloadIcon,
  computeArtifactVersions,
  downloadArtifactFile,
  resolveArtifactDownloadMeta,
  type ArtifactVersionInfo,
} from './InlineArtifactCard.js'
import { downloadStandaloneAppHtml } from './OfflineDiagrams.js'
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
  Input,
  Tag,
  Tooltip,
} from '../ui/index.js'

/**
 * Artifacts panel (docs/artifacts.md): a side panel in the chat view
 * listing the current conversation's artifacts — fenced blocks derived
 * from assistant messages (see packages/shared/src/artifacts.ts), stored
 * rich & 3D artifacts, and workspace files when no rich artifact is open.
 *
 * Full collaboration inside Chat:
 * - Every artifact kind (`document`, `markdown`, `sheet`, `slides`, `app`,
 *   `html`, `svg`, `code`, `model3d`) surfaces org sharing (`Share with org`),
 *   live Team + AI co-editing (`ArtifactCollabBar` + `WS /api/artifacts/:id/collab`),
 *   and anchored `Comments / @ai` (`ArtifactCommentsPanel`).
 * - Inline message artifacts seamlessly promote to a stored `RichArtifact` on
 *   demand the moment the user clicks Share, Comments, Work with AI live, or
 *   Allow workspace co-editing — never forcing a trip to the separate Library.
 *
 * Security model:
 * - HTML/app renders ONLY in `<iframe sandbox="allow-scripts">` via srcDoc
 *   with an injected network-blocking CSP and wrapper `frame-src 'none'`.
 * - SVG renders ONLY as an `<img src={blobUrl}>` (`image/svg+xml`) and pops
 *   out ONLY via a script-free CSP-locked HTML wrapper.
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
  /** Signed-in user id for deriving editable permissions on stored artifacts. */
  currentUserId?: string
  /** Device for the file-artifacts section and `@ai` targeted patching; null hides file listing. */
  device: Device | null
  /** Conversation working directory on the device (file section root). */
  rootPath?: string
  /** Bump to reload the changed-files list and stored artifacts. */
  refreshKey: number
  /** Optional preloaded stored 3D models from Chat so counts/list stay synced across tabs. */
  stored3dItems?: RichArtifactSummary[]
  /** Called after rebuilding or updating a stored 3D artifact so parent summaries stay in sync. */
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

/** Apply an incoming `cell.updated` frame cleanly onto single-sheet or multi-sheet CSV content. */
function applyCellUpdateToSheetContent(
  content: string,
  row: number,
  col: number,
  value: string,
): string {
  try {
    const wb = parseMultiSheetWorkbook(content)
    const first = wb.sheets[0]
    if (!first) return content
    const grid = parseCsv(first.csv)
    while (grid.length <= row) grid.push([])
    const targetRow = [...(grid[row] ?? [])]
    while (targetRow.length <= col) targetRow.push('')
    targetRow[col] = value
    grid[row] = targetRow
    const nextCsv = serializeCsv(grid)
    if (wb.format === 'single') return nextCsv
    return serializeMultiSheetWorkbook(replaceSheetInWorkbook(wb, 0, nextCsv))
  } catch {
    return content
  }
}

function summarizeRichArtifact(detail: RichArtifact): RichArtifactSummary {
  const { content: _content, versions: _versions, ...summary } = detail
  return summary
}

interface UseChatArtifactCollabOptions {
  initialDetail: RichArtifact | null
  matchedSummary: RichArtifactSummary | null
  inlineArtifact: Artifact | null
  conversationId?: string
  currentUserId?: string
  device: Device | null
  onBackedSaved?: (saved: RichArtifact) => void
}

/**
 * Shared live collaboration, org sharing, and interactive Comments / `@ai`
 * controller powering EVERY artifact kind directly inside the Chat right panel.
 */
function useChatArtifactCollab({
  initialDetail,
  matchedSummary,
  inlineArtifact,
  conversationId,
  currentUserId,
  device,
  onBackedSaved,
}: UseChatArtifactCollabOptions) {
  const [backedDetail, setBackedDetail] = useState<RichArtifact | null>(initialDetail)
  const [liveContent, setLiveContent] = useState<string | null>(initialDetail?.content ?? null)
  const [connectionState, setConnectionState] =
    useState<ArtifactCollabConnectionState>('disconnected')
  const [peers, setPeers] = useState<LiveArtifactCollabPeer[]>([])
  const [comments, setComments] = useState<ArtifactComment[]>([])
  const [commentsOpen, setCommentsOpen] = useState(false)
  const [pendingAnchor, setPendingAnchor] = useState<CommentAnchorDraft | null>(null)
  const [collabBusy, setCollabBusy] = useState(false)
  const [collabError, setCollabError] = useState('')
  const [shareCopied, setShareCopied] = useState(false)
  const [aiRunning, setAiRunning] = useState(false)
  const [aiBanner, setAiBanner] = useState<LiveAiActivityBanner | null>(null)
  const [undoingAi, setUndoingAi] = useState(false)
  const [highlightSheetRange, setHighlightSheetRange] = useState<{
    startRow: number
    startCol: number
    endRow: number
    endCol: number
  } | null>(null)
  const [highlightAppPinRef, setHighlightAppPinRef] = useState<string | null>(null)
  const [jumpToSlide, setJumpToSlide] = useState<{ index: number; nonce: number } | null>(null)
  const [highlightModel3dAnchor, setHighlightModel3dAnchor] = useState<string | null>(null)
  const [highlightModel3dNonce, setHighlightModel3dNonce] = useState(0)

  const wsRef = useRef<WebSocket | null>(null)
  const docPatchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const collabRevisionRef = useRef<number>(initialDetail?.currentVersion ?? 1)
  const collabClientIdRef = useRef<string>('')
  const promotingRef = useRef<Promise<RichArtifact> | null>(null)
  const backedDetailRef = useRef<RichArtifact | null>(backedDetail)
  backedDetailRef.current = backedDetail
  const onBackedSavedRef = useRef(onBackedSaved)
  onBackedSavedRef.current = onBackedSaved

  // Keep initialDetail (e.g. stored 3D model updates) synced
  useEffect(() => {
    if (!initialDetail) return
    setBackedDetail(initialDetail)
    setLiveContent(initialDetail.content)
    collabRevisionRef.current = Math.max(collabRevisionRef.current, initialDetail.currentVersion)
  }, [initialDetail])

  // Auto-load already-stored RichArtifact backing a message artifact (so Live, Share & Comments light up immediately)
  const matchedId = matchedSummary?.id ?? null
  useEffect(() => {
    if (initialDetail || !matchedId) return
    if (backedDetailRef.current?.id === matchedId) return
    let cancelled = false
    getRichArtifact(matchedId)
      .then((loaded) => {
        if (cancelled) return
        setBackedDetail(loaded)
        setLiveContent(loaded.content)
        collabRevisionRef.current = loaded.currentVersion
        setCollabError('')
      })
      .catch(() => {
        // Non-fatal: user can still promote or view inline content.
      })
    return () => {
      cancelled = true
    }
  }, [initialDetail, matchedId])

  const activeArtifactId = backedDetail?.id ?? null

  // Load inline comments once backed by a stored artifact
  useEffect(() => {
    if (!activeArtifactId) {
      setComments([])
      return
    }
    let cancelled = false
    listArtifactComments(activeArtifactId)
      .then((list) => {
        if (!cancelled) setComments(list)
      })
      .catch(() => {
        // Quiet fallback for read-only / transient errors
      })
    return () => {
      cancelled = true
    }
  }, [activeArtifactId])

  // Connect live WebSocket collaboration room across ALL artifact kinds
  useEffect(() => {
    if (!activeArtifactId || typeof WebSocket === 'undefined') {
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
          socket = new WebSocket(artifactCollabSocketUrl(activeArtifactId))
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
            setLiveContent(frame.content)
            setBackedDetail((prev) =>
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
          if (frame.type === 'ai.edit') {
            if (frame.revision !== undefined) {
              collabRevisionRef.current = Math.max(collabRevisionRef.current, frame.revision)
            }
            setAiRunning(frame.status === 'started')
            setAiBanner(bannerFromAiEditFrame(frame))
            return
          }
          if (frame.type === 'permissions') {
            setBackedDetail((prev) => (prev ? { ...prev, orgEditable: frame.orgEditable } : prev))
            return
          }
          if (frame.type === 'cell.updated') {
            collabRevisionRef.current = frame.revision
            setBackedDetail((prev) => {
              if (!prev || prev.kind !== 'sheet') return prev
              const nextCsv = applyCellUpdateToSheetContent(
                prev.content,
                frame.row,
                frame.col,
                frame.value,
              )
              setLiveContent(nextCsv)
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
            setLiveContent(frame.content)
            setBackedDetail((prev) => {
              if (!prev) return prev
              const updated = {
                ...prev,
                content: frame.content,
                currentVersion: Math.max(prev.currentVersion, frame.persistedVersion),
              }
              onBackedSavedRef.current?.(updated)
              return updated
            })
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
            setBackedDetail((prev) => {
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
          if (!openedOnce && (ev.code === 1008 || ev.code === 4401 || ev.code === 4403)) {
            setConnectionState('disconnected')
            return
          }
          attempt += 1
          if (attempt > 6) {
            setConnectionState('disconnected')
            return
          }
          setConnectionState('reconnecting')
          const delay = Math.min(8000, 450 * 2 ** Math.min(attempt - 1, 4))
          reconnectTimer = setTimeout(connect, delay)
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
      const socket = wsRef.current
      wsRef.current = null
      if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
        try {
          socket.close()
        } catch {
          // ignore close errors
        }
      }
    }
  }, [activeArtifactId])

  const sendCollabFrame = useCallback((frame: Record<string, unknown>) => {
    const ws = wsRef.current
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(JSON.stringify(frame))
    } catch {
      // ignore send errors on closing socket
    }
  }, [])

  const ensureBackedArtifact = useCallback(async (): Promise<RichArtifact> => {
    if (backedDetailRef.current) return backedDetailRef.current
    if (promotingRef.current) return promotingRef.current
    if (!inlineArtifact || inlineArtifact.source !== 'message') {
      throw new Error('Only conversation artifacts can be saved for live collaboration and sharing.')
    }
    const payload = buildPromotableArtifactPayload(inlineArtifact)
    if (richArtifactExceedsStorageCaps(payload.kind, payload.content)) {
      throw new Error('This artifact exceeds the storage size limit for sharing and live collaboration.')
    }
    const promise = createRichArtifact({
      kind: payload.kind,
      title: payload.title,
      content: payload.content,
      ...(conversationId ? { conversationId } : {}),
    })
      .then((created) => {
        backedDetailRef.current = created
        setBackedDetail(created)
        setLiveContent(created.content)
        collabRevisionRef.current = created.currentVersion
        onBackedSavedRef.current?.(created)
        return created
      })
      .finally(() => {
        promotingRef.current = null
      })
    promotingRef.current = promise
    return promise
  }, [inlineArtifact, conversationId])

  const isCreator = !backedDetail || !currentUserId || !backedDetail.createdBy || backedDetail.createdBy === currentUserId
  const canEdit = isCreator || Boolean(backedDetail?.orgEditable)
  const remotePeers = useMemo(
    () => peers.filter((p) => p.clientId !== collabClientIdRef.current),
    [peers],
  )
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

  async function handleToggleOrgEditable(next: boolean) {
    if (!isCreator || collabBusy) return
    setCollabBusy(true)
    setCollabError('')
    try {
      const target = await ensureBackedArtifact()
      const updated = await updateRichArtifact(target.id, { orgEditable: next })
      setBackedDetail((prev) =>
        prev
          ? { ...prev, orgEditable: Boolean(updated.orgEditable), updatedAt: updated.updatedAt }
          : prev,
      )
    } catch (err) {
      setCollabError(errorMessage(err))
    } finally {
      setCollabBusy(false)
    }
  }

  async function handlePublishOrgLink(rotate = false) {
    if (collabBusy) return
    setCollabBusy(true)
    setCollabError('')
    try {
      const target = await ensureBackedArtifact()
      const link = await publishRichArtifact(target.id, rotate ? { rotate: true } : undefined)
      setBackedDetail((prev) =>
        prev
          ? {
              ...prev,
              orgShareToken: link.orgShareToken,
              orgSharedAt: link.orgSharedAt,
              orgShareExpiresAt: link.orgShareExpiresAt,
            }
          : prev,
      )
      const fullUrl =
        typeof window !== 'undefined'
          ? `${window.location.origin}${link.url}`
          : link.url
      try {
        await navigator.clipboard.writeText(fullUrl)
        setShareCopied(true)
        setTimeout(() => setShareCopied(false), 2500)
      } catch {
        setCollabError(`Share link: ${fullUrl}`)
      }
    } catch (err) {
      setCollabError(errorMessage(err))
    } finally {
      setCollabBusy(false)
    }
  }

  async function handleCopyOrgLink() {
    if (!backedDetail?.orgShareToken || typeof window === 'undefined') return
    const fullUrl = buildOrgArtifactShareUrl(window.location.origin, backedDetail.orgShareToken)
    try {
      await navigator.clipboard.writeText(fullUrl)
      setShareCopied(true)
      setTimeout(() => setShareCopied(false), 2500)
    } catch {
      setCollabError(`Share link: ${fullUrl}`)
    }
  }

  async function handleUnpublishOrgLink() {
    if (!backedDetail || collabBusy) return
    setCollabBusy(true)
    setCollabError('')
    try {
      await unpublishRichArtifact(backedDetail.id)
      setBackedDetail((prev) => {
        if (!prev) return prev
        const next = { ...prev }
        delete next.orgShareToken
        delete next.orgSharedAt
        delete next.orgShareExpiresAt
        return next
      })
    } catch (err) {
      setCollabError(errorMessage(err))
    } finally {
      setCollabBusy(false)
    }
  }

  async function handleToggleComments() {
    if (commentsOpen) {
      setCommentsOpen(false)
      return
    }
    setCollabError('')
    if (!backedDetailRef.current) {
      setCollabBusy(true)
      try {
        await ensureBackedArtifact()
      } catch (err) {
        setCollabError(errorMessage(err))
        setCollabBusy(false)
        return
      }
      setCollabBusy(false)
    }
    setCommentsOpen(true)
  }

  async function handleRequestAnchorComment(anchor: CommentAnchorDraft) {
    setPendingAnchor(anchor)
    setCollabError('')
    if (!backedDetailRef.current) {
      setCollabBusy(true)
      try {
        await ensureBackedArtifact()
      } catch (err) {
        setCollabError(errorMessage(err))
        setCollabBusy(false)
        return
      }
      setCollabBusy(false)
    }
    setCommentsOpen(true)
  }

  async function handleRunLiveAiEdit(instruction: string, mode: LiveAiEditMode) {
    if (!canEdit || aiRunning) return
    setCollabError('')

    let target: RichArtifact
    try {
      target = await ensureBackedArtifact()
    } catch (err) {
      setCollabError(errorMessage(err))
      return
    }

    if (mode === 'suggest') {
      setAiRunning(true)
      setAiBanner({
        id: `ai-suggest-${Date.now()}`,
        status: 'started',
        label: 'AI',
        activity: 'Drafting reviewable diff…',
      })
      try {
        const created = await createArtifactComment(target.id, {
          anchorKind: pendingAnchor?.anchorKind ?? 'general',
          anchorRef: pendingAnchor?.anchorRef,
          anchorQuote: pendingAnchor?.anchorQuote,
          body: instruction.includes('@ai') ? instruction : `@ai ${instruction}`,
        })
        setComments((prev) => (prev.some((c) => c.id === created.id) ? prev : [...prev, created]))
        setPendingAnchor(null)
        setCommentsOpen(true)
        const result = await askAiOnArtifactCommentWithMode(target.id, created.id, {
          ...(device?.id ? { deviceId: device.id } : {}),
          mode: 'suggest',
        })
        setComments((prev) =>
          prev.map((c) => (c.id === result.comment.id ? result.comment : c)),
        )
        setAiBanner({
          id: `ai-proposed-${created.id}`,
          status: 'applied',
          label: 'AI proposal ready',
          summary: result.comment.aiSummary || 'Review and apply the diff in Comments.',
          checkpointVersion: null,
        })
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
      const res = await requestArtifactAiLiveEdit(target.id, {
        instruction,
        baseRevision: collabRevisionRef.current,
        anchorKind: pendingAnchor?.anchorKind,
        anchorRef: pendingAnchor?.anchorRef,
        anchorQuote: pendingAnchor?.anchorQuote,
        ...(device?.id ? { deviceId: device.id } : {}),
      })
      collabRevisionRef.current = Math.max(collabRevisionRef.current, res.revision)
      if (res.artifact) {
        setBackedDetail(res.artifact)
        setLiveContent(res.artifact.content)
        onBackedSavedRef.current?.(res.artifact)
      } else if (res.applied && res.content) {
        setLiveContent(res.content)
        setBackedDetail((prev) => {
          if (!prev) return prev
          const updated = {
            ...prev,
            content: res.content,
            currentVersion: Math.max(prev.currentVersion, res.appliedVersion ?? prev.currentVersion),
          }
          onBackedSavedRef.current?.(updated)
          return updated
        })
      }
      setAiBanner({
        id: `ai-done-${res.revision}-${Date.now()}`,
        status: res.conflict ? 'conflict' : 'applied',
        label: 'AI',
        summary:
          res.summary ||
          (res.conflict ? 'Concurrent conflict — review edits' : 'AI applied live changes'),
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
    const target = backedDetailRef.current
    if (!target || !canEdit || undoingAi) return
    const safeVersion = Number.parseInt(String(checkpointVersion), 10)
    if (!Number.isSafeInteger(safeVersion) || safeVersion < 1 || safeVersion > 1_000_000) return
    setUndoingAi(true)
    setCollabError('')
    try {
      const checkpoint = await getRichArtifactVersion(target.id, safeVersion)
      const restored = await addRichArtifactVersion(
        target.id,
        checkpoint.content,
        target.currentVersion,
      )
      setBackedDetail(restored)
      setLiveContent(restored.content)
      collabRevisionRef.current = Math.max(collabRevisionRef.current, restored.currentVersion)
      onBackedSavedRef.current?.(restored)
      setAiBanner({
        id: `ai-undo-${restored.currentVersion}`,
        status: 'applied',
        label: 'Undo complete',
        summary: `Restored checkpoint v${safeVersion} as v${restored.currentVersion}`,
        checkpointVersion: null,
        appliedVersion: restored.currentVersion,
      })
    } catch (err) {
      setCollabError(errorMessage(err))
    } finally {
      setUndoingAi(false)
    }
  }

  const handleCursorChange = useCallback(
    (cursor: LiveArtifactPresenceCursor | null) => {
      if (connectionState !== 'connected') return
      sendCollabFrame({ type: 'presence', cursor })
    },
    [connectionState, sendCollabFrame],
  )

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

  async function handleSaveSheet(nextCsv: string) {
    const target = await ensureBackedArtifact()
    const updated = await addRichArtifactVersion(target.id, nextCsv, target.currentVersion)
    setBackedDetail(updated)
    setLiveContent(updated.content)
    collabRevisionRef.current = Math.max(collabRevisionRef.current, updated.currentVersion)
    onBackedSavedRef.current?.(updated)
  }

  async function handleSaveSlides(nextMarkdown: string) {
    const target = await ensureBackedArtifact()
    const updated = await addRichArtifactVersion(target.id, nextMarkdown, target.currentVersion)
    setBackedDetail(updated)
    setLiveContent(updated.content)
    collabRevisionRef.current = Math.max(collabRevisionRef.current, updated.currentVersion)
    onBackedSavedRef.current?.(updated)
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
    if (docPatchTimerRef.current) {
      clearTimeout(docPatchTimerRef.current)
      docPatchTimerRef.current = null
    }
    const target = await ensureBackedArtifact()
    const updated = await addRichArtifactVersion(target.id, nextMarkdown, target.currentVersion)
    setBackedDetail(updated)
    setLiveContent(updated.content)
    collabRevisionRef.current = Math.max(collabRevisionRef.current, updated.currentVersion)
    onBackedSavedRef.current?.(updated)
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

  return {
    backedDetail,
    liveContent,
    connectionState,
    peers,
    remotePeers,
    comments,
    setComments,
    commentsOpen,
    setCommentsOpen,
    openCommentsCount,
    rootCommentsCount,
    pendingAnchor,
    setPendingAnchor,
    collabBusy,
    collabError,
    shareCopied,
    aiRunning,
    aiBanner,
    setAiBanner,
    undoingAi,
    isCreator,
    canEdit,
    externalAppPins,
    highlightSheetRange,
    highlightAppPinRef,
    jumpToSlide,
    highlightModel3dAnchor,
    highlightModel3dNonce,
    collabRevisionRef,
    setBackedDetail,
    setLiveContent,
    ensureBackedArtifact,
    handleToggleOrgEditable,
    handlePublishOrgLink,
    handleCopyOrgLink,
    handleUnpublishOrgLink,
    handleToggleComments,
    handleRequestAnchorComment,
    handleRunLiveAiEdit,
    handleUndoAiCheckpoint,
    handleCursorChange,
    handleLiveSheetCellEdit,
    handleSaveSheet,
    handleSaveSlides,
    handleLiveDocumentPatch,
    handleSaveDocument,
    handleJumpToAnchor,
  }
}

/** Reusable compact Share-with-org trigger / active share menu rendered directly in Chat Artifacts. */
function ArtifactShareMenu({
  backedDetail,
  isCreator,
  busy,
  copied,
  onPublish,
  onCopy,
  onUnpublish,
}: {
  backedDetail: RichArtifact | null
  isCreator: boolean
  busy: boolean
  copied: boolean
  onPublish: (rotate?: boolean) => Promise<void>
  onCopy: () => Promise<void>
  onUnpublish: () => Promise<void>
}) {
  if (!isCreator) {
    if (backedDetail?.orgShareToken) {
      return (
        <Button variant="ghost" size="sm" onClick={() => void onCopy()}>
          <Icon name={copied ? 'check' : 'users'} size={14} />
          {copied ? 'Link copied' : 'Copy link'}
        </Button>
      )
    }
    return null
  }

  if (backedDetail?.orgShareToken) {
    return (
      <DropdownMenu
        align="end"
        ariaLabel="Workspace share link options"
        trigger={
          <Button variant="tonal" size="sm" disabled={busy}>
            <Icon name={copied ? 'check' : 'users'} size={14} />
            {copied ? 'Link copied' : 'Shared'}
            <Icon name="chevron-down" size={12} />
          </Button>
        }
      >
        <DropdownMenuLabel>
          Shared in workspace
          {backedDetail.orgShareExpiresAt
            ? ` · expires ${new Date(backedDetail.orgShareExpiresAt).toLocaleDateString()}`
            : ''}
        </DropdownMenuLabel>
        <DropdownMenuItem onClick={() => void onCopy()}>
          <Icon name="copy" size={14} />
          Copy share link
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => void onPublish(true)}>
          <Icon name="refresh" size={14} />
          Rotate link
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => void onUnpublish()}>
          <Icon name="x" size={14} />
          Stop sharing
        </DropdownMenuItem>
      </DropdownMenu>
    )
  }

  return (
    <Tooltip content="Share a read-only or co-editable workspace link">
      <Button
        variant="ghost"
        size="sm"
        disabled={busy}
        onClick={() => void onPublish(false)}
      >
        <Icon name={copied ? 'check' : 'users'} size={14} />
        {copied ? 'Link copied' : 'Share'}
      </Button>
    </Tooltip>
  )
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

  // Lookup stored conversation rich artifacts so Share, Live Collab & Office exports light up immediately.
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

  // Changed workspace files (refreshed when a run finishes).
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

  const matchedStoredRich = useMemo(
    () => matchStoredRichArtifact(selected, storedRichItems),
    [selected, storedRichItems],
  )

  const handleBackedSummaryUpsert = useCallback((saved: RichArtifact) => {
    const summary = summarizeRichArtifact(saved)
    setStoredRichItems((prev) => {
      const idx = prev.findIndex((item) => item.id === summary.id)
      if (idx === -1) return [summary, ...prev]
      const copy = [...prev]
      copy[idx] = summary
      return copy
    })
  }, [])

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
  const hasSelectedArtifact = Boolean(selectedId?.startsWith('stored3d:') || selected)
  const showChangedFiles =
    canFiles &&
    shouldShowChangedFilesInArtifactsPane({
      hasSelectedArtifact,
      filesCount: files.length,
      hasFilesError: Boolean(filesError),
    })
  const showArtifactList = shouldShowArtifactListInPane({
    totalArtifactCount,
    showChangedFiles,
  })

  return (
    <aside className="cowork-pane artifacts-pane" aria-label="Artifacts">
      {showArtifactList ? (
        <div className="artifacts-list" role="listbox" aria-label="Artifacts in this conversation">
          {artifacts.length === 0 && stored3dItems.length === 0 ? (
            <div className="cowork-pane-empty">
              <EmptyState
                title="No artifacts yet"
                description="Documents, sheets, slides, interactive apps, SVGs, and 3D models created in this chat appear here with live co-editing and sharing."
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

          {showChangedFiles ? (
            <>
              <div className="artifacts-section">Changed files</div>
              {filesError ? <Banner tone="danger">{filesError}</Banner> : null}
              {files.map((entry) => (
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
              ))}
              {fileLoading ? <p className="empty-hint cowork-pane-empty">Loading file…</p> : null}
            </>
          ) : null}
        </div>
      ) : null}

      {selectedId?.startsWith('stored3d:') ? (
        <Stored3dArtifactView
          key={selectedId}
          selectedId={selectedId}
          stored3dDetail={stored3dDetail}
          stored3dLoading={stored3dLoading}
          stored3dError={stored3dError}
          stored3dRebuilding={stored3dRebuilding}
          stored3dExporting={stored3dExporting}
          currentUserId={currentUserId}
          device={device}
          onOpenFullScreen={onOpenFullScreen}
          onRebuild={handleRebuildStored3d}
          onExportFormat={handleExportStored3d}
          onDownloadManifest={handleDownloadStored3dManifest}
          onDetailUpdated={(updated) => {
            setStored3dDetail(updated)
            onStored3dUpdated?.(updated)
          }}
          onAskAgent={onAskAgent}
        />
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
          conversationId={conversationId}
          currentUserId={currentUserId}
          device={device}
          onBackedSaved={handleBackedSummaryUpsert}
          onSelectVersion={handleSelectMessageArtifact}
          onAskAgent={onAskAgent}
        />
      ) : null}
    </aside>
  )
}

/** Stored 3D model view inside Chat Artifacts pane with full live collab, Share, and pinned Comments. */
function Stored3dArtifactView({
  selectedId,
  stored3dDetail,
  stored3dLoading,
  stored3dError,
  stored3dRebuilding,
  stored3dExporting,
  currentUserId,
  device,
  onOpenFullScreen,
  onRebuild,
  onExportFormat,
  onDownloadManifest,
  onDetailUpdated,
  onAskAgent,
}: {
  selectedId: string
  stored3dDetail: RichArtifact | null
  stored3dLoading: boolean
  stored3dError: string
  stored3dRebuilding: boolean
  stored3dExporting: boolean
  currentUserId?: string
  device: Device | null
  onOpenFullScreen?: (artifactId: string) => void
  onRebuild: (params: Record<string, number>) => Promise<void>
  onExportFormat: (fmt: Model3dExportFormat) => Promise<void>
  onDownloadManifest: () => void
  onDetailUpdated: (updated: RichArtifact) => void
  onAskAgent?: (prompt: string) => void
}) {
  const activeDetail =
    stored3dDetail && selectedId === `stored3d:${stored3dDetail.id}` ? stored3dDetail : null

  const collab = useChatArtifactCollab({
    initialDetail: activeDetail,
    matchedSummary: null,
    inlineArtifact: null,
    currentUserId,
    device,
    onBackedSaved: onDetailUpdated,
  })

  const effectiveDetail = collab.backedDetail ?? activeDetail
  const stored3dExportOptions = useMemo(() => {
    if (!effectiveDetail) return []
    const manifest = parseModel3dManifest(collab.liveContent ?? effectiveDetail.content)
    return manifest ? getAvailableModel3dExports(manifest) : []
  }, [effectiveDetail, collab.liveContent])

  async function handlePrimaryDownload() {
    if (!effectiveDetail) return
    const glbOption = stored3dExportOptions.find((opt) => opt.format === 'glb')
    const preferred = glbOption ?? stored3dExportOptions[0]
    if (preferred) {
      await onExportFormat(preferred.format)
      return
    }
    onDownloadManifest()
  }

  return (
    <div className="artifacts-view">
      {effectiveDetail ? (
        <>
          <div className="artifacts-actions">
            <div className="chat-artifact-title-row">
              <span className="chat-artifact-title-text" title={effectiveDetail.title}>
                {effectiveDetail.title}
              </span>
              <Tag tone="accent">
                {effectiveDetail.versions.length > 1
                  ? `v${effectiveDetail.currentVersion} of ${effectiveDetail.versions.length}`
                  : `v${effectiveDetail.currentVersion}`}
              </Tag>
            </div>
            <div className="artifacts-actions-group">
              <ArtifactShareMenu
                backedDetail={effectiveDetail}
                isCreator={collab.isCreator}
                busy={collab.collabBusy}
                copied={collab.shareCopied}
                onPublish={collab.handlePublishOrgLink}
                onCopy={collab.handleCopyOrgLink}
                onUnpublish={collab.handleUnpublishOrgLink}
              />
              {onOpenFullScreen ? (
                <Button variant="primary" size="sm" onClick={() => onOpenFullScreen(effectiveDetail.id)}>
                  Full screen
                </Button>
              ) : null}
              <Button
                variant="secondary"
                size="sm"
                disabled={stored3dExporting}
                onClick={() => void handlePrimaryDownload()}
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
                    onClick={() => void onExportFormat(opt.format)}
                  >
                    {opt.label}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuItem onClick={onDownloadManifest}>
                  Manifest (.model3d.json)
                </DropdownMenuItem>
              </DropdownMenu>
            </div>
          </div>

          <ArtifactCollabBar
            compact
            isCreator={collab.isCreator}
            orgEditable={Boolean(effectiveDetail.orgEditable)}
            onToggleOrgEditable={collab.handleToggleOrgEditable}
            connectionState={collab.connectionState}
            peers={collab.peers}
            currentUserId={currentUserId}
            commentsCount={collab.rootCommentsCount}
            openCommentsCount={collab.openCommentsCount}
            commentsOpen={collab.commentsOpen}
            onToggleComments={() => void collab.handleToggleComments()}
            busy={collab.collabBusy}
            canEdit={collab.canEdit}
            artifactKind="model3d"
            onRunAiEdit={collab.handleRunLiveAiEdit}
            aiRunning={collab.aiRunning}
            aiBanner={collab.aiBanner}
            undoingAi={collab.undoingAi}
            onUndoAiCheckpoint={collab.handleUndoAiCheckpoint}
            onDismissAiBanner={() => collab.setAiBanner(null)}
          />
        </>
      ) : null}

      {stored3dError ? <Banner tone="danger">{stored3dError}</Banner> : null}
      {collab.collabError ? <Banner tone="danger">{collab.collabError}</Banner> : null}

      {stored3dLoading && !effectiveDetail ? (
        <p className="empty-hint cowork-pane-empty">Loading 3D model…</p>
      ) : effectiveDetail ? (
        <div className="chat-artifact-body">
          <div className="chat-artifact-content">
            <Model3dView
              artifactId={effectiveDetail.id}
              content={collab.liveContent ?? effectiveDetail.content}
              editable={collab.canEdit}
              rebuilding={stored3dRebuilding}
              highlightAnchor={collab.highlightModel3dAnchor}
              highlightAnchorNonce={collab.highlightModel3dNonce}
              onRebuild={collab.canEdit ? onRebuild : undefined}
              onRequestComment={(anchor: Model3dPointAnchor) =>
                void collab.handleRequestAnchorComment({
                  anchorKind: anchor.anchorKind,
                  anchorRef: anchor.anchorRef,
                  anchorQuote: anchor.anchorQuote,
                })
              }
              onExportFormat={(fmt) => void onExportFormat(fmt)}
              onAsk={onAskAgent}
            />
          </div>
          {collab.commentsOpen ? (
            <div className="chat-artifact-comments-wrap">
              <ArtifactCommentsPanel
                artifact={effectiveDetail}
                comments={collab.comments}
                currentUserId={currentUserId}
                canEdit={collab.canEdit}
                isCreator={collab.isCreator}
                devices={device ? [device] : []}
                pendingAnchor={collab.pendingAnchor}
                onClearPendingAnchor={() => collab.setPendingAnchor(null)}
                onCreateComment={async (input) => {
                  const created = await createArtifactComment(effectiveDetail.id, input)
                  collab.setComments((prev) =>
                    prev.some((c) => c.id === created.id) ? prev : [...prev, created],
                  )
                  return created
                }}
                onResolveComment={async (commentId, nextStatus) => {
                  const updated = await updateArtifactComment(effectiveDetail.id, commentId, {
                    status: nextStatus,
                  })
                  collab.setComments((prev) =>
                    prev.map((c) => (c.id === updated.id ? updated : c)),
                  )
                }}
                onDeleteComment={async (commentId) => {
                  await deleteArtifactComment(effectiveDetail.id, commentId)
                  collab.setComments((prev) =>
                    prev.filter((c) => c.id !== commentId && c.parentId !== commentId),
                  )
                }}
                onAskAi={async (commentId, options) => {
                  const result = await askAiOnArtifactCommentWithMode(
                    effectiveDetail.id,
                    commentId,
                    options,
                  )
                  collab.setComments((prev) =>
                    prev.map((c) => (c.id === result.comment.id ? result.comment : c)),
                  )
                }}
                onApplyAi={async (commentId) => {
                  const result = await applyAiArtifactCommentPatch(effectiveDetail.id, commentId)
                  collab.setBackedDetail(result.artifact)
                  collab.setLiveContent(result.artifact.content)
                  onDetailUpdated(result.artifact)
                  if (result.comment) {
                    collab.setComments((prev) =>
                      prev.map((c) => (c.id === result.comment!.id ? result.comment! : c)),
                    )
                  }
                }}
                onDismissAi={async (commentId) => {
                  const updated = await updateArtifactComment(effectiveDetail.id, commentId, {
                    dismissAiProposal: true,
                  })
                  collab.setComments((prev) =>
                    prev.map((c) => (c.id === updated.id ? updated : c)),
                  )
                }}
                onSelectAnchor={collab.handleJumpToAnchor}
                onClose={() => collab.setCommentsOpen(false)}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

interface ArtifactViewProps {
  artifact: Artifact
  versionInfo?: ArtifactVersionInfo
  siblingArtifacts?: readonly Artifact[]
  storedRichArtifact?: RichArtifactSummary | null
  conversationId?: string
  currentUserId?: string
  device: Device | null
  onBackedSaved?: (saved: RichArtifact) => void
  onSelectVersion?: (artifactId: string) => void
  onAskAgent?: (prompt: string) => void
}

/** One artifact rendered by kind with Share, Live Team+AI Collab, Comments/@ai, Preview/Code/Diff, Version Switcher & Office exports. */
function ArtifactView({
  artifact,
  versionInfo,
  siblingArtifacts = [artifact],
  storedRichArtifact = null,
  conversationId,
  currentUserId,
  device,
  onBackedSaved,
  onSelectVersion,
  onAskAgent,
}: ArtifactViewProps) {
  const isPureCode = artifact.kind === 'code'
  const isMessageArtifact = artifact.source === 'message'
  const [viewMode, setViewMode] = useState<ArtifactViewMode>(isPureCode ? 'code' : 'preview')
  const [copied, setCopied] = useState(false)
  const [actionError, setActionError] = useState('')
  const [agentNotice, setAgentNotice] = useState('')
  const [exporting, setExporting] = useState(false)

  const collab = useChatArtifactCollab({
    initialDetail: null,
    matchedSummary: storedRichArtifact,
    inlineArtifact: isMessageArtifact ? artifact : null,
    conversationId,
    currentUserId,
    device,
    onBackedSaved,
  })

  // Live synced content overrides static message text once backed/edited live
  const displayedContent = useMemo(() => {
    if (collab.liveContent === null) return artifact.content
    // For SVG/code promoted wrappers, keep raw SVG/code intact until live content diverges
    if (artifact.kind === 'svg') {
      const idx = collab.liveContent.indexOf('<svg')
      const endIdx = collab.liveContent.lastIndexOf('</svg>')
      if (idx >= 0 && endIdx > idx) {
        return collab.liveContent.slice(idx, endIdx + 6)
      }
    }
    return collab.liveContent
  }, [collab.liveContent, artifact.content, artifact.kind])

  const effectiveArtifact = useMemo(
    () =>
      displayedContent === artifact.content
        ? artifact
        : { ...artifact, content: displayedContent },
    [artifact, displayedContent],
  )

  const downloadMeta = useMemo(
    () => resolveArtifactDownloadMeta(effectiveArtifact),
    [effectiveArtifact],
  )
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
    return computeVersionDiffLines(compareFromArtifact.content, displayedContent)
  }, [viewMode, compareFromArtifact, displayedContent])

  const promotablePayload = useMemo(
    () => (isMessageArtifact ? buildPromotableArtifactPayload(artifact) : null),
    [isMessageArtifact, artifact],
  )
  const tooLargeToSave = Boolean(
    promotablePayload &&
      richArtifactExceedsStorageCaps(promotablePayload.kind, promotablePayload.content),
  )

  async function handleCopy() {
    setActionError('')
    try {
      await navigator.clipboard.writeText(displayedContent)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setActionError('Copy failed — the browser denied clipboard access.')
    }
  }

  function handleDownload() {
    setActionError('')
    downloadArtifactFile(effectiveArtifact)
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
    if (exporting) return
    setExporting(true)
    setActionError('')
    try {
      const target = await collab.ensureBackedArtifact()
      const file = await exportArtifactWithOptions(target.id, format, { theme })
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
      if (collab.backedDetail || isMessageArtifact) {
        const target = await collab.ensureBackedArtifact()
        const file = await exportArtifactWithOptions(target.id, 'xlsx')
        downloadRichArtifactExport(file)
      } else {
        downloadSheetXlsxClient(displayedContent, artifact.title)
      }
    } catch {
      try {
        downloadSheetXlsxClient(displayedContent, artifact.title)
      } catch (fallbackErr: unknown) {
        setActionError(errorMessage(fallbackErr))
      }
    } finally {
      setExporting(false)
    }
  }

  const isDocumentLike = artifact.kind === 'document' || artifact.kind === 'markdown'
  const hasRichExportMenu =
    artifact.kind === 'sheet' ||
    artifact.kind === 'app' ||
    artifact.kind === 'html' ||
    (isMessageArtifact && !tooLargeToSave && (isDocumentLike || artifact.kind === 'slides'))

  const compareFromVersionNumber =
    compareFromArtifact && versionInfo
      ? versionInfo.siblingIds.indexOf(compareFromArtifact.id) + 1
      : null

  const showCollabChrome = isMessageArtifact && !tooLargeToSave
  const backedKind = collab.backedDetail?.kind ?? promotablePayload?.kind

  return (
    <div className="artifacts-view">
      <div className="artifacts-actions">
        <div className="chat-artifact-title-row">
          <span
            className="chat-artifact-title-text"
            title={artifact.filePath ?? artifact.title}
          >
            {artifact.filePath ?? artifact.title}
          </span>
        </div>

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

        <div className="artifacts-actions-group">
          {showCollabChrome ? (
            <ArtifactShareMenu
              backedDetail={collab.backedDetail}
              isCreator={collab.isCreator}
              busy={collab.collabBusy}
              copied={collab.shareCopied}
              onPublish={collab.handlePublishOrgLink}
              onCopy={collab.handleCopyOrgLink}
              onUnpublish={collab.handleUnpublishOrgLink}
            />
          ) : null}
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
              {isDocumentLike ? (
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
              {artifact.kind === 'slides' ? (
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
                    onClick={() => downloadStandaloneAppHtml(displayedContent, artifact.title)}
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

      {showCollabChrome ? (
        <ArtifactCollabBar
          compact
          isCreator={collab.isCreator}
          orgEditable={Boolean(collab.backedDetail?.orgEditable)}
          onToggleOrgEditable={collab.handleToggleOrgEditable}
          connectionState={collab.connectionState}
          peers={collab.peers}
          currentUserId={currentUserId}
          commentsCount={collab.rootCommentsCount}
          openCommentsCount={collab.openCommentsCount}
          commentsOpen={collab.commentsOpen}
          onToggleComments={() => void collab.handleToggleComments()}
          busy={collab.collabBusy}
          canEdit={collab.canEdit}
          artifactKind={backedKind}
          onRunAiEdit={collab.handleRunLiveAiEdit}
          aiRunning={collab.aiRunning}
          aiBanner={collab.aiBanner}
          undoingAi={collab.undoingAi}
          onUndoAiCheckpoint={collab.handleUndoAiCheckpoint}
          onDismissAiBanner={() => collab.setAiBanner(null)}
        />
      ) : null}

      {actionError ? <Banner tone="danger">{actionError}</Banner> : null}
      {collab.collabError ? <Banner tone="danger">{collab.collabError}</Banner> : null}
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

      <div className="chat-artifact-body">
        <div className="chat-artifact-content">
          {viewMode === 'code' ? (
            <pre className="artifacts-code">{displayedContent}</pre>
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
          ) : artifact.kind === 'html' || artifact.kind === 'app' ? (
            <InteractiveAppView
              content={displayedContent}
              title={artifact.title}
              onAskAgent={onAskAgent}
              onRequestComment={
                showCollabChrome
                  ? (anchor: VisualPinAnchor) =>
                      void collab.handleRequestAnchorComment({
                        anchorKind: anchor.anchorKind,
                        anchorRef: anchor.anchorRef,
                        anchorQuote: anchor.anchorQuote,
                      })
                  : undefined
              }
              externalPins={collab.externalAppPins}
              highlightPinRef={collab.highlightAppPinRef}
              remotePeers={collab.remotePeers}
              onCursorChange={collab.handleCursorChange}
            />
          ) : artifact.kind === 'svg' ? (
            <SvgArtifactView
              content={displayedContent}
              title={artifact.title}
              onAskAgent={onAskAgent}
              onRequestComment={
                showCollabChrome
                  ? (anchor: VisualPinAnchor) =>
                      void collab.handleRequestAnchorComment({
                        anchorKind: anchor.anchorKind,
                        anchorRef: anchor.anchorRef,
                        anchorQuote: anchor.anchorQuote,
                      })
                  : undefined
              }
              externalPins={collab.externalAppPins}
              highlightPinRef={collab.highlightAppPinRef}
            />
          ) : isDocumentLike ? (
            <div className="artifacts-markdown">
              <DocumentView
                content={displayedContent}
                editable={showCollabChrome && collab.canEdit}
                compact
                onSave={
                  showCollabChrome && collab.canEdit ? collab.handleSaveDocument : undefined
                }
                onLivePatch={
                  showCollabChrome && collab.canEdit ? collab.handleLiveDocumentPatch : undefined
                }
                onRequestComment={
                  showCollabChrome
                    ? (anchor: DocumentSelectionAnchor) =>
                        void collab.handleRequestAnchorComment({
                          anchorKind: anchor.anchorKind,
                          anchorRef: anchor.anchorRef,
                          anchorQuote: anchor.anchorQuote,
                        })
                    : undefined
                }
                onCursorChange={collab.handleCursorChange}
                remotePeers={collab.remotePeers}
              />
            </div>
          ) : artifact.kind === 'sheet' ? (
            <SheetGrid
              content={displayedContent}
              title={artifact.title}
              editable={showCollabChrome && collab.canEdit}
              onSave={showCollabChrome && collab.canEdit ? collab.handleSaveSheet : undefined}
              onExportXlsx={() => handleExportSheetXlsx()}
              onCellEdit={showCollabChrome && collab.canEdit ? collab.handleLiveSheetCellEdit : undefined}
              onRequestComment={
                showCollabChrome
                  ? (anchor: SheetRangeAnchor) =>
                      void collab.handleRequestAnchorComment({
                        anchorKind: anchor.anchorKind,
                        anchorRef: anchor.anchorRef,
                        anchorQuote: anchor.anchorQuote,
                      })
                  : undefined
              }
              onSelectionChange={collab.handleCursorChange}
              remotePeers={collab.remotePeers}
              highlightRange={collab.highlightSheetRange}
            />
          ) : artifact.kind === 'slides' ? (
            <SlidesView
              content={displayedContent}
              title={artifact.title}
              editable={showCollabChrome && collab.canEdit}
              onSave={showCollabChrome && collab.canEdit ? collab.handleSaveSlides : undefined}
              remotePeers={collab.remotePeers}
              onCursorChange={collab.handleCursorChange}
              onRequestComment={
                showCollabChrome
                  ? (anchor: SlideCommentAnchor) =>
                      void collab.handleRequestAnchorComment({
                        anchorKind: anchor.anchorKind,
                        anchorRef: anchor.anchorRef,
                        anchorQuote: anchor.anchorQuote,
                      })
                  : undefined
              }
              jumpToSlideIndex={collab.jumpToSlide?.index ?? null}
              jumpToSlideNonce={collab.jumpToSlide?.nonce ?? 0}
            />
          ) : artifact.kind === 'model3d' ? (
            <Model3dView content={displayedContent} onAsk={onAskAgent} />
          ) : (
            <pre className="artifacts-code">{displayedContent}</pre>
          )}
        </div>

        {showCollabChrome && collab.commentsOpen && collab.backedDetail ? (
          <div className="chat-artifact-comments-wrap">
            <ArtifactCommentsPanel
              artifact={collab.backedDetail}
              comments={collab.comments}
              currentUserId={currentUserId}
              canEdit={collab.canEdit}
              isCreator={collab.isCreator}
              devices={device ? [device] : []}
              pendingAnchor={collab.pendingAnchor}
              onClearPendingAnchor={() => collab.setPendingAnchor(null)}
              onCreateComment={async (input) => {
                const target = await collab.ensureBackedArtifact()
                const created = await createArtifactComment(target.id, input)
                collab.setComments((prev) =>
                  prev.some((c) => c.id === created.id) ? prev : [...prev, created],
                )
                return created
              }}
              onResolveComment={async (commentId, nextStatus) => {
                const target = collab.backedDetail
                if (!target) return
                const updated = await updateArtifactComment(target.id, commentId, {
                  status: nextStatus,
                })
                collab.setComments((prev) =>
                  prev.map((c) => (c.id === updated.id ? updated : c)),
                )
              }}
              onDeleteComment={async (commentId) => {
                const target = collab.backedDetail
                if (!target) return
                await deleteArtifactComment(target.id, commentId)
                collab.setComments((prev) =>
                  prev.filter((c) => c.id !== commentId && c.parentId !== commentId),
                )
              }}
              onAskAi={async (commentId, options) => {
                const target = collab.backedDetail
                if (!target) return
                const result = await askAiOnArtifactCommentWithMode(target.id, commentId, options)
                collab.setComments((prev) =>
                  prev.map((c) => (c.id === result.comment.id ? result.comment : c)),
                )
                if (result.applied && result.artifact) {
                  collab.setBackedDetail(result.artifact)
                  collab.setLiveContent(result.artifact.content)
                  collab.collabRevisionRef.current = Math.max(
                    collab.collabRevisionRef.current,
                    result.revision ?? result.artifact.currentVersion,
                  )
                  onBackedSaved?.(result.artifact)
                  collab.setAiBanner({
                    id: `comment-ai-${commentId}-${Date.now()}`,
                    status: result.conflict ? 'conflict' : 'applied',
                    label: 'AI',
                    summary: result.comment.aiSummary || 'AI applied comment edits live',
                    checkpointVersion: result.checkpointVersion ?? null,
                    appliedVersion: result.appliedVersion ?? result.artifact.currentVersion,
                  })
                }
              }}
              onApplyAi={async (commentId) => {
                const target = collab.backedDetail
                if (!target) return
                const result = await applyAiArtifactCommentPatch(target.id, commentId)
                collab.setBackedDetail(result.artifact)
                collab.setLiveContent(result.artifact.content)
                collab.collabRevisionRef.current = Math.max(
                  collab.collabRevisionRef.current,
                  result.artifact.currentVersion,
                )
                onBackedSaved?.(result.artifact)
                if (result.comment) {
                  collab.setComments((prev) =>
                    prev.map((c) => (c.id === result.comment!.id ? result.comment! : c)),
                  )
                }
              }}
              onDismissAi={async (commentId) => {
                const target = collab.backedDetail
                if (!target) return
                const updated = await updateArtifactComment(target.id, commentId, {
                  dismissAiProposal: true,
                })
                collab.setComments((prev) =>
                  prev.map((c) => (c.id === updated.id ? updated : c)),
                )
              }}
              onSelectAnchor={collab.handleJumpToAnchor}
              onClose={() => collab.setCommentsOpen(false)}
            />
          </div>
        ) : null}
      </div>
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
  onRequestComment,
  externalPins = [],
  highlightPinRef = null,
}: {
  content: string
  title: string
  onAskAgent?: (prompt: string) => void
  onRequestComment?: (anchor: VisualPinAnchor) => void
  externalPins?: readonly VisualPinMarker[]
  highlightPinRef?: string | null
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

  const allPins = useMemo(() => {
    const merged: VisualPinMarker[] = []
    let counter = 1
    for (const ext of externalPins) merged.push({ ...ext, number: counter++ })
    for (const local of pins) merged.push({ ...local, number: counter++ })
    return merged
  }, [externalPins, pins])

  useEffect(() => {
    if (!highlightPinRef) return
    const match = allPins.find((p) => p.anchorRef === highlightPinRef)
    if (match) setActivePin(match)
  }, [highlightPinRef, allPins])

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
      number: allPins.length + 1,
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

  function handleSendSvgPinToComments() {
    if (!activePin || !onRequestComment) return
    const anchor = formatVisualPinAnchor({
      xPercent: activePin.xPercent,
      yPercent: activePin.yPercent,
      viewport: activePin.viewport ?? viewport,
      title,
    })
    onRequestComment(anchor)
    setPinMode(false)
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
            {onRequestComment ? (
              <Button variant="secondary" size="sm" onClick={handleSendSvgPinToComments}>
                Add to comments
              </Button>
            ) : null}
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
            {allPins.length > 0 ? (
              <div className="studio-pin-layer" aria-label="SVG visual pins">
                {allPins.map((pin) => {
                  const isSelected = activePin?.id === pin.id || highlightPinRef === pin.anchorRef
                  return (
                    <button
                      key={pin.id}
                      type="button"
                      className={`artifact-pin-badge${isSelected ? ' active' : ''}`}
                      style={{ left: `${pin.xPercent}%`, top: `${pin.yPercent}%` }}
                      aria-label={`Pin ${pin.number} at ${pin.xPercent.toFixed(1)}%, ${pin.yPercent.toFixed(1)}%`}
                      onClick={() => setActivePin(pin)}
                    >
                      {pin.number}
                    </button>
                  )
                })}
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}
