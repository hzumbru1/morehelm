import { useState, type FormEvent } from 'react'
import type { RichArtifactKind } from '@morehelm/shared'
import {
  formatAiPeerActivity,
  formatPeerCursorBadge,
  type LiveAiActivityBanner,
  type LiveAiEditMode,
  type LiveArtifactCollabPeer,
} from '../artifact-collab-client.js'
import '../styles/artifacts-studio.css'
import { Button, Icon, Input, StatusDot, Switch, Tag } from '../ui/index.js'

export type ArtifactCollabConnectionState =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'

export interface ArtifactCollabBarProps {
  isCreator: boolean
  orgEditable: boolean
  onToggleOrgEditable: (next: boolean) => Promise<void>
  connectionState: ArtifactCollabConnectionState
  peers: LiveArtifactCollabPeer[]
  currentUserId?: string
  commentsCount: number
  openCommentsCount: number
  commentsOpen: boolean
  onToggleComments: () => void
  showCommentsButton?: boolean
  busy?: boolean
  /** Whether the active user can trigger live AI co-edits on this artifact. */
  canEdit?: boolean
  artifactKind?: RichArtifactKind
  /** Run a live AI co-edit or review-first proposal from the inline "Work with AI live" bar. */
  onRunAiEdit?: (instruction: string, mode: LiveAiEditMode) => Promise<void>
  aiRunning?: boolean
  /** Live AI co-editing activity / completion banner with optional 1-click Undo. */
  aiBanner?: LiveAiActivityBanner | null
  undoingAi?: boolean
  onUndoAiCheckpoint?: (checkpointVersion: number) => Promise<void>
  onDismissAiBanner?: () => void
  /** Compact stacked layout tailored for narrow right-side Chat panels. */
  compact?: boolean
}

const MAX_VISIBLE_PEERS = 5

function aiPromptPlaceholder(kind?: RichArtifactKind): string {
  if (kind === 'sheet') return 'Ask AI to update cells, add formulas, or create a summary tab…'
  if (kind === 'slides') return 'Ask AI to tighten talking points or add a slide live…'
  if (kind === 'model3d') return 'Ask AI to adjust a dimension, casing wall, or part live…'
  if (kind === 'app') return 'Ask AI to refine the interactive layout or controls live…'
  return 'Ask AI to rewrite a section, tighten prose, or add details live…'
}

/**
 * Live Team + AI collaboration strip rendered across every artifact kind:
 * connection badge, glowing AI virtual peer presence & live activity pill,
 * human collaborator initials with cursor tooltips, inline "Work with AI live"
 * prompt bar (`Live co-edit | Review first`), 1-click Undo checkpoint toast,
 * creator-only workspace co-editing switch, and Comments / @ai toggle.
 */
export function ArtifactCollabBar({
  isCreator,
  orgEditable,
  onToggleOrgEditable,
  connectionState,
  peers,
  currentUserId,
  commentsCount,
  openCommentsCount,
  commentsOpen,
  onToggleComments,
  showCommentsButton = true,
  busy = false,
  canEdit = false,
  artifactKind,
  onRunAiEdit,
  aiRunning = false,
  aiBanner = null,
  undoingAi = false,
  onUndoAiCheckpoint,
  onDismissAiBanner,
  compact = false,
}: ArtifactCollabBarProps) {
  const [aiComposerOpen, setAiComposerOpen] = useState(false)
  const [aiInstruction, setAiInstruction] = useState('')
  const [aiMode, setAiMode] = useState<LiveAiEditMode>('live')

  const aiPeers = peers.filter((peer) => Boolean(peer.isAi))
  const humanPeers = peers.filter((peer) => !peer.isAi)
  const editingHumanCount = humanPeers.filter((p) => p.status === 'editing').length
  const totalHumanCount = humanPeers.length

  const statusTone =
    connectionState === 'connected'
      ? 'ok'
      : connectionState === 'reconnecting' || connectionState === 'connecting'
        ? 'warn'
        : 'neutral'

  const statusLabel =
    connectionState === 'connected'
      ? 'Live'
      : connectionState === 'reconnecting'
        ? 'Reconnecting…'
        : connectionState === 'connecting'
          ? 'Connecting…'
          : 'Offline'

  const presenceSummary =
    aiPeers.length > 0
      ? totalHumanCount > 0
        ? `AI active · ${totalHumanCount} ${totalHumanCount === 1 ? 'member' : 'members'}`
        : 'AI co-editing live'
      : editingHumanCount > 0
        ? `${editingHumanCount} editing`
        : totalHumanCount > 0
          ? `${totalHumanCount} viewing`
          : 'Solo view'

  const visibleHumanPeers = humanPeers.slice(0, MAX_VISIBLE_PEERS)
  const overflowCount = Math.max(0, humanPeers.length - visibleHumanPeers.length)
  const showLiveAiTrigger = Boolean(canEdit && onRunAiEdit)

  async function handleSubmitAiPrompt(event: FormEvent) {
    event.preventDefault()
    const trimmed = aiInstruction.trim()
    if (!trimmed || !onRunAiEdit || aiRunning || busy) return
    setAiInstruction('')
    await onRunAiEdit(trimmed, aiMode)
  }

  const bannerVariantClass =
    aiBanner?.status === 'applied'
      ? 'artifact-collab-ai-banner artifact-collab-ai-banner-applied'
      : aiBanner?.status === 'conflict'
        ? 'artifact-collab-ai-banner artifact-collab-ai-banner-conflict'
        : aiBanner?.status === 'failed'
          ? 'artifact-collab-ai-banner artifact-collab-ai-banner-failed'
          : 'artifact-collab-ai-banner'

  return (
    <div
      className={compact ? 'artifact-collab-bar artifact-collab-bar-compact' : 'artifact-collab-bar'}
      role="region"
      aria-label="Live collaboration status"
    >
      <div className="artifact-collab-presence">
        <Tag tone={statusTone}>{statusLabel}</Tag>
        <span className="muted small artifact-collab-summary">{presenceSummary}</span>

        {aiPeers.length > 0 ? (
          <div className="artifact-collab-ai-peers" aria-label="Active AI co-editors">
            {aiPeers.map((peer) => {
              const activityText = formatAiPeerActivity(peer)
              const cursorBadge = formatPeerCursorBadge(peer.cursor)
              return (
                <span
                  key={peer.clientId}
                  className="artifact-collab-ai-peer"
                  title={`${activityText}${cursorBadge ? ` (${cursorBadge})` : ''}`}
                >
                  <Icon name="sparkles" size={13} />
                  <StatusDot state="working" size="sm" pulse />
                  <span className="artifact-collab-ai-activity">{activityText}</span>
                </span>
              )
            })}
          </div>
        ) : null}

        {visibleHumanPeers.length > 0 ? (
          <div className="artifact-collab-avatars" aria-label="Active collaborators">
            {visibleHumanPeers.map((peer) => {
              const isSelf = Boolean(currentUserId && peer.userId === currentUserId)
              const cursorBadge = formatPeerCursorBadge(peer.cursor)
              const cursorNote = cursorBadge ? ` · ${cursorBadge}` : ''
              return (
                <Tag
                  key={peer.clientId}
                  tone={peer.status === 'editing' ? 'accent' : 'neutral'}
                  className="artifact-collab-avatar"
                  title={`${peer.name}${isSelf ? ' (you)' : ''} — ${peer.status}${cursorNote}`}
                >
                  {peer.initials}
                </Tag>
              )
            })}
            {overflowCount > 0 ? (
              <Tag tone="neutral" className="artifact-collab-avatar">
                +{overflowCount}
              </Tag>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="artifact-collab-controls">
        {showLiveAiTrigger ? (
          <Button
            variant={aiComposerOpen ? 'tonal' : 'secondary'}
            size="sm"
            aria-expanded={aiComposerOpen}
            disabled={busy}
            onClick={() => setAiComposerOpen((prev) => !prev)}
          >
            <Icon name="sparkles" size={14} />
            Work with AI live
          </Button>
        ) : null}

        {isCreator ? (
          <div className="artifact-collab-toggle">
            <Switch
              checked={orgEditable}
              onCheckedChange={(checked) => void onToggleOrgEditable(checked)}
              label="Allow workspace co-editing"
              disabled={busy}
            />
          </div>
        ) : (
          <Tag tone={orgEditable ? 'ok' : 'neutral'}>
            {orgEditable ? 'Workspace co-editing' : 'Read-only'}
          </Tag>
        )}

        {showCommentsButton ? (
          <Button
            variant={commentsOpen ? 'secondary' : 'ghost'}
            size="sm"
            onClick={onToggleComments}
            aria-expanded={commentsOpen}
          >
            Comments{commentsCount > 0 ? ` (${openCommentsCount}/${commentsCount})` : ''}
          </Button>
        ) : null}
      </div>

      {showLiveAiTrigger && aiComposerOpen ? (
        <form
          className="artifact-collab-live-bar"
          onSubmit={(event) => void handleSubmitAiPrompt(event)}
          aria-label="Work with AI live prompt bar"
        >
          <div className="artifact-collab-live-head">
            <span className="artifact-collab-live-label">
              <Icon name="sparkles" size={13} />
              <span>AI co-editor</span>
            </span>
            <div className="studio-segmented" role="group" aria-label="AI co-edit mode">
              <button
                type="button"
                className={`studio-segmented-btn${aiMode === 'live' ? ' active' : ''}`}
                aria-pressed={aiMode === 'live'}
                onClick={() => setAiMode('live')}
              >
                Live co-edit
              </button>
              <button
                type="button"
                className={`studio-segmented-btn${aiMode === 'suggest' ? ' active' : ''}`}
                aria-pressed={aiMode === 'suggest'}
                onClick={() => setAiMode('suggest')}
              >
                Review first
              </button>
            </div>
            <span className="muted small artifact-collab-live-hint">
              {aiMode === 'live'
                ? 'Applies live with automatic checkpoint & 1-click Undo'
                : 'Creates an anchored diff proposal to inspect before applying'}
            </span>
          </div>

          <div className="artifact-collab-live-form">
            <Input
              className="artifact-collab-live-input"
              aria-label="Instruction for live AI co-editor"
              placeholder={aiPromptPlaceholder(artifactKind)}
              value={aiInstruction}
              disabled={aiRunning || busy}
              onChange={(event) => setAiInstruction(event.target.value)}
            />
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={aiRunning || busy || !aiInstruction.trim()}
            >
              {aiRunning ? (
                <>
                  <StatusDot state="working" size="sm" pulse />
                  Editing…
                </>
              ) : (
                <>
                  <Icon name="sparkles" size={14} />
                  {aiMode === 'live' ? 'Co-edit live' : 'Propose diff'}
                </>
              )}
            </Button>
          </div>
        </form>
      ) : null}

      {aiBanner ? (
        <div className={bannerVariantClass} role="status" aria-live="polite">
          <div className="artifact-collab-ai-banner-main">
            <Icon name="sparkles" size={14} />
            {aiBanner.status === 'started' ? (
              <StatusDot state="working" size="sm" pulse />
            ) : null}
            <strong className="small">{aiBanner.label}</strong>
            <span className="small artifact-collab-ai-banner-copy">
              {aiBanner.status === 'started'
                ? aiBanner.activity || 'Co-editing live…'
                : aiBanner.status === 'failed'
                  ? aiBanner.error || 'AI co-edit failed'
                  : aiBanner.summary ||
                    (aiBanner.status === 'conflict'
                      ? 'Concurrent edit conflict — review changes'
                      : 'Applied live edits')}
            </span>
          </div>
          <div className="artifact-collab-ai-banner-actions">
            {aiBanner.checkpointVersion !== null &&
            aiBanner.checkpointVersion !== undefined &&
            onUndoAiCheckpoint &&
            canEdit &&
            aiBanner.status !== 'started' ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={undoingAi || busy}
                onClick={() => void onUndoAiCheckpoint(aiBanner.checkpointVersion!)}
              >
                <Icon name="rewind" size={13} />
                {undoingAi ? 'Undoing…' : 'Undo'}
              </Button>
            ) : null}
            {onDismissAiBanner && aiBanner.status !== 'started' ? (
              <Button variant="ghost" size="sm" onClick={onDismissAiBanner}>
                Dismiss
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}
