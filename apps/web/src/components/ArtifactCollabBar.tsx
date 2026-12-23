import type { ArtifactCollabPeer } from '@overseeker/shared'
import { Button, Switch, Tag } from '../ui/index.js'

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
  peers: ArtifactCollabPeer[]
  currentUserId?: string
  commentsCount: number
  openCommentsCount: number
  commentsOpen: boolean
  onToggleComments: () => void
  showCommentsButton?: boolean
  busy?: boolean
}

const MAX_VISIBLE_PEERS = 5

/**
 * Live collaboration presence & workspace co-editing strip rendered inside
 * ArtifactDetail: connection status, live collaborator count ("2 editing"),
 * collaborator initials badges, creator-only "Allow workspace co-editing"
 * switch, and Comments / @ai panel toggle.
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
}: ArtifactCollabBarProps) {
  const editingCount = peers.filter((p) => p.status === 'editing').length
  const totalCount = peers.length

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
    editingCount > 0
      ? `${editingCount} editing`
      : totalCount > 0
        ? `${totalCount} viewing`
        : 'Solo view'

  const visiblePeers = peers.slice(0, MAX_VISIBLE_PEERS)
  const overflowCount = Math.max(0, peers.length - visiblePeers.length)

  return (
    <div className="artifact-collab-bar" role="region" aria-label="Live collaboration status">
      <div className="artifact-collab-presence">
        <Tag tone={statusTone}>{statusLabel}</Tag>
        <span className="muted small artifact-collab-summary">{presenceSummary}</span>
        {visiblePeers.length > 0 ? (
          <div className="artifact-collab-avatars" aria-label="Active collaborators">
            {visiblePeers.map((peer) => {
              const isSelf = Boolean(currentUserId && peer.userId === currentUserId)
              const cursorNote =
                peer.cursor?.kind === 'sheet' && peer.cursor.ref
                  ? ` · ${peer.cursor.ref}`
                  : peer.cursor?.kind === 'document'
                    ? ` · L${peer.cursor.startLine}${peer.cursor.endLine !== peer.cursor.startLine ? `–L${peer.cursor.endLine}` : ''}`
                    : ''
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
    </div>
  )
}
