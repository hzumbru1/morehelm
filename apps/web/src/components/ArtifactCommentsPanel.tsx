import { useMemo, useState } from 'react'
import {
  commentMentionsAi,
  type ArtifactComment,
  type ArtifactCommentAnchorKind,
  type Device,
  type RichArtifact,
} from '@morehelm/shared'
import { parseVisualPinAnchor } from '../artifact-studio.js'
import { parseSlideAnchor } from '../chat-artifact-collab.js'
import type { LiveAiEditMode } from '../artifact-collab-client.js'
import '../styles/artifacts-studio.css'
import { computeUnifiedDiff, DiffView } from './DiffView.js'
import { Banner, Button, ButtonGroup, EmptyState, Icon, Select, Tag, Textarea } from '../ui/index.js'

export interface CommentAnchorDraft {
  anchorKind: ArtifactCommentAnchorKind
  anchorRef?: string
  anchorQuote?: string
}

export interface ArtifactCommentsPanelProps {
  artifact: RichArtifact
  comments: ArtifactComment[]
  currentUserId?: string
  canEdit: boolean
  isCreator: boolean
  devices?: Device[]
  pendingAnchor: CommentAnchorDraft | null
  onClearPendingAnchor: () => void
  onCreateComment: (input: {
    anchorKind?: ArtifactCommentAnchorKind
    anchorRef?: string
    anchorQuote?: string
    body: string
    parentId?: string
  }) => Promise<ArtifactComment>
  onResolveComment: (commentId: string, nextStatus: 'open' | 'resolved') => Promise<void>
  onDeleteComment: (commentId: string) => Promise<void>
  onAskAi: (
    commentId: string,
    options: { deviceId?: string; mode?: LiveAiEditMode },
  ) => Promise<void>
  onApplyAi: (commentId: string) => Promise<void>
  onDismissAi: (commentId: string) => Promise<void>
  onSelectAnchor?: (anchorKind: ArtifactCommentAnchorKind, anchorRef?: string) => void
  onClose?: () => void
}

type CommentFilter = 'open' | 'resolved' | 'all'

function anchorLabel(kind: ArtifactCommentAnchorKind, ref?: string): string {
  if (kind === 'document_lines' && ref) return `Lines ${ref}`
  if (kind === 'sheet_range' && ref) return `Cells ${ref}`
  if (kind === 'model3d_point' && ref) return `3D ${ref}`
  const pin = parseVisualPinAnchor(ref)
  if (pin) return `Pin (${pin.xPercent.toFixed(1)}%, ${pin.yPercent.toFixed(1)}%)`
  const slideIdx = parseSlideAnchor(ref)
  if (slideIdx !== null) return `Slide ${slideIdx + 1}`
  return 'General'
}

function formatShortTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return iso
  }
}

/**
 * Anchored inline comment threads + `@ai` targeted patching panel.
 * Supports document line selections (`L10-L15`), sheet cell ranges (`B2:D6`),
 * threaded replies, live AI diff preview via `DiffView`, and 1-click Apply/Dismiss.
 */
export function ArtifactCommentsPanel({
  artifact,
  comments,
  currentUserId,
  canEdit,
  isCreator,
  devices = [],
  pendingAnchor,
  onClearPendingAnchor,
  onCreateComment,
  onResolveComment,
  onDeleteComment,
  onAskAi,
  onApplyAi,
  onDismissAi,
  onSelectAnchor,
  onClose,
}: ArtifactCommentsPanelProps) {
  const [filter, setFilter] = useState<CommentFilter>('open')
  const [draftBody, setDraftBody] = useState('')
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>(() => devices[0]?.id ?? '')
  const [aiMode, setAiMode] = useState<LiveAiEditMode>('suggest')
  const [submitting, setSubmitting] = useState(false)
  const [askingId, setAskingId] = useState<string | null>(null)
  const [applyingId, setApplyingId] = useState<string | null>(null)
  const [replyTargetId, setReplyTargetId] = useState<string | null>(null)
  const [replyBody, setReplyBody] = useState('')
  const [panelError, setPanelError] = useState('')

  const supportsInlineAiPatch = artifact.kind !== 'model3d'

  const effectiveDeviceId =
    selectedDeviceId && devices.some((d) => d.id === selectedDeviceId)
      ? selectedDeviceId
      : (devices[0]?.id ?? '')

  const { roots, repliesByParent, openCount, resolvedCount } = useMemo(() => {
    const rootList: ArtifactComment[] = []
    const replyMap = new Map<string, ArtifactComment[]>()
    for (const c of comments) {
      if (c.parentId) {
        const list = replyMap.get(c.parentId) ?? []
        list.push(c)
        replyMap.set(c.parentId, list)
      } else {
        rootList.push(c)
      }
    }
    const open = rootList.filter((c) => c.status === 'open').length
    const resolved = rootList.length - open
    return {
      roots: rootList,
      repliesByParent: replyMap,
      openCount: open,
      resolvedCount: resolved,
    }
  }, [comments])

  const visibleRoots = useMemo(() => {
    if (filter === 'open') return roots.filter((c) => c.status === 'open')
    if (filter === 'resolved') return roots.filter((c) => c.status === 'resolved')
    return roots
  }, [roots, filter])

  async function handlePost(triggerAiExplicit = false) {
    const trimmed = draftBody.trim()
    if (!trimmed || submitting) return
    setSubmitting(true)
    setPanelError('')
    try {
      const created = await onCreateComment({
        anchorKind: pendingAnchor?.anchorKind ?? 'general',
        anchorRef: pendingAnchor?.anchorRef,
        anchorQuote: pendingAnchor?.anchorQuote,
        body: trimmed,
      })
      setDraftBody('')
      onClearPendingAnchor()
      if (supportsInlineAiPatch && (triggerAiExplicit || commentMentionsAi(trimmed))) {
        setAskingId(created.id)
        try {
          await onAskAi(created.id, {
            ...(effectiveDeviceId ? { deviceId: effectiveDeviceId } : {}),
            mode: canEdit ? aiMode : 'suggest',
          })
        } finally {
          setAskingId(null)
        }
      }
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Failed to post comment')
    } finally {
      setSubmitting(false)
    }
  }

  async function handleReply(parentId: string) {
    const trimmed = replyBody.trim()
    if (!trimmed || submitting) return
    setSubmitting(true)
    setPanelError('')
    try {
      await onCreateComment({ parentId, body: trimmed })
      setReplyBody('')
      setReplyTargetId(null)
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Failed to post reply')
    } finally {
      setSubmitting(false)
    }
  }

  async function handleAskAi(commentId: string) {
    if (askingId) return
    setAskingId(commentId)
    setPanelError('')
    try {
      await onAskAi(commentId, {
        ...(effectiveDeviceId ? { deviceId: effectiveDeviceId } : {}),
        mode: canEdit ? aiMode : 'suggest',
      })
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'AI patch request failed')
    } finally {
      setAskingId(null)
    }
  }

  async function handleApplyAi(commentId: string) {
    if (applyingId) return
    setApplyingId(commentId)
    setPanelError('')
    try {
      await onApplyAi(commentId)
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Failed to apply AI patch')
    } finally {
      setApplyingId(null)
    }
  }

  async function handleDismissAi(commentId: string) {
    setPanelError('')
    try {
      await onDismissAi(commentId)
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Failed to dismiss AI proposal')
    }
  }

  async function handleResolve(commentId: string, nextStatus: 'open' | 'resolved') {
    setPanelError('')
    try {
      await onResolveComment(commentId, nextStatus)
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Failed to update comment status')
    }
  }

  async function handleDelete(commentId: string) {
    setPanelError('')
    try {
      await onDeleteComment(commentId)
    } catch (err) {
      setPanelError(err instanceof Error ? err.message : 'Failed to delete comment')
    }
  }

  return (
    <aside className="artifact-comments-panel" aria-label="Inline comments and AI patching">
      <div className="artifact-comments-head">
        <strong>{supportsInlineAiPatch ? 'Comments & @ai' : 'Comments'}</strong>
        {onClose ? (
          <Button variant="ghost" size="sm" onClick={onClose}>
            Hide
          </Button>
        ) : null}
      </div>

      <div className="artifact-comments-filters" role="group" aria-label="Filter comments">
        <button
          type="button"
          className={`ghost small library-chip${filter === 'open' ? ' active' : ''}`}
          aria-pressed={filter === 'open'}
          onClick={() => setFilter('open')}
        >
          Open ({openCount})
        </button>
        <button
          type="button"
          className={`ghost small library-chip${filter === 'resolved' ? ' active' : ''}`}
          aria-pressed={filter === 'resolved'}
          onClick={() => setFilter('resolved')}
        >
          Resolved ({resolvedCount})
        </button>
        <button
          type="button"
          className={`ghost small library-chip${filter === 'all' ? ' active' : ''}`}
          aria-pressed={filter === 'all'}
          onClick={() => setFilter('all')}
        >
          All ({roots.length})
        </button>
      </div>

      {supportsInlineAiPatch && devices.length > 0 ? (
        <div className="artifact-comments-device">
          <label className="muted small" htmlFor="artifact-ai-device-select">
            @ai device
          </label>
          <Select
            id="artifact-ai-device-select"
            value={effectiveDeviceId}
            onChange={(e) => setSelectedDeviceId(e.target.value)}
            aria-label="Device for @ai targeted patching"
          >
            {devices.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name} ({d.status})
              </option>
            ))}
          </Select>
        </div>
      ) : null}

      {supportsInlineAiPatch && canEdit ? (
        <div className="artifact-comments-ai-mode">
          <span className="muted small">@ai mode</span>
          <div className="studio-segmented" role="group" aria-label="AI comment edit mode">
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
        </div>
      ) : null}

      {panelError ? <Banner tone="danger">{panelError}</Banner> : null}

      <div className="artifact-comment-composer">
        {pendingAnchor ? (
          <div className="artifact-anchor-draft">
            <Tag tone="accent">{anchorLabel(pendingAnchor.anchorKind, pendingAnchor.anchorRef)}</Tag>
            {pendingAnchor.anchorQuote ? (
              <span className="muted small artifact-anchor-quote-inline" title={pendingAnchor.anchorQuote}>
                “{pendingAnchor.anchorQuote.slice(0, 80)}
                {pendingAnchor.anchorQuote.length > 80 ? '…' : ''}”
              </span>
            ) : null}
            <Button variant="ghost" size="sm" onClick={onClearPendingAnchor}>
              Clear
            </Button>
          </div>
        ) : (
          <p className="muted small artifact-anchor-hint">
            {supportsInlineAiPatch ? (
              <>
                Tip: select text in a document, cells in a sheet, or pin a point on a 3D model to
                anchor a comment, or mention <code>@ai</code> for a targeted diff.
              </>
            ) : (
              'Pin a point on the 3D model to anchor a comment. Use Edit with AI or parametric sliders to update 3D geometry.'
            )}
          </p>
        )}

        <Textarea
          rows={2}
          value={draftBody}
          onChange={(e) => setDraftBody(e.target.value)}
          placeholder={
            supportsInlineAiPatch
              ? 'Add a comment or write @ai to propose a targeted edit…'
              : 'Add a pinned comment on this 3D model…'
          }
          aria-label="New comment"
        />

        {!supportsInlineAiPatch && pendingAnchor ? (
          <p className="muted small artifact-anchor-hint">
            Use Edit with AI or parametric sliders to update 3D geometry.
          </p>
        ) : null}

        <ButtonGroup>
          <Button
            variant="primary"
            size="sm"
            disabled={submitting || !draftBody.trim()}
            onClick={() => void handlePost(false)}
          >
            {submitting
              ? 'Posting…'
              : supportsInlineAiPatch && commentMentionsAi(draftBody)
                ? canEdit && aiMode === 'live'
                  ? 'Post & Co-edit live'
                  : 'Post & Ask AI'
                : 'Post comment'}
          </Button>
          {supportsInlineAiPatch && !commentMentionsAi(draftBody) ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={submitting || !draftBody.trim()}
              onClick={() => void handlePost(true)}
            >
              <Icon name="sparkles" size={14} />
              {canEdit && aiMode === 'live' ? 'Co-edit live' : 'Ask AI'}
            </Button>
          ) : null}
        </ButtonGroup>
      </div>

      <div className="artifact-comments-list">
        {visibleRoots.length === 0 ? (
          <EmptyState
            title={filter === 'resolved' ? 'No resolved threads' : 'No comments yet'}
            description={
              filter === 'resolved'
                ? 'Resolved inline threads will appear here.'
                : supportsInlineAiPatch
                  ? 'Select lines in a document, a range in a sheet, or pin a point on a 3D model, then post a comment or @ai patch request.'
                  : 'Pin a point on the 3D model to post a comment. Use Edit with AI or parametric sliders to update 3D geometry.'
            }
            className="compact-empty"
          />
        ) : (
          visibleRoots.map((comment) => {
            const isAuthor = Boolean(currentUserId && comment.authorUserId === currentUserId)
            const canResolve = isAuthor || canEdit
            const canDelete = isAuthor || isCreator
            const canAsk = supportsInlineAiPatch && (isAuthor || canEdit)
            const replies = repliesByParent.get(comment.id) ?? []
            const isAsking = askingId === comment.id
            const isApplying = applyingId === comment.id
            const proposalHunks = comment.aiProposedContent
              ? computeUnifiedDiff(artifact.content, comment.aiProposedContent)
              : null

            return (
              <article key={comment.id} className="artifact-comment-card">
                <div className="artifact-comment-meta">
                  <Tag tone="neutral" className="artifact-collab-avatar">
                    {comment.authorInitials}
                  </Tag>
                  <strong className="small">{comment.authorName}</strong>
                  <span className="muted small">{formatShortTime(comment.createdAt)}</span>
                  <span className="spacer" />
                  <Tag tone={comment.status === 'resolved' ? 'ok' : 'accent'}>
                    {comment.status}
                  </Tag>
                </div>

                {(comment.anchorKind !== 'general' ||
                  Boolean(parseVisualPinAnchor(comment.anchorRef)) ||
                  parseSlideAnchor(comment.anchorRef) !== null) &&
                comment.anchorRef ? (
                  <div className="artifact-comment-anchor-row">
                    <button
                      type="button"
                      className="ghost small artifact-anchor-jump"
                      onClick={() => onSelectAnchor?.(comment.anchorKind, comment.anchorRef)}
                    >
                      {anchorLabel(comment.anchorKind, comment.anchorRef)}
                    </button>
                    {comment.anchorQuote ? (
                      <span className="muted small artifact-anchor-quote-inline">
                        “{comment.anchorQuote.slice(0, 90)}
                        {comment.anchorQuote.length > 90 ? '…' : ''}”
                      </span>
                    ) : null}
                  </div>
                ) : null}

                <p className="artifact-comment-body">{comment.body}</p>

                {comment.aiProposedContent && proposalHunks ? (
                  <div className="artifact-ai-proposal">
                    <div className="artifact-ai-proposal-head">
                      <Tag tone="accent">@ai proposal</Tag>
                      {comment.aiSummary ? (
                        <span className="small">{comment.aiSummary}</span>
                      ) : null}
                    </div>
                    <div className="artifact-ai-diff-scroll">
                      <DiffView hunks={proposalHunks} filePath={artifact.title} />
                    </div>
                    {comment.status === 'resolved' ? (
                      <Tag tone="ok">Applied / resolved</Tag>
                    ) : (
                      <ButtonGroup>
                        {canEdit ? (
                          <Button
                            variant="primary"
                            size="sm"
                            disabled={isApplying}
                            onClick={() => void handleApplyAi(comment.id)}
                          >
                            {isApplying ? 'Applying…' : 'Apply patch'}
                          </Button>
                        ) : (
                          <Tag tone="neutral">Read-only (creator must enable co-editing to apply)</Tag>
                        )}
                        {canResolve ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={isApplying}
                            onClick={() => void handleDismissAi(comment.id)}
                          >
                            Dismiss
                          </Button>
                        ) : null}
                      </ButtonGroup>
                    )}
                  </div>
                ) : null}

                <div className="artifact-comment-actions">
                  {canAsk ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={Boolean(askingId)}
                      onClick={() => void handleAskAi(comment.id)}
                    >
                      {isAsking ? 'Asking AI…' : comment.aiProposedContent ? 'Regenerate AI' : 'Ask AI'}
                    </Button>
                  ) : null}
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setReplyTargetId((prev) => (prev === comment.id ? null : comment.id))
                      setReplyBody('')
                    }}
                  >
                    Reply
                  </Button>
                  {canResolve ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        void handleResolve(
                          comment.id,
                          comment.status === 'resolved' ? 'open' : 'resolved',
                        )
                      }
                    >
                      {comment.status === 'resolved' ? 'Reopen' : 'Resolve'}
                    </Button>
                  ) : null}
                  {canDelete ? (
                    <Button
                      variant="danger"
                      size="sm"
                      onClick={() => void handleDelete(comment.id)}
                    >
                      Delete
                    </Button>
                  ) : null}
                </div>

                {replies.length > 0 ? (
                  <div className="artifact-comment-replies">
                    {replies.map((reply) => {
                      const canDeleteReply =
                        Boolean(currentUserId && reply.authorUserId === currentUserId) || isCreator
                      return (
                        <div key={reply.id} className="artifact-comment-reply">
                          <div className="artifact-comment-meta">
                            <Tag tone="neutral" className="artifact-collab-avatar">
                              {reply.authorInitials}
                            </Tag>
                            <strong className="small">{reply.authorName}</strong>
                            <span className="muted small">{formatShortTime(reply.createdAt)}</span>
                            <span className="spacer" />
                            {canDeleteReply ? (
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => void handleDelete(reply.id)}
                              >
                                Delete
                              </Button>
                            ) : null}
                          </div>
                          <p className="artifact-comment-body">{reply.body}</p>
                        </div>
                      )
                    })}
                  </div>
                ) : null}

                {replyTargetId === comment.id ? (
                  <div className="artifact-comment-reply-form">
                    <Textarea
                      rows={2}
                      value={replyBody}
                      onChange={(e) => setReplyBody(e.target.value)}
                      placeholder="Write a reply…"
                      aria-label="Reply to comment"
                    />
                    <ButtonGroup>
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={submitting || !replyBody.trim()}
                        onClick={() => void handleReply(comment.id)}
                      >
                        Post reply
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setReplyTargetId(null)
                          setReplyBody('')
                        }}
                      >
                        Cancel
                      </Button>
                    </ButtonGroup>
                  </div>
                ) : null}
              </article>
            )
          })
        )}
      </div>
    </aside>
  )
}
