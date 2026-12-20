import { useEffect, useState } from 'react'
import type { ActivityFeed, ActivityRun, RecentRun } from '@overseeker/shared'
import { errorMessage, getActivity } from '../api.js'
import { Hint } from './Hint.js'
import { Banner, EmptyState, Tag } from '../ui/index.js'

interface MissionControlProps {
  onClose: () => void
  /** Deep-link into a conversation (also closes the panel, via the shell). */
  onOpenConversation: (conversationId: string) => void
}

/** How often the feed refetches while the panel is open. */
const POLL_MS = 5000

/**
 * Mission Control (`GET /api/activity`): your own live agent runs across
 * your devices and workspaces, grouped by device, with the last 24 h of
 * your finished runs below (the feed is per-user, like devices and
 * conversations). Waiting-on-approval runs — the one state
 * that needs a human — are highlighted. Polls while open (the app's other
 * live views poll too; there is no hub-wide event stream to subscribe to).
 */
export function MissionControl({ onClose, onOpenConversation }: MissionControlProps) {
  const [feed, setFeed] = useState<ActivityFeed | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        const next = await getActivity()
        if (cancelled) return
        setFeed(next)
        setError('')
      } catch (err: unknown) {
        if (!cancelled) setError(errorMessage(err))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    const timer = window.setInterval(() => void load(), POLL_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [])

  // Tick once a second so elapsed times move between polls.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  const live = feed?.live ?? []
  const recent = feed?.recent ?? []
  const groups = groupByDevice(live)

  return (
    <section className="drawer activity-drawer" aria-label="Mission Control">
      <div className="drawer-header view-header">
        <strong>
          Mission Control{' '}
          <Hint text="Your live agent runs on your devices, straight from the hub's run state. Runs waiting on an approval are highlighted — answer them here via their conversation, or from the notification bell. Your finished runs from the last 24 hours are listed below." />
        </strong>
        <span className="muted small">
          {live.length > 0
            ? `${live.length} running`
            : loading
              ? 'loading…'
              : 'nothing running'}
        </span>
        <span className="spacer" />
        <button type="button" className="ghost" onClick={onClose}>
          Close
        </button>
      </div>

      <div className="activity-body">
        {error ? (
          <Banner tone="danger" role="alert">
            {error}
          </Banner>
        ) : null}

        {!error && feed === null ? <p className="empty-hint">Loading activity…</p> : null}

        {feed !== null && live.length === 0 ? (
          <EmptyState
            title="Nothing is running right now"
            description="Start a conversation and its run will appear here while it works."
          />
        ) : null}

        {groups.map((group) => (
          <div key={group.deviceId} className="activity-group">
            <h3 className="activity-device">
              {group.deviceName}
              <span className="muted small"> · {group.runs.length} run{group.runs.length === 1 ? '' : 's'}</span>
            </h3>
            <ul className="activity-list">
              {group.runs.map((run) => (
                <LiveRunRow
                  key={run.conversationId}
                  run={run}
                  now={now}
                  onOpenConversation={onOpenConversation}
                />
              ))}
            </ul>
          </div>
        ))}

        {feed !== null ? (
          <>
            <h3 className="activity-recent-heading">Finished in the last 24 hours</h3>
            {recent.length === 0 ? (
              <EmptyState
                title="No recent runs"
                description="No runs finished in the last 24 hours."
                className="compact-empty"
              />
            ) : (
              <ul className="activity-list">
                {recent.map((run) => (
                  <RecentRunRow
                    key={`${run.conversationId}-${run.finishedAt}`}
                    run={run}
                    onOpenConversation={onOpenConversation}
                  />
                ))}
              </ul>
            )}
          </>
        ) : null}
      </div>
    </section>
  )
}

function LiveRunRow({
  run,
  now,
  onOpenConversation,
}: {
  run: ActivityRun
  now: number
  onOpenConversation: (conversationId: string) => void
}) {
  const waiting = run.status === 'waiting_approval'
  const elapsed = Math.max(0, now - Date.parse(run.startedAt))
  return (
    <li className={`activity-row${waiting ? ' waiting' : ''}`}>
      <div className="activity-main">
        <span className="activity-title">{run.conversationTitle}</span>
        <span className="muted small">
          {run.orgName} · {run.model ?? 'default model'} · {run.harness} · started by{' '}
          {run.userName}
          {run.scheduledTaskName ? ` · scheduled: ${run.scheduledTaskName}` : ''}
        </span>
      </div>
      <Tag tone={waiting ? 'warn' : 'accent'}>
        {waiting
          ? `Waiting on approval${run.pendingApprovals > 1 ? ` (${run.pendingApprovals})` : ''}`
          : run.status === 'finishing'
            ? 'Finishing'
            : 'Running'}
      </Tag>
      <span className="activity-elapsed" title={`Started ${new Date(run.startedAt).toLocaleString()}`}>
        {formatElapsed(elapsed)}
      </span>
      <button
        type="button"
        className="ghost small"
        onClick={() => onOpenConversation(run.conversationId)}
      >
        Open
      </button>
    </li>
  )
}

function RecentRunRow({
  run,
  onOpenConversation,
}: {
  run: RecentRun
  onOpenConversation: (conversationId: string) => void
}) {
  return (
    <li className="activity-row recent">
      <div className="activity-main">
        <span className="activity-title">{run.conversationTitle}</span>
        <span className="muted small">
          {run.deviceName} · {run.orgName} · {run.model ?? 'default model'} · {run.userName}
          {run.scheduledTaskName ? ` · scheduled: ${run.scheduledTaskName}` : ''}
        </span>
      </div>
      <Tag tone={run.outcome === 'completed' ? 'ok' : run.outcome === 'failed' ? 'warn' : 'neutral'}>
        {run.outcome}
      </Tag>
      <span className="activity-elapsed" title={new Date(run.finishedAt).toLocaleString()}>
        {formatRelativeTime(run.finishedAt)}
      </span>
      <button
        type="button"
        className="ghost small"
        onClick={() => onOpenConversation(run.conversationId)}
      >
        Open
      </button>
    </li>
  )
}

/** Group live runs by device, devices ordered by their earliest run. */
function groupByDevice(runs: ActivityRun[]): { deviceId: string; deviceName: string; runs: ActivityRun[] }[] {
  const groups = new Map<string, { deviceId: string; deviceName: string; runs: ActivityRun[] }>()
  for (const run of runs) {
    const group = groups.get(run.deviceId) ?? {
      deviceId: run.deviceId,
      deviceName: run.deviceName,
      runs: [],
    }
    group.runs.push(run)
    groups.set(run.deviceId, group)
  }
  return [...groups.values()]
}

/** `12s`, `3m 05s`, `1h 02m` — compact run durations. */
export function formatElapsed(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000)
  const seconds = totalSeconds % 60
  const minutes = Math.floor(totalSeconds / 60) % 60
  const hours = Math.floor(totalSeconds / 3600)
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`
  if (minutes > 0) return `${minutes}m ${String(seconds).padStart(2, '0')}s`
  return `${seconds}s`
}

/** `just now`, `12m ago`, `3h ago` for finished-run timestamps. */
export function formatRelativeTime(iso: string): string {
  const then = Date.parse(iso)
  if (Number.isNaN(then)) return iso
  const seconds = Math.max(0, Math.floor((Date.now() - then) / 1000))
  if (seconds < 60) return 'just now'
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return new Date(then).toLocaleString()
}
