import { useEffect, useMemo, useRef, useState } from 'react'
import type { Conversation, Device, Project } from '@morehelm/shared'
import {
  conversationExportUrl,
  errorMessage,
  getActivity,
  listMembers,
  shareConversation,
  unshareConversation,
} from '../api.js'
import type { Member } from '../api.js'
import { chatStatuses, type ChatStatus } from '../chat-status.js'
import { getPinnedAt, groupSidebarChats } from '../sidebar-chats.js'
import {
  chatStatusToDot,
  conversationBrandKey,
  listDraftChatIds,
  shouldRecedeThreadRow,
} from '../ux-wave2.js'
import { BrandIcon } from './BrandIcon.js'
import { formatRelativeTime } from './MissionControl.js'
import { ProjectsPanel, SidebarSectionToggle } from './Projects.js'
import {
  Banner,
  Button,
  Dialog,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  EmptyState,
  Icon,
  StatusDot,
  Tag,
  Tooltip,
} from '../ui/index.js'
import { isWorktreeFolder } from './ChatWorktree.js'

const STATUS_POLL_MS = 5_000

/** Status per chat from the activity feed; what has been seen is kept in this browser. */
function useChatStatuses(userId: string, viewingId: string | null, refreshKey: number) {
  const [feed, setFeed] = useState<Awaited<ReturnType<typeof getActivity>> | null>(null)
  useEffect(() => {
    let cancelled = false
    const load = () => {
      if (document.hidden) return
      getActivity()
        .then((next) => {
          if (!cancelled) setFeed(next)
        })
        .catch(() => {
          /* the marks are extra; keep the last ones */
        })
    }
    load()
    const timer = window.setInterval(load, STATUS_POLL_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [refreshKey])
  const key = `morehelm.seen.${userId}`
  const result = useMemo(() => {
    if (!feed) return null
    let seen = null
    try {
      seen = JSON.parse(localStorage.getItem(key) ?? 'null') as Record<string, string> | null
    } catch {
      /* unreadable: start as a first visit */
    }
    return chatStatuses(feed, seen, viewingId)
  }, [feed, key, viewingId])
  useEffect(() => {
    if (!result) return
    try {
      localStorage.setItem(key, JSON.stringify(result.seen))
    } catch {
      /* without storage, replies count as unread again after a reload */
    }
  }, [key, result])
  return result?.statuses ?? {}
}

export interface ConversationListProps {
  conversations: Conversation[]
  devices: Device[]
  projects: Project[]
  /** The project whose page is open, or null. */
  activeProjectId: string | null
  onOpenProject: (id: string) => void
  onNewChatInProject?: (projectId: string) => void
  onProjectsChanged: () => void
  onProjectDeleted?: (projectId: string) => void
  selectedId: string | null
  onSelect: (id: string) => void
  /** True when the list shows archived conversations instead of active ones. */
  archivedView: boolean
  onShowArchivedChange: (archived: boolean) => void
  /** Star or unstar a conversation (optional for backwards compatibility). */
  onTogglePin?: (conversation: Conversation, pinned: boolean) => Promise<void> | void
  /** Archive a conversation (creator only — per-user visibility). */
  onArchive: (id: string) => Promise<void>
  /** Restore an archived conversation (creator only). */
  onRestore: (id: string) => Promise<void>
  /** Rename a conversation (creator only). */
  onRename?: (id: string, title: string) => Promise<void>
  /** Open a conversation in a focused standalone pop-out window. */
  onPopOut?: (id: string) => void
  /** Permanently delete a conversation (creator or org owner/admin, server-enforced). */
  onDelete: (id: string) => Promise<void>
  /** The signed-in user's id, so Delete and Share are only offered where allowed. */
  currentUserId: string
  /** True when the signed-in user is an org owner/admin (may delete others' conversations). */
  canDeleteAny: boolean
  /** Changes when a run ends here, to refresh the status marks at once. */
  statusKey?: number
}

export function ConversationList({
  conversations,
  devices,
  projects,
  activeProjectId,
  onOpenProject,
  onNewChatInProject,
  onProjectsChanged,
  onProjectDeleted,
  selectedId,
  onSelect,
  archivedView,
  onShowArchivedChange,
  onTogglePin,
  onArchive,
  onRestore,
  onRename,
  onPopOut,
  onDelete,
  currentUserId,
  canDeleteAny,
  statusKey = 0,
}: ConversationListProps) {
  const statuses = useChatStatuses(currentUserId, selectedId, statusKey)
  const [confirmDelete, setConfirmDelete] = useState<Conversation | null>(null)
  const [shareTarget, setShareTarget] = useState<Conversation | null>(null)
  const [renameTarget, setRenameTarget] = useState<Conversation | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [inlineRenameId, setInlineRenameId] = useState<string | null>(null)
  const [inlineRenameDraft, setInlineRenameDraft] = useState('')
  const inlineCommitGuardRef = useRef(false)
  const [draftChatIds, setDraftChatIds] = useState<Set<string>>(() =>
    listDraftChatIds(currentUserId),
  )
  const [actionBusy, setActionBusy] = useState(false)
  const [actionError, setActionError] = useState('')
  const [members, setMembers] = useState<Member[] | null>(null)
  const [shareOverrides, setShareOverrides] = useState<Record<string, string[]>>({})
  const [shareBusy, setShareBusy] = useState(false)
  const [needsYouOpen, setNeedsYouOpen] = useState(true)
  const [starredOpen, setStarredOpen] = useState(true)
  const [chatsOpen, setChatsOpen] = useState(true)

  useEffect(() => {
    const refreshDrafts = () => setDraftChatIds(listDraftChatIds(currentUserId))
    refreshDrafts()
    window.addEventListener('storage', refreshDrafts)
    window.addEventListener('morehelm:draft-changed', refreshDrafts)
    return () => {
      window.removeEventListener('storage', refreshDrafts)
      window.removeEventListener('morehelm:draft-changed', refreshDrafts)
    }
  }, [currentUserId, selectedId, statusKey])

  useEffect(() => {
    if (shareTarget === null || members !== null) return
    let cancelled = false
    listMembers()
      .then((roster) => {
        if (!cancelled) setMembers(roster)
      })
      .catch(() => {
        if (!cancelled) setMembers([])
      })
    return () => {
      cancelled = true
    }
  }, [shareTarget, members])

  async function toggleShare(conversationId: string, userId: string, shared: boolean) {
    if (shareBusy) return
    setShareBusy(true)
    setActionError('')
    try {
      const result = shared
        ? await unshareConversation(conversationId, userId)
        : await shareConversation(conversationId, userId)
      setShareOverrides((current) => ({ ...current, [conversationId]: result.sharedWithUserIds }))
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setShareBusy(false)
    }
  }

  async function runRowAction(id: string, action: (id: string) => Promise<void>): Promise<void> {
    if (actionBusy) return
    setActionBusy(true)
    setActionError('')
    try {
      await action(id)
      setConfirmDelete(null)
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setActionBusy(false)
    }
  }

  async function handleSaveRename() {
    if (!renameTarget || !onRename || actionBusy) return
    const trimmed = renameDraft.trim()
    if (!trimmed) {
      setActionError('Title cannot be empty')
      return
    }
    setActionBusy(true)
    setActionError('')
    try {
      await onRename(renameTarget.id, trimmed)
      setRenameTarget(null)
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setActionBusy(false)
    }
  }

  async function handleTogglePin(conversation: Conversation, pinned: boolean): Promise<void> {
    if (!onTogglePin || actionBusy) return
    setActionBusy(true)
    setActionError('')
    try {
      await Promise.resolve(onTogglePin(conversation, pinned))
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setActionBusy(false)
    }
  }

  function triggerExport(conversationId: string) {
    const anchor = document.createElement('a')
    anchor.href = conversationExportUrl(conversationId)
    anchor.download = ''
    document.body.appendChild(anchor)
    anchor.click()
    document.body.removeChild(anchor)
  }

  function beginInlineRename(conversation: Conversation) {
    if (!onRename || actionBusy || conversation.userId !== currentUserId) return
    inlineCommitGuardRef.current = false
    setActionError('')
    setInlineRenameId(conversation.id)
    setInlineRenameDraft(conversation.title)
  }

  function cancelInlineRename() {
    inlineCommitGuardRef.current = true
    setInlineRenameId(null)
    setInlineRenameDraft('')
  }

  async function commitInlineRename(conversation: Conversation) {
    if (inlineCommitGuardRef.current || !onRename) return
    inlineCommitGuardRef.current = true
    const trimmed = inlineRenameDraft.trim()
    setInlineRenameId(null)
    if (!trimmed || trimmed === conversation.title) return
    setActionBusy(true)
    setActionError('')
    try {
      await onRename(conversation.id, trimmed)
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setActionBusy(false)
    }
  }

  function renderConversationRow(conversation: Conversation, showProject = true, inNeedsYou = false) {
    const mayDelete = canDeleteAny || conversation.userId === currentUserId
    const isCreator = conversation.userId === currentUserId
    const isPinned = getPinnedAt(conversation) !== null
    const proj = showProject ? projectName(projects, conversation.projectId) : null
    const dev = deviceName(devices, conversation.deviceId)
    const sharedCount = (
      shareOverrides[conversation.id] ??
      conversation.sharedWithUserIds ??
      []
    ).length
    const timeLabel = formatRelativeTime(conversation.updatedAt || conversation.createdAt)
    const status = statuses[conversation.id]
    const statusMeta = status ? chatStatusToDot(status) : null
    const isSelected = conversation.id === selectedId
    const hasDraft = !isSelected && draftChatIds.has(conversation.id)
    const receded = shouldRecedeThreadRow({ selected: isSelected, status, hasDraft })
    const isInlineEditing = inlineRenameId === conversation.id

    const folderShort = conversation.cwd
      ? conversation.cwd.split(/[\\/]/).filter(Boolean).pop() ?? conversation.cwd
      : null
    const tooltipParts = [
      dev,
      proj,
      folderShort ? `folder: ${folderShort}` : null,
      conversation.model ? conversation.model.split('/').pop() : null,
    ].filter(Boolean)
    const tooltipText = tooltipParts.join(' · ')

    const btnClass = [
      'sidebar-conv-btn',
      isSelected ? 'selected' : '',
      receded ? 'receded' : '',
      hasDraft ? 'has-draft' : '',
    ]
      .filter(Boolean)
      .join(' ')

    const rowButton = (
      <button
        type="button"
        className={btnClass}
        onClick={() => onSelect(conversation.id)}
        onDoubleClick={() => {
          if (isCreator && onRename) beginInlineRename(conversation)
        }}
        onKeyDown={(event) => {
          if (event.key === 'F2' && isCreator && onRename) {
            event.preventDefault()
            beginInlineRename(conversation)
          }
        }}
      >
        <span className="sidebar-conv-top">
          {isPinned ? (
            <Icon name="star" size={12} className="sidebar-conv-star" label="Starred" />
          ) : (
            <BrandIcon
              name={conversationBrandKey(conversation)}
              fallback="model"
              size={12}
              className="sidebar-conv-brand"
            />
          )}
          <span className="sidebar-conv-title">{conversation.title}</span>
          {timeLabel ? <span className="sidebar-conv-time">{timeLabel}</span> : null}
        </span>
        <span className="sidebar-conv-sub">
          {inNeedsYou && statusMeta ? (
            <>
              <StatusDot state={statusMeta.state} size="sm" />
              <span className={`sidebar-conv-status-text sidebar-conv-status-${statusMeta.tone}`}>
                {statusMeta.label}
              </span>
              <span className="sidebar-conv-sep" aria-hidden="true">·</span>
              <span className="sidebar-conv-device">{proj ?? dev}</span>
            </>
          ) : (
            <>
              {statusMeta ? (
                <>
                  <StatusDot state={statusMeta.state} size="sm" />
                  <span className={`sidebar-conv-status-text sidebar-conv-status-${statusMeta.tone}`}>
                    {statusMeta.label}
                  </span>
                  <span className="sidebar-conv-sep" aria-hidden="true">·</span>
                </>
              ) : null}
              <span className="sidebar-conv-device">{dev}</span>
              {hasDraft ? (
                <Tag tone="accent" className="sidebar-conv-draft">
                  Draft
                </Tag>
              ) : null}
              {proj && !statusMeta && !hasDraft ? <Tag tone="neutral">{proj}</Tag> : null}
              {conversation.sharedWithMe ? (
                <Tag tone="accent" title="Shared with you — view only; fork to continue">
                  Shared
                </Tag>
              ) : sharedCount > 0 ? (
                <Tag tone="neutral" title="Shared with teammates (view only)">
                  Shared
                </Tag>
              ) : null}
              {conversation.coldArchivedAt ? (
                <Tag
                  tone="neutral"
                  title="Compressed by retention; opening restores everything"
                >
                  Compressed
                </Tag>
              ) : null}
            </>
          )}
        </span>
      </button>
    )

    return (
      <li key={conversation.id} className="sidebar-conv-row">
        {isInlineEditing ? (
          <div className="sidebar-conv-rename-wrap">
            <input
              type="text"
              className="sidebar-conv-rename-input"
              aria-label={`Rename ${conversation.title}`}
              maxLength={200}
              value={inlineRenameDraft}
              autoFocus
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => setInlineRenameDraft(event.target.value)}
              onBlur={() => void commitInlineRename(conversation)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void commitInlineRename(conversation)
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  cancelInlineRename()
                }
              }}
            />
          </div>
        ) : tooltipText ? (
          <Tooltip content={tooltipText} side="right">
            {rowButton}
          </Tooltip>
        ) : (
          rowButton
        )}
        <DropdownMenu
          align="end"
          side="bottom"
          ariaLabel={`Actions for ${conversation.title}`}
          trigger={
            <button
              type="button"
              className="sidebar-conv-more"
              aria-label={`Actions for ${conversation.title}`}
              title="Conversation actions"
            >
              ⋯
            </button>
          }
        >
          {isCreator && onTogglePin && !conversation.archivedAt ? (
            <DropdownMenuItem
              disabled={actionBusy}
              onSelect={() => void handleTogglePin(conversation, !isPinned)}
            >
              {isPinned ? 'Unstar' : 'Star'}
            </DropdownMenuItem>
          ) : null}
          {isCreator && onRename ? (
            <DropdownMenuItem
              disabled={actionBusy}
              onSelect={() => beginInlineRename(conversation)}
            >
              Rename
            </DropdownMenuItem>
          ) : null}
          {isCreator ? (
            <DropdownMenuItem
              disabled={actionBusy}
              onSelect={() => {
                setActionError('')
                setShareTarget(conversation)
              }}
            >
              Share…
            </DropdownMenuItem>
          ) : null}
          {onPopOut && !conversation.ephemeral ? (
            <DropdownMenuItem onSelect={() => onPopOut(conversation.id)}>
              Pop out window
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem onSelect={() => triggerExport(conversation.id)}>
            Export (.md)
          </DropdownMenuItem>
          {isCreator ? (
            conversation.archivedAt ? (
              <DropdownMenuItem
                disabled={actionBusy}
                onSelect={() => void runRowAction(conversation.id, onRestore)}
              >
                Restore
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem
                disabled={actionBusy}
                onSelect={() => void runRowAction(conversation.id, onArchive)}
              >
                Archive
              </DropdownMenuItem>
            )
          ) : null}
          {mayDelete ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                danger
                disabled={actionBusy}
                onSelect={() => {
                  setActionError('')
                  setConfirmDelete(conversation)
                }}
              >
                Delete…
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenu>
      </li>
    )
  }

  const groups = groupSidebarChats(conversations, projects, statuses)
  const needsYouIds = new Set(groups.needsYou.map((c) => c.id))
  const hasWaitingNeedsYou = groups.needsYou.some((c) => statuses[c.id] === 'waiting')
  const listed = archivedView ? conversations : groups.chats
  const selected = conversations.find((c) => c.id === selectedId)

  return (
    <>
      {actionError && !shareTarget && !confirmDelete && !renameTarget ? (
        <Banner tone="danger">{actionError}</Banner>
      ) : null}

      {!archivedView && groups.needsYou.length > 0 ? (
        <section
          className={
            hasWaitingNeedsYou
              ? 'sidebar-section sidebar-needs-you sidebar-needs-you-waiting'
              : 'sidebar-section sidebar-needs-you sidebar-needs-you-failed'
          }
          aria-label="Needs you"
        >
          <div className="sidebar-section-head">
            <SidebarSectionToggle
              title="Needs you"
              count={0}
              open={needsYouOpen}
              onOpenChange={setNeedsYouOpen}
            />
            <Tag
              tone={hasWaitingNeedsYou ? 'warn' : 'danger'}
              className="sidebar-needs-you-badge"
            >
              {groups.needsYou.length}
            </Tag>
          </div>
          {needsYouOpen ? (
            <ul className="sidebar-conv-list">
              {groups.needsYou.map((c) => renderConversationRow(c, true, true))}
            </ul>
          ) : null}
        </section>
      ) : null}

      {!archivedView && groups.starred.length > 0 ? (
        <section className="sidebar-section" aria-label="Starred">
          <div className="sidebar-section-head">
            <SidebarSectionToggle
              title="Starred"
              count={groups.starred.length}
              open={starredOpen}
              onOpenChange={setStarredOpen}
            />
          </div>
          {starredOpen ? (
            <ul className="sidebar-conv-list">
              {groups.starred.map((c) => renderConversationRow(c))}
            </ul>
          ) : null}
        </section>
      ) : null}

      {/* Hidden, not removed, so open projects stay open after a look at the archive. */}
      <div hidden={archivedView}>
        <ProjectsPanel
          projects={projects}
          chatsByProject={groups.byProject}
          statuses={statuses}
          renderChat={(c) => renderConversationRow(c, false)}
          // A chat already visible in Needs you or Starred does not need its project expanded.
          selectedChat={
            selected &&
            !(
              (needsYouOpen && needsYouIds.has(selected.id)) ||
              (starredOpen && getPinnedAt(selected) !== null)
            )
              ? selected
              : undefined
          }
          activeProjectId={activeProjectId}
          onOpenProject={onOpenProject}
          onNewChatInProject={onNewChatInProject}
          onProjectsChanged={onProjectsChanged}
          onProjectDeleted={onProjectDeleted}
        />
      </div>

      <section className="sidebar-section" aria-label={archivedView ? 'Archived chats' : 'Chats'}>
        <div className="sidebar-section-head">
          {archivedView ? (
            <span className="sidebar-section-title">Archived chats</span>
          ) : (
            <SidebarSectionToggle
              title="Chats"
              count={groups.chats.length}
              open={chatsOpen}
              onOpenChange={setChatsOpen}
            />
          )}
          <button
            type="button"
            className="sidebar-filter-btn"
            title={archivedView ? 'Go back to your chats and projects' : 'Show archived chats'}
            onClick={() => onShowArchivedChange(!archivedView)}
          >
            {archivedView ? 'Back to chats' : 'Archived'}
          </button>
        </div>

        {!archivedView && !chatsOpen ? null : listed.length > 0 ? (
          <ul className="sidebar-conv-list">{listed.map((c) => renderConversationRow(c))}</ul>
        ) : conversations.length === 0 ? (
          <EmptyState
            title={archivedView ? 'No archived chats' : 'No chats yet'}
            className="compact-empty"
          />
        ) : (
          <p className="muted small sidebar-empty-note">Chats that are not in a project show here.</p>
        )}
      </section>

      <Dialog
        open={renameTarget !== null}
        onOpenChange={(open) => {
          if (!open && !actionBusy) setRenameTarget(null)
        }}
        title="Rename conversation"
        ariaLabel="Rename conversation"
        size="sm"
        footer={
          renameTarget ? (
            <>
              <Button
                variant="ghost"
                disabled={actionBusy}
                onClick={() => setRenameTarget(null)}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={actionBusy || !renameDraft.trim()}
                onClick={() => void handleSaveRename()}
              >
                {actionBusy ? 'Saving…' : 'Save'}
              </Button>
            </>
          ) : null
        }
      >
        {actionError ? <Banner tone="danger">{actionError}</Banner> : null}
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void handleSaveRename()
          }}
        >
          <div className="field">
            <label htmlFor="conv-rename-input">Title</label>
            <input
              id="conv-rename-input"
              type="text"
              maxLength={200}
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              autoFocus
            />
          </div>
        </form>
      </Dialog>

      <Dialog
        open={shareTarget !== null}
        onOpenChange={(open) => {
          if (!open) setShareTarget(null)
        }}
        title={shareTarget ? `Share “${shareTarget.title}”` : 'Share conversation'}
        description="Sharing is view-only: teammates can read this conversation, and continuing it forks a copy onto their own computer."
        ariaLabel="Share conversation"
        size="sm"
        footer={
          <Button variant="primary" onClick={() => setShareTarget(null)}>
            Done
          </Button>
        }
      >
        {actionError ? <Banner tone="danger">{actionError}</Banner> : null}
        {shareTarget ? (
          members === null ? (
            <p className="muted small">Loading members…</p>
          ) : members.filter((member) => member.userId !== currentUserId).length === 0 ? (
            <p className="muted small">No other workspace members to share with yet.</p>
          ) : (
            <div className="share-checklist">
              {members
                .filter((member) => member.userId !== currentUserId)
                .map((member) => {
                  const sharedIds =
                    shareOverrides[shareTarget.id] ?? shareTarget.sharedWithUserIds ?? []
                  const shared = sharedIds.includes(member.userId)
                  return (
                    <label key={member.userId} className="small share-row">
                      <input
                        type="checkbox"
                        checked={shared}
                        disabled={shareBusy}
                        onChange={() => void toggleShare(shareTarget.id, member.userId, shared)}
                      />{' '}
                      <span>
                        {member.name} ({member.email})
                      </span>
                    </label>
                  )
                })}
            </div>
          )
        ) : null}
      </Dialog>

      <Dialog
        open={confirmDelete !== null}
        onOpenChange={(open) => {
          if (!open && !actionBusy) setConfirmDelete(null)
        }}
        title={confirmDelete ? `Delete “${confirmDelete.title}”?` : 'Delete conversation'}
        ariaLabel="Confirm conversation deletion"
        size="sm"
        footer={
          confirmDelete ? (
            <>
              <Button
                variant="ghost"
                disabled={actionBusy}
                onClick={() => setConfirmDelete(null)}
              >
                Cancel
              </Button>
              <Button
                variant="danger"
                disabled={actionBusy}
                onClick={() => void runRowAction(confirmDelete.id, onDelete)}
              >
                {actionBusy ? 'Deleting…' : 'Delete permanently'}
              </Button>
            </>
          ) : null
        }
      >
        {actionError ? <Banner tone="danger">{actionError}</Banner> : null}
        {isWorktreeFolder(confirmDelete?.cwd) ? (
          <p className="muted small">
            This chat’s worktree and branch stay on the computer. To remove them, cancel and use
            Remove worktree in the chat first.
          </p>
        ) : null}
        <p className="small chat-dialog-copy">
          Its messages, checkpoints, run history, attachments, and queued prompts are permanently
          deleted. Stored artifacts stay in the Artifact Library, and any scheduled task bound to
          this conversation is disabled.
        </p>
      </Dialog>
    </>
  )
}

function deviceName(devices: Device[], deviceId: string): string {
  return devices.find((device) => device.id === deviceId)?.name ?? 'Unknown device'
}

function projectName(projects: Project[], projectId: string | undefined): string | null {
  if (!projectId) return null
  return projects.find((project) => project.id === projectId)?.name ?? null
}
