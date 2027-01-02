import { useCallback, useEffect, useState } from 'react'
import {
  errorMessage,
  getMyHubWorkspace,
  resetMyHubWorkspace,
  startMyHubWorkspace,
  stopMyHubWorkspace,
  type HubWorkspaceStatusResponse,
} from '../api.js'
import { runWorkspaceAction } from '../hub-workspace-action.js'
import { Banner, Button, ButtonGroup, Dialog, Icon, SectionCard, Tag } from '../ui/index.js'

function formatRelativeTime(timestampMs: number): string {
  const diffSec = Math.max(0, Math.round((Date.now() - timestampMs) / 1000))
  if (diffSec < 60) return `${diffSec}s ago`
  const min = Math.floor(diffSec / 60)
  if (min < 60) return `${min}m ago`
  const hr = Math.floor(min / 60)
  return hr < 24 ? `${hr}h ago` : `${Math.floor(hr / 24)}d ago`
}

/**
 * Per-user persistent Hub Workspace control card (#185).
 * Stays hidden when the hub does not have Hub Workspaces enabled (or returns 404).
 */
export function HubWorkspaceCard() {
  const [status, setStatus] = useState<HubWorkspaceStatusResponse | null>(null)
  const [busy, setBusy] = useState<'start' | 'stop' | 'reset' | null>(null)
  const [error, setError] = useState('')
  const [confirmReset, setConfirmReset] = useState(false)

  const refresh = useCallback(async () => {
    try {
      const next = await getMyHubWorkspace()
      setStatus(next)
      setError('')
    } catch {
      // Hub without Hub Workspaces enabled or route unavailable: keep card hidden.
      setStatus(null)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  if (!status || !status.enabled) return null

  const runAction = async (kind: 'start' | 'stop' | 'reset') => {
    setBusy(kind)
    setError('')
    try {
      const next = await runWorkspaceAction(kind, {
        start: startMyHubWorkspace,
        stop: stopMyHubWorkspace,
        reset: resetMyHubWorkspace,
        status: getMyHubWorkspace,
      })
      setStatus(next)
      if (kind === 'reset') setConfirmReset(false)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(null)
    }
  }

  return (
    <>
      <SectionCard
        title="My Cloud Workspace"
        description="Your private, auto-sleeping container on this hub. Files persist across restarts even when your personal devices are offline."
        actions={
          <Tag tone={status.active ? 'ok' : 'neutral'}>
            {status.active ? 'Running' : 'Sleeping'}
          </Tag>
        }
      >
        <div className="stack">
          {status.workspace ? (
            <p className="muted small">
              Started {formatRelativeTime(status.workspace.startedAt)} · Last active{' '}
              {formatRelativeTime(status.workspace.lastUsedAt)}
            </p>
          ) : (
            <p className="muted small">
              Your workspace is currently asleep. Start it to run tasks directly on the hub.
            </p>
          )}

          {error ? <Banner tone="danger">{error}</Banner> : null}

          <ButtonGroup>
            {status.active ? (
              <Button
                variant="secondary"
                size="sm"
                disabled={busy !== null}
                onClick={() => void runAction('stop')}
              >
                <Icon name="square" size={13} />
                <span>{busy === 'stop' ? 'Stopping…' : 'Put to sleep'}</span>
              </Button>
            ) : (
              <Button
                variant="primary"
                size="sm"
                disabled={busy !== null}
                onClick={() => void runAction('start')}
              >
                <Icon name="play" size={13} />
                <span>{busy === 'start' ? 'Starting…' : 'Start workspace'}</span>
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              disabled={busy !== null}
              onClick={() => setConfirmReset(true)}
            >
              <Icon name="trash" size={13} />
              <span>Reset workspace…</span>
            </Button>
          </ButtonGroup>
        </div>
      </SectionCard>

      <Dialog
        open={confirmReset}
        onOpenChange={setConfirmReset}
        title="Reset your Cloud Workspace?"
        description="This stops your container and permanently deletes all files stored inside your Hub Workspace volume. Your chats and paired devices are not affected."
        size="sm"
        footer={
          <ButtonGroup>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy === 'reset'}
              onClick={() => setConfirmReset(false)}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              size="sm"
              disabled={busy === 'reset'}
              onClick={() => void runAction('reset')}
            >
              {busy === 'reset' ? 'Resetting…' : 'Delete workspace files'}
            </Button>
          </ButtonGroup>
        }
      >
        <p className="muted small">
          A fresh empty workspace will be created the next time you start it.
        </p>
      </Dialog>
    </>
  )
}
