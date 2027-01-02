import type { Conversation } from '@morehelm/shared'
import type { Member } from '../api.js'
import { Banner, Button, Dialog } from '../ui/index.js'
import { isWorktreeFolder } from './ChatWorktree.js'

export interface ConversationDialogsProps {
  renameTarget: Conversation | null
  renameDraft: string
  onRenameDraftChange: (draft: string) => void
  onCloseRename: () => void
  onSaveRename: () => void
  shareTarget: Conversation | null
  members: Member[] | null
  currentUserId: string
  shareOverrides: Record<string, string[]>
  shareBusy: boolean
  onToggleShare: (conversationId: string, userId: string, shared: boolean) => void
  onCloseShare: () => void
  confirmDelete: Conversation | null
  onCloseDelete: () => void
  onConfirmDelete: (id: string) => void
  actionBusy: boolean
  actionError: string
}

export function ConversationDialogs({
  renameTarget,
  renameDraft,
  onRenameDraftChange,
  onCloseRename,
  onSaveRename,
  shareTarget,
  members,
  currentUserId,
  shareOverrides,
  shareBusy,
  onToggleShare,
  onCloseShare,
  confirmDelete,
  onCloseDelete,
  onConfirmDelete,
  actionBusy,
  actionError,
}: ConversationDialogsProps) {
  return (
    <>
      <Dialog
        open={renameTarget !== null}
        onOpenChange={(open) => {
          if (!open && !actionBusy) onCloseRename()
        }}
        dismissible={!actionBusy}
        title="Rename conversation"
        ariaLabel="Rename conversation"
        size="sm"
        footer={
          renameTarget ? (
            <>
              <Button variant="ghost" disabled={actionBusy} onClick={onCloseRename}>
                Cancel
              </Button>
              <Button
                variant="primary"
                disabled={actionBusy || !renameDraft.trim()}
                onClick={onSaveRename}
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
            onSaveRename()
          }}
        >
          <div className="field">
            <label htmlFor="conv-rename-input">Title</label>
            <input
              id="conv-rename-input"
              type="text"
              maxLength={200}
              value={renameDraft}
              onChange={(e) => onRenameDraftChange(e.target.value)}
              autoFocus
            />
          </div>
        </form>
      </Dialog>

      <Dialog
        open={shareTarget !== null}
        onOpenChange={(open) => {
          if (!open) onCloseShare()
        }}
        title={shareTarget ? `Share “${shareTarget.title}”` : 'Share conversation'}
        description="Sharing is view-only: teammates can read this conversation, and continuing it forks a copy onto their own computer."
        ariaLabel="Share conversation"
        size="sm"
        footer={
          <Button variant="primary" onClick={onCloseShare}>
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
                        onChange={() => onToggleShare(shareTarget.id, member.userId, shared)}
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
          if (!open && !actionBusy) onCloseDelete()
        }}
        dismissible={!actionBusy}
        title={confirmDelete ? `Delete “${confirmDelete.title}”?` : 'Delete conversation'}
        ariaLabel="Confirm conversation deletion"
        size="sm"
        footer={
          confirmDelete ? (
            <>
              <Button variant="ghost" disabled={actionBusy} onClick={onCloseDelete}>
                Cancel
              </Button>
              <Button
                variant="danger"
                disabled={actionBusy}
                onClick={() => onConfirmDelete(confirmDelete.id)}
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
