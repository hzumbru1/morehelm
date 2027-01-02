import { useEffect, useMemo, useState } from 'react'
import type { Conversation } from '@morehelm/shared'
import { errorMessage } from '../api.js'
import {
  canArchiveConversation,
  canDeleteConversation,
  partitionBulkSelection,
} from '../sidebar-chats.js'
import { Banner, Button, ButtonGroup, Dialog, Icon, Input } from '../ui/index.js'

export interface UseConversationBulkOptions {
  conversations: Conversation[]
  filteredConversations: Conversation[]
  archivedView: boolean
  currentUserId: string
  canDeleteAny: boolean
  actionBusy: boolean
  setActionBusy: (busy: boolean) => void
  setActionError: (error: string) => void
  onArchive: (id: string) => Promise<void>
  onDelete: (id: string) => Promise<void>
  onBulkArchive?: (ids: string[]) => Promise<void>
  onBulkDelete?: (ids: string[]) => Promise<void>
}

export function useConversationBulk({
  conversations,
  filteredConversations,
  archivedView,
  currentUserId,
  canDeleteAny,
  actionBusy,
  setActionBusy,
  setActionError,
  onArchive,
  onDelete,
  onBulkArchive,
  onBulkDelete,
}: UseConversationBulkOptions) {
  const [bulkSelectMode, setBulkSelectMode] = useState(false)
  const [bulkSelectedIds, setBulkSelectedIds] = useState<Set<string>>(() => new Set())
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false)

  useEffect(() => {
    setBulkSelectMode(false)
    setBulkSelectedIds(new Set())
    setConfirmBulkDelete(false)
  }, [archivedView])

  useEffect(() => {
    const validIds = new Set(conversations.map((c) => c.id))
    setBulkSelectedIds((prev) => {
      if (prev.size === 0) return prev
      let changed = false
      const next = new Set<string>()
      for (const id of prev) {
        if (validIds.has(id)) next.add(id)
        else changed = true
      }
      return changed ? next : prev
    })
  }, [conversations])

  const hasBulkArchive = Boolean(onBulkArchive || onArchive) && !archivedView
  const hasBulkDelete = Boolean(onBulkDelete || onDelete)
  const canUseBulkMode = (hasBulkArchive || hasBulkDelete) && conversations.length > 0

  const bulkPartition = useMemo(
    () =>
      partitionBulkSelection(
        filteredConversations,
        bulkSelectedIds,
        currentUserId,
        canDeleteAny,
      ),
    [filteredConversations, bulkSelectedIds, currentUserId, canDeleteAny],
  )

  const eligibleVisibleIds = useMemo(
    () =>
      filteredConversations
        .filter(
          (c) =>
            (hasBulkArchive && canArchiveConversation(c, currentUserId)) ||
            (hasBulkDelete && canDeleteConversation(c, currentUserId, canDeleteAny)),
        )
        .map((c) => c.id),
    [filteredConversations, hasBulkArchive, hasBulkDelete, currentUserId, canDeleteAny],
  )

  const allEligibleSelected =
    eligibleVisibleIds.length > 0 &&
    eligibleVisibleIds.every((id) => bulkSelectedIds.has(id))

  function toggleBulkSelect(id: string) {
    setBulkSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleSelectAllVisible() {
    setBulkSelectedIds(allEligibleSelected ? new Set() : new Set(eligibleVisibleIds))
  }

  function exitBulkMode() {
    setBulkSelectMode(false)
    setBulkSelectedIds(new Set())
    setConfirmBulkDelete(false)
  }

  async function runBulkIds(
    ids: string[],
    bulkFn: ((ids: string[]) => Promise<void>) | undefined,
    singleFn: (id: string) => Promise<void>,
  ) {
    if (ids.length === 0 || actionBusy) return
    setActionBusy(true)
    setActionError('')
    try {
      if (bulkFn) {
        await bulkFn(ids)
      } else {
        const succeeded = new Set<string>()
        for (const id of ids) {
          try {
            await singleFn(id)
            succeeded.add(id)
          } catch (err) {
            setBulkSelectedIds((prev) => {
              const next = new Set(prev)
              for (const doneId of succeeded) next.delete(doneId)
              return next
            })
            throw err
          }
        }
      }
      exitBulkMode()
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setActionBusy(false)
    }
  }

  return {
    bulkSelectMode,
    setBulkSelectMode,
    bulkSelectedIds,
    confirmBulkDelete,
    setConfirmBulkDelete,
    hasBulkArchive,
    hasBulkDelete,
    canUseBulkMode,
    bulkPartition,
    eligibleVisibleIds,
    allEligibleSelected,
    toggleBulkSelect,
    toggleSelectAllVisible,
    exitBulkMode,
    handleBulkArchive: () =>
      runBulkIds(
        bulkPartition.archivable.map((c) => c.id),
        onBulkArchive,
        onArchive,
      ),
    handleBulkDelete: () =>
      runBulkIds(
        bulkPartition.deletable.map((c) => c.id),
        onBulkDelete,
        onDelete,
      ),
  }
}

export interface ConversationFilterBarProps {
  query: string
  onQueryChange: (query: string) => void
}

export function ConversationFilterBar({ query, onQueryChange }: ConversationFilterBarProps) {
  return (
    <div className="sidebar-filter-wrap">
      <Icon name="search" size={14} className="sidebar-filter-icon" />
      <Input
        type="text"
        className="sidebar-filter-input"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && query) {
            event.preventDefault()
            onQueryChange('')
          }
        }}
        placeholder="Filter chats by title or device…"
        aria-label="Filter conversations"
      />
      {query ? (
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          className="sidebar-filter-clear"
          onClick={() => onQueryChange('')}
          aria-label="Clear conversation filter"
          title="Clear filter"
        >
          <Icon name="x" size={12} />
        </Button>
      ) : null}
    </div>
  )
}

export interface ConversationBulkBarProps {
  selectedCount: number
  eligibleCount: number
  allEligibleSelected: boolean
  hasBulkArchive: boolean
  hasBulkDelete: boolean
  archivableCount: number
  deletableCount: number
  busy: boolean
  onToggleSelectAll: () => void
  onArchive: () => void
  onRequestDelete: () => void
  onExit: () => void
}

export function ConversationBulkBar({
  selectedCount,
  eligibleCount,
  allEligibleSelected,
  hasBulkArchive,
  hasBulkDelete,
  archivableCount,
  deletableCount,
  busy,
  onToggleSelectAll,
  onArchive,
  onRequestDelete,
  onExit,
}: ConversationBulkBarProps) {
  return (
    <div className="sidebar-bulk-bar" role="toolbar" aria-label="Bulk conversation actions">
      <div className="sidebar-bulk-meta">
        <span className="sidebar-bulk-count">{selectedCount} selected</span>
        {eligibleCount > 0 ? (
          <button
            type="button"
            className="sidebar-filter-btn"
            disabled={busy}
            onClick={onToggleSelectAll}
          >
            {allEligibleSelected ? 'Clear' : 'Select all'}
          </button>
        ) : null}
      </div>
      <ButtonGroup className="sidebar-bulk-actions">
        {hasBulkArchive ? (
          <Button
            variant="secondary"
            size="sm"
            disabled={busy || archivableCount === 0}
            onClick={onArchive}
          >
            Archive
          </Button>
        ) : null}
        {hasBulkDelete ? (
          <Button
            variant="danger"
            size="sm"
            disabled={busy || deletableCount === 0}
            onClick={onRequestDelete}
          >
            Delete
          </Button>
        ) : null}
        <Button variant="ghost" size="sm" disabled={busy} onClick={onExit}>
          Done
        </Button>
      </ButtonGroup>
    </div>
  )
}

export interface ConversationBulkDeleteDialogProps {
  open: boolean
  deletableCount: number
  hasWorktree: boolean
  busy: boolean
  error: string
  onOpenChange: (open: boolean) => void
  onConfirmDelete: () => void
}

export function ConversationBulkDeleteDialog({
  open,
  deletableCount,
  hasWorktree,
  busy,
  error,
  onOpenChange,
  onConfirmDelete,
}: ConversationBulkDeleteDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) onOpenChange(false)
      }}
      dismissible={!busy}
      title={`Delete ${deletableCount} conversation${deletableCount === 1 ? '' : 's'}?`}
      ariaLabel="Confirm bulk conversation deletion"
      size="sm"
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={busy || deletableCount === 0}
            onClick={onConfirmDelete}
          >
            {busy ? 'Deleting…' : `Delete ${deletableCount} permanently`}
          </Button>
        </>
      }
    >
      {error ? <Banner tone="danger">{error}</Banner> : null}
      {hasWorktree ? (
        <p className="muted small">
          Any chat worktrees and branches stay on the computer. To remove them, cancel and use
          Remove worktree inside each chat first.
        </p>
      ) : null}
      <p className="small chat-dialog-copy">
        All messages, checkpoints, run history, attachments, and queued prompts in the selected
        conversations are permanently deleted. Stored artifacts stay in the Artifact Library, and
        any scheduled tasks bound to these conversations are disabled.
      </p>
    </Dialog>
  )
}
