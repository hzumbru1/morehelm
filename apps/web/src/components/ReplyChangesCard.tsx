import { useState } from 'react'
import type { ConversationCheckpoint, ReplyChange, UndoResult } from '@morehelm/shared'
import type { DiffComment } from '../diff-comments.js'
import { errorMessage, listReplyChanges, undoReply } from '../api.js'
import { Banner, Button, ButtonGroup, Dialog, SectionCard, Tag } from '../ui/index.js'
import { computeUnifiedDiff, DiffView } from './DiffView.js'

/** Longest file the review diffs line by line before showing it whole. */
const REVIEW_MAX_LINES = 3000
const OVERFLOW_PATH = '(additional files)'

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

const STATE_NOTE: Partial<Record<ReplyChange['state'], string>> = {
  changed: 'Changed again after this reply.',
  unknown: 'The hub cannot check whether this changed after the reply.',
  same: 'Already as it was before this reply.',
  blocked: 'Cannot be undone.',
}

interface ReplyChangesCardProps {
  checkpoint: ConversationCheckpoint
  /** Only the chat's creator may read the files or restore them. */
  canAct: boolean
  /** A run is live: the hub refuses to restore files under it. */
  running: boolean
  /** Files on the device were restored. */
  onUndone: () => void
  /** Absent when the chat cannot be written to. */
  onComment?: (comment: DiffComment) => void
}

/**
 * The card under a reply that changed files (see docs/checkpoints.md):
 * how much changed, the diff, and an undo for this reply's files only.
 */
export function ReplyChangesCard({ checkpoint, canAct, running, onUndone, onComment }: ReplyChangesCardProps) {
  const [mode, setMode] = useState<'review' | 'undo' | null>(null)
  const [changes, setChanges] = useState<ReplyChange[] | null>(null)
  const [result, setResult] = useState<UndoResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  // The hub's marker for "more files than it records" is not one file, so it is not counted.
  const overflow = checkpoint.files.some((file) => file.path === OVERFLOW_PATH)
  const listed = checkpoint.files.filter(
    (file) => file.path !== OVERFLOW_PATH && (file.changed === true || file.changed === null),
  )
  if (listed.length === 0) return null

  const changed = listed.filter((file) => file.changed === true)
  const unsure = listed.length - changed.length
  const counted = changed.filter((file) => file.added !== undefined)
  const added = counted.reduce((sum, file) => sum + (file.added ?? 0), 0)
  const removed = counted.reduce((sum, file) => sum + (file.removed ?? 0), 0)
  const restorable = listed.filter((file) => file.captured)
  const undone = restorable.length > 0 && restorable.every((file) => file.undone)

  const title =
    changed.length > 0
      ? `${plural(changed.length, 'file')} changed`
      : `${plural(unsure, 'file')} may have changed`
  const undoneCount = restorable.filter((file) => file.undone).length
  const description = [
    overflow ? 'More files changed than the hub records' : '',
    counted.length > 0 ? `+${added} −${removed} lines` : '',
    counted.length < changed.length ? `Lines not counted for ${plural(changed.length - counted.length, 'file')}` : '',
    changed.length > 0 && unsure > 0 ? `${plural(unsure, 'more file')} may have changed` : '',
    !undone && undoneCount > 0 ? `${plural(undoneCount, 'file')} already undone` : '',
    restorable.length === 0
      ? 'No copy from before the reply was saved, so this cannot be undone'
      : restorable.length < listed.length
        ? `${plural(listed.length - restorable.length, 'file')} cannot be undone`
        : '',
  ]
    .filter(Boolean)
    .join(' · ')

  const relative = (path: string) =>
    checkpoint.cwd && path.startsWith(`${checkpoint.cwd}/`) ? path.slice(checkpoint.cwd.length + 1) : path

  async function open(next: 'review' | 'undo') {
    setMode(next)
    setChanges(null)
    setResult(null)
    setError('')
    try {
      setChanges(await listReplyChanges(checkpoint.conversationId, checkpoint.id))
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  async function undo(overwrite: string[]) {
    setBusy(true)
    setError('')
    try {
      setResult(await undoReply(checkpoint.conversationId, checkpoint.id, overwrite))
      onUndone()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  const ready = (changes ?? []).filter((change) => change.state === 'ready')
  const newer = (changes ?? []).filter((change) => change.state === 'changed' || change.state === 'unknown')
  const blocked = (changes ?? []).filter((change) => change.state === 'blocked')
  const close = () => setMode(null)

  const fileList = (title: string, items: { path: string; note?: string }[]) =>
    items.length > 0 ? (
      <>
        <p className="reply-changes-heading">{title}</p>
        <ul className="reply-changes-list">
          {items.map((item) => (
            <li key={item.path}>
              {relative(item.path)}
              {item.note ? <span className="muted small"> — {item.note}</span> : null}
            </li>
          ))}
        </ul>
      </>
    ) : null

  return (
    <SectionCard
      title={title}
      description={description}
      ariaLabel="Files changed by this reply"
      layer="02"
      className="reply-changes"
      actions={
        <>
          {undone ? <Tag tone="neutral">Undone</Tag> : null}
          {canAct ? (
            <ButtonGroup>
              <Button size="sm" onClick={() => void open('review')}>
                Review
              </Button>
              {restorable.length > 0 && !undone ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={running}
                  title={running ? 'Stop the current run first' : undefined}
                  onClick={() => void open('undo')}
                >
                  Undo
                </Button>
              ) : null}
            </ButtonGroup>
          ) : null}
        </>
      }
    >
      <Dialog
        open={mode !== null}
        onOpenChange={(next) => (next || busy ? undefined : close())}
        title={mode === 'undo' ? 'Undo the file changes from this reply?' : 'Changes from this reply'}
        description={mode === 'undo' ? 'Only files are restored. Your messages stay.' : undefined}
        size="lg"
        footer={
          <ButtonGroup>
            <Button variant="ghost" disabled={busy} onClick={close}>
              {mode === 'undo' && !result ? 'Cancel' : 'Close'}
            </Button>
            {mode === 'undo' && changes && !result ? (
              <>
                {ready.length > 0 ? (
                  <Button variant="primary" disabled={busy} onClick={() => void undo([])}>
                    {newer.length > 0 ? 'Undo, keep later changes' : 'Undo'}
                  </Button>
                ) : null}
                {newer.length > 0 ? (
                  <Button variant="danger" disabled={busy} onClick={() => void undo(newer.map((c) => c.path))}>
                    Undo and overwrite later changes
                  </Button>
                ) : null}
              </>
            ) : null}
          </ButtonGroup>
        }
      >
        {error ? <Banner tone="danger">{error}</Banner> : null}
        {!changes && !error ? <p className="empty-hint">Reading the files…</p> : null}
        {result ? (
          <div role="status">
            <p>
              Restored {plural(result.restored.length, 'file')} and removed{' '}
              {plural(result.deleted.length, 'new file')}.
            </p>
            {fileList(
              'Not restored',
              result.notRestored.map((miss) => ({ path: miss.path, note: miss.reason })),
            )}
          </div>
        ) : mode === 'undo' && changes ? (
          <>
            {newer.length > 0 ? (
              <Banner tone="warn">
                Some files changed after this reply, or could not be checked. Overwriting them loses that
                newer work.
              </Banner>
            ) : null}
            {ready.length + newer.length === 0 ? <p>There is nothing left to restore.</p> : null}
            {fileList(
              'Will be put back',
              ready.map((c) => ({ path: c.path, note: c.before === null ? 'new file, will be deleted' : undefined })),
            )}
            {fileList(
              'Changed after this reply',
              newer.map((c) => ({
                path: c.path,
                note:
                  [c.reason, c.before === null ? 'Overwriting deletes it.' : ''].filter(Boolean).join(' ') ||
                  undefined,
              })),
            )}
            {fileList('Cannot be undone', blocked.map((c) => ({ path: c.path, note: c.reason })))}
          </>
        ) : changes ? (
          changes.map((change) => {
            const { before, after } = change
            const diffable = before !== undefined && after !== undefined
            const hunks = diffable ? computeUnifiedDiff(before ?? '', after ?? '', REVIEW_MAX_LINES) : []
            return (
              <div key={change.path} className="diff-preview">
                <div className="diff-path">{relative(change.path)}</div>
                {STATE_NOTE[change.state] ? (
                  <p className="muted small">
                    {STATE_NOTE[change.state]}
                    {(change.state === 'blocked' || change.state === 'unknown') && change.reason ? ` ${change.reason}` : ''}
                  </p>
                ) : null}
                {!diffable ? (
                  <p className="muted small">No diff: the content was not saved.</p>
                ) : hunks.length === 0 ? (
                  <p className="muted small">
                    {before === null ? 'New empty file.' : after === null ? 'Empty file deleted.' : 'Only line endings differ.'}
                  </p>
                ) : (
                  <DiffView hunks={hunks} filePath={relative(change.path)} onComment={onComment} />
                )}
              </div>
            )
          })
        ) : null}
      </Dialog>
    </SectionCard>
  )
}
