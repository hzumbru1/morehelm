import { useState } from 'react'
import {
  dedupeSafeTurnFiles,
  summarizeTurnDiff,
  type TurnChangedFile,
} from '../turn-diff-review.js'
import {
  Banner,
  Button,
  ButtonGroup,
  Dialog,
  Icon,
  SectionCard,
  Tag,
} from '../ui/index.js'

export interface TurnDiffReviewBarProps {
  files: readonly TurnChangedFile[]
  busy?: boolean
  error?: string
  onOpenDiff?: (path?: string) => void
  onAcceptAll?: (paths: string[]) => void | Promise<void>
  onRevertFiles?: (paths: string[]) => void | Promise<void>
}

const STATUS_TONE: Record<TurnChangedFile['status'], 'ok' | 'accent' | 'danger' | 'neutral'> = {
  added: 'ok',
  modified: 'accent',
  deleted: 'danger',
  renamed: 'neutral',
}

/**
 * Standalone per-turn inline diff review bar (#207).
 * Shows changed files with + / - counts, Accept, View diff, and confirmed Revert.
 */
export function TurnDiffReviewBar({
  files,
  busy = false,
  error = '',
  onOpenDiff,
  onAcceptAll,
  onRevertFiles,
}: TurnDiffReviewBarProps) {
  const [expanded, setExpanded] = useState(false)
  const [confirmPaths, setConfirmPaths] = useState<string[] | null>(null)
  const [localPending, setLocalPending] = useState(false)
  const [localError, setLocalError] = useState('')

  const safeFiles = dedupeSafeTurnFiles(files)
  const summary = summarizeTurnDiff(safeFiles)
  if (summary.fileCount === 0) return null

  const effectiveBusy = busy || localPending
  const visibleError = localError || error
  const allPaths = safeFiles.map((f) => f.path)
  const fileLabel = summary.fileCount === 1 ? '1 file changed' : `${summary.fileCount} files changed`

  const handleAcceptAll = async () => {
    if (!onAcceptAll || effectiveBusy) return
    setLocalPending(true)
    setLocalError('')
    try {
      await onAcceptAll(allPaths)
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Failed to accept changes')
    } finally {
      setLocalPending(false)
    }
  }

  const confirmRevert = async () => {
    if (!confirmPaths || confirmPaths.length === 0 || !onRevertFiles || effectiveBusy) return
    setLocalPending(true)
    setLocalError('')
    try {
      await onRevertFiles(confirmPaths)
      setConfirmPaths(null)
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Failed to revert changes')
      setConfirmPaths(null)
    } finally {
      setLocalPending(false)
    }
  }

  return (
    <>
      <SectionCard
        title={fileLabel}
        description={`+${summary.totalAdded} / -${summary.totalRemoved} lines across this turn`}
        layer="02"
        actions={
          <ButtonGroup>
            <Button
              size="sm"
              variant="ghost"
              disabled={effectiveBusy}
              onClick={() => setExpanded((prev) => !prev)}
            >
              <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={13} />
              <span>{expanded ? 'Hide files' : 'Show files'}</span>
            </Button>
            {onOpenDiff ? (
              <Button size="sm" variant="secondary" disabled={effectiveBusy} onClick={() => onOpenDiff()}>
                <Icon name="diff" size={13} />
                <span>View diff</span>
              </Button>
            ) : null}
            {onAcceptAll ? (
              <Button
                size="sm"
                variant="primary"
                disabled={effectiveBusy}
                onClick={() => void handleAcceptAll()}
              >
                <Icon name="check" size={13} />
                <span>Accept</span>
              </Button>
            ) : null}
            {onRevertFiles ? (
              <Button
                size="sm"
                variant="danger"
                disabled={effectiveBusy}
                onClick={() => setConfirmPaths(allPaths)}
              >
                <Icon name="refresh" size={13} />
                <span>Revert…</span>
              </Button>
            ) : null}
          </ButtonGroup>
        }
      >
        {visibleError ? <Banner tone="danger">{visibleError}</Banner> : null}
        {expanded ? (
          <div className="stack">
            {safeFiles.map((file) => (
              <div key={file.path} className="ui-list-row">
                <Tag tone={STATUS_TONE[file.status]}>{file.status}</Tag>
                <code>{file.path}</code>
                <span className="muted small">
                  +{file.added} / -{file.removed}
                </span>
                <ButtonGroup>
                  {onOpenDiff ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={effectiveBusy}
                      onClick={() => onOpenDiff(file.path)}
                    >
                      Diff
                    </Button>
                  ) : null}
                  {onRevertFiles ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={effectiveBusy}
                      onClick={() => setConfirmPaths([file.path])}
                    >
                      Revert
                    </Button>
                  ) : null}
                </ButtonGroup>
              </div>
            ))}
          </div>
        ) : null}
      </SectionCard>

      <Dialog
        open={confirmPaths !== null}
        dismissible={!effectiveBusy}
        onOpenChange={(open) => {
          if (!open && !effectiveBusy) setConfirmPaths(null)
        }}
        title="Revert changed files?"
        description={
          confirmPaths && confirmPaths.length === 1
            ? `Discard uncommitted changes to ${confirmPaths[0]}?`
            : `Discard uncommitted changes across ${confirmPaths?.length ?? 0} files from this turn?`
        }
        size="sm"
        footer={
          <ButtonGroup>
            <Button
              size="sm"
              variant="ghost"
              disabled={effectiveBusy}
              onClick={() => setConfirmPaths(null)}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              variant="danger"
              disabled={effectiveBusy}
              onClick={() => void confirmRevert()}
            >
              {effectiveBusy ? 'Reverting…' : 'Revert changes'}
            </Button>
          </ButtonGroup>
        }
      >
        <p className="muted small">
          This restores the selected file(s) to their pre-turn state. Uncommitted edits will be lost.
        </p>
      </Dialog>
    </>
  )
}
