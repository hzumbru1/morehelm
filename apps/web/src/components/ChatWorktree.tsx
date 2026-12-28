import { useEffect, useState } from 'react'
import type { Conversation } from '@morehelm/shared'
import { createWorktree, errorMessage, getDeviceGitStatus, removeWorktree } from '../api.js'
import { Button, Dialog, Tag } from '../ui/index.js'
import { queueWorktreeSetup } from './ProjectCommands.js'

export const isWorktreeFolder = (cwd: string | null | undefined): boolean =>
  /[\\/]\.worktrees[\\/]morehelm-/.test(cwd ?? '')

/** The branch `cwd` is on; null when it is not a repository or cannot be asked. */
export function useGitBranch(deviceId: string | undefined, cwd: string, refresh?: unknown): string | null {
  const [found, setFound] = useState<{ key: string; branch: string } | null>(null)
  const key = `${deviceId}\0${cwd}`
  useEffect(() => {
    if (!deviceId || !cwd) return
    let live = true
    getDeviceGitStatus(deviceId, cwd).then(
      (status) => live && setFound(status.isRepo ? { key, branch: status.branch || 'HEAD' } : null),
      () => live && setFound(null),
    )
    return () => {
      live = false
    }
  }, [deviceId, cwd, key, refresh])
  return found?.key === key ? found.branch : null
}

/** The chat's branch in the top bar, with its own worktree made or removed. */
export function ChatWorktree({
  conversation,
  running,
  onCwdChanged,
  onError,
}: {
  conversation: Conversation
  running: boolean
  onCwdChanged?: (cwd: string | null) => void
  onError: (message: string) => void
}) {
  const [busy, setBusy] = useState(false)
  const [ignored, setIgnored] = useState('')
  const branch = useGitBranch(
    conversation.ephemeral || conversation.sharedWithMe ? undefined : conversation.deviceId,
    conversation.cwd ?? '',
    running,
  )
  if (!branch) return null
  const own = isWorktreeFolder(conversation.cwd)

  async function act(work: () => Promise<void>) {
    setBusy(true)
    onError('')
    try {
      await work()
    } catch (err) {
      const message = errorMessage(err)
      // Ignored files are the one loss the person may accept.
      if (message.includes('ignored files would be deleted')) setIgnored(message)
      else onError(message)
    } finally {
      setBusy(false)
    }
  }

  const remove = (discardIgnored: boolean) =>
    act(async () => {
      const result = await removeWorktree(conversation.id, discardIgnored)
      setIgnored('')
      onCwdChanged?.(result.conversation.cwd ?? null)
      if (result.keptBranch) {
        onError(`Worktree removed. Branch ${result.keptBranch} is kept because it has commits that are not merged.`)
      }
    })

  return (
    <>
      <span className="chat-branch" title={`Branch ${branch}`}>
        <Tag tone="neutral">
          {branch.startsWith('morehelm/') ? (
            <>
              <span className="chat-branch-prefix">morehelm/</span>
              {branch.slice('morehelm/'.length)}
            </>
          ) : (
            branch
          )}
        </Tag>
      </span>
      {conversation.archivedAt ? null : (
        <Button
          variant="ghost"
          size="sm"
          disabled={busy || running}
          title={
            own
              ? 'Remove this chat’s worktree and return to the main folder'
              : 'Give this chat its own folder and branch, so chats do not overwrite each other. Uncommitted changes stay in the main folder.'
          }
          onClick={() =>
            void (own
              ? remove(false)
              : act(async () => {
                  const { cwd } = await createWorktree(conversation.id)
                  queueWorktreeSetup(conversation.id)
                  onCwdChanged?.(cwd ?? null)
                }))
          }
        >
          {own ? 'Remove worktree' : 'Own worktree'}
        </Button>
      )}
      <Dialog
        open={ignored !== ''}
        onOpenChange={(open) => !open && setIgnored('')}
        title="Remove the worktree?"
        size="sm"
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={() => setIgnored('')}>
              Cancel
            </Button>
            <Button variant="danger" disabled={busy} onClick={() => void remove(true)}>
              Delete them and remove
            </Button>
          </>
        }
      >
        <p className="chat-branch-lost">{ignored}</p>
      </Dialog>
    </>
  )
}
