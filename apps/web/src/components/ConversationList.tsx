import { useEffect, useState } from 'react'
import type { Conversation, Device, Project } from '@overseeker/shared'
import {
  conversationExportUrl,
  errorMessage,
  listMembers,
  shareConversation,
  unshareConversation,
} from '../api.js'
import type { Member } from '../api.js'
import { formatRelativeTime } from './MissionControl.js'
import {
  Banner,
  Button,
  Dialog,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  EmptyState,
  Tag,
} from '../ui/index.js'

export interface ConversationListProps {
  conversations: Conversation[]
  devices: Device[]
  /** Projects for the per-row badge. */
  projects: Project[]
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
  /** Permanently delete a conversation (creator or org owner/admin, server-enforced). */
  onDelete: (id: string) => Promise<void>
  /** The signed-in user's id, so Delete and Share are only offered where allowed. */
  currentUserId: string
  /** True when the signed-in user is an org owner/admin (may delete others' conversations). */
  canDeleteAny: boolean
}

type PinnableConversation = Conversation & { pinnedAt?: string | null }
type ConversationGroupKey = 'starred' | 'projects' | 'recents'

export function ConversationList({
  conversations,
  devices,
  projects,
  selectedId,
  onSelect,
  archivedView,
  onShowArchivedChange,
  onTogglePin,
  onArchive,
  onRestore,
  onRename,
  onDelete,
  currentUserId,
  canDeleteAny,
}: ConversationListProps) {
  const [confirmDelete, setConfirmDelete] = useState<Conversation | null>(null)
  const [shareTarget, setShareTarget] = useState<Conversation | null>(null)
  const [renameTarget, setRenameTarget] = useState<Conversation | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [actionBusy, setActionBusy] = useState(false)
  const [actionError, setActionError] = useState('')
  const [members, setMembers] = useState<Member[] | null>(null)
  const [shareOverrides, setShareOverrides] = useState<Record<string, string[]>>({})
  const [shareBusy, setShareBusy] = useState(false)
  const [collapsedGroups, setCollapsedGroups] = useState<Record<ConversationGroupKey, boolean>>({
    starred: false,
    projects: false,
    recents: false,
  })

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

  function toggleGroup(key: ConversationGroupKey) {
    setCollapsedGroups((current) => ({ ...current, [key]: !current[key] }))
  }

  function triggerExport(conversationId: string) {
    const anchor = document.createElement('a')
    anchor.href = conversationExportUrl(conversationId)
    anchor.download = ''
    document.body.appendChild(anchor)
    anchor.click()
    document.body.removeChild(anchor)
  }

  function renderConversationRow(conversation: Conversation) {
    const mayDelete = canDeleteAny || conversation.userId === currentUserId
    const isCreator = conversation.userId === currentUserId
    const isPinned = getPinnedAt(conversation) !== null
    const proj = projectName(projects, conversation.projectId)
    const dev = deviceName(devices, conversation.deviceId)
    const sharedCount = (
      shareOverrides[conversation.id] ??
      conversation.sharedWithUserIds ??
      []
    ).length
    const timeLabel = formatRelativeTime(conversation.updatedAt || conversation.createdAt)

    return (
      <li key={conversation.id} className="sidebar-conv-row">
        <button
          type="button"
          className={
            conversation.id === selectedId
              ? 'sidebar-conv-btn selected'
              : 'sidebar-conv-btn'
          }
          onClick={() => onSelect(conversation.id)}
        >
          <span className="sidebar-conv-top">
            {isPinned ? (
              <svg
                className="sidebar-conv-star"
                viewBox="0 0 24 24"
                width="12"
                height="12"
                fill="currentColor"
                role="img"
                aria-label="Starred"
              >
                <path d="M12 2.5l2.92 5.91 6.53.95-4.72 4.6 1.11 6.5L12 17.39 6.16 20.46l1.11-6.5-4.72-4.6 6.53-.95L12 2.5z" />
              </svg>
            ) : null}
            <span className="sidebar-conv-title">{conversation.title}</span>
            {timeLabel ? <span className="sidebar-conv-time">{timeLabel}</span> : null}
          </span>
          <span className="sidebar-conv-sub">
            <span className="sidebar-conv-device">{dev}</span>
            {proj ? <Tag tone="neutral">{proj}</Tag> : null}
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
          </span>
        </button>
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
              onSelect={() => {
                setActionError('')
                setRenameTarget(conversation)
                setRenameDraft(conversation.title)
              }}
            >
              Rename…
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

  const starredConversations = archivedView
    ? []
    : sortStarredConversations(conversations.filter((c) => getPinnedAt(c) !== null))
  const projectConversations = archivedView
    ? []
    : conversations.filter((c) => getPinnedAt(c) === null && Boolean(c.projectId))
  const recentConversations = archivedView
    ? conversations
    : conversations.filter((c) => getPinnedAt(c) === null && !c.projectId)

  const showGroupedSections =
    !archivedView && (starredConversations.length > 0 || projectConversations.length > 0)

  const allGroups: { key: ConversationGroupKey; label: string; items: Conversation[] }[] = [
    { key: 'starred', label: 'Starred', items: starredConversations },
    { key: 'projects', label: 'Projects', items: projectConversations },
    { key: 'recents', label: 'Recents', items: recentConversations },
  ]
  const groups = allGroups.filter((group) => group.items.length > 0)

  return (
    <section className="sidebar-section" aria-label="Conversations">
      <div className="sidebar-section-head">
        <span className="sidebar-section-title">
          {archivedView ? 'Archived' : 'Conversations'}
        </span>
        <button
          type="button"
          className={archivedView ? 'sidebar-filter-btn active' : 'sidebar-filter-btn'}
          aria-pressed={archivedView}
          title={archivedView ? 'Show active conversations' : 'Show archived conversations'}
          onClick={() => onShowArchivedChange(!archivedView)}
        >
          {archivedView ? 'Active' : 'Archived'}
        </button>
      </div>

      {actionError && !shareTarget && !confirmDelete && !renameTarget ? (
        <Banner tone="danger">{actionError}</Banner>
      ) : null}

      {conversations.length === 0 ? (
        <EmptyState
          title={archivedView ? 'No archived chats' : 'No conversations yet'}
          className="compact-empty"
        />
      ) : showGroupedSections ? (
        <div className="sidebar-conv-groups">
          {groups.map((group) => {
            const expanded = !collapsedGroups[group.key]
            return (
              <div key={group.key} className="sidebar-conv-group">
                <button
                  type="button"
                  className="sidebar-conv-group-toggle"
                  aria-expanded={expanded}
                  onClick={() => toggleGroup(group.key)}
                >
                  <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
                  <span className="sidebar-conv-group-title">{group.label}</span>
                  <span className="sidebar-conv-group-count">{group.items.length}</span>
                </button>
                {expanded ? (
                  <ul className="sidebar-conv-list" aria-label={`${group.label} conversations`}>
                    {group.items.map(renderConversationRow)}
                  </ul>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : (
        <ul className="sidebar-conv-list">{conversations.map(renderConversationRow)}</ul>
      )}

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
        <p className="small chat-dialog-copy">
          Its messages, checkpoints, run history, attachments, and queued prompts are permanently
          deleted. Stored artifacts stay in the Artifact Library, and any scheduled task bound to
          this conversation is disabled.
        </p>
      </Dialog>
    </section>
  )
}

function getPinnedAt(conversation: Conversation): string | null {
  const raw = (conversation as PinnableConversation).pinnedAt
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null
}

function timestampScore(iso: string | null | undefined): number {
  if (!iso) return 0
  const parsed = Date.parse(iso)
  return Number.isNaN(parsed) ? 0 : parsed
}

function sortStarredConversations(items: Conversation[]): Conversation[] {
  return [...items].sort((a, b) => {
    const aPin = getPinnedAt(a)
    const bPin = getPinnedAt(b)
    const pinDiff = timestampScore(bPin) - timestampScore(aPin)
    if (pinDiff !== 0) return pinDiff
    if (aPin && bPin && aPin !== bPin) return bPin.localeCompare(aPin)
    return timestampScore(b.updatedAt || b.createdAt) - timestampScore(a.updatedAt || a.createdAt)
  })
}

function deviceName(devices: Device[], deviceId: string): string {
  return devices.find((device) => device.id === deviceId)?.name ?? 'Unknown device'
}

function projectName(projects: Project[], projectId: string | undefined): string | null {
  if (!projectId) return null
  return projects.find((project) => project.id === projectId)?.name ?? null
}
