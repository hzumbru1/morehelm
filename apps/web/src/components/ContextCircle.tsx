import { useEffect, useState } from 'react'
import type { ContextMeterReading, ContextSnapshot } from '@morehelm/shared'
import { autoCompactionTokens, contextBreakdown, formatContextLength } from '@morehelm/shared'
import { errorMessage, getContextInspector } from '../api.js'
import { Button, MeterBar, Popover } from '../ui/index.js'

interface ContextCircleProps {
  conversationId: string
  meter: ContextMeterReading
  /** When the reading was recorded; null while it comes from the live run. */
  recordedAt: string | null
  running: boolean
  /** Opens the full inspector. Absent for a temporary chat, which keeps no breakdown. */
  onOpenInspector?: () => void
}

function headline({ used, size, percent }: ContextMeterReading): string {
  if (used === null) return 'Nothing to show yet'
  if (size === null) return `${formatContextLength(used)} used, full size unknown`
  return `${formatContextLength(used)} of ${formatContextLength(size)}, ${percent === 0 ? 'under 1' : percent}%`
}

/** How full the model's context is: a small ring, with what fills it on click. */
export function ContextCircle(props: ContextCircleProps) {
  const [open, setOpen] = useState(false)
  const { meter, onOpenInspector } = props
  const title = headline(meter)
  const pct = meter.percent !== null ? Math.min(100, Math.max(0, meter.percent)) : null
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      side="top"
      align="end"
      ariaLabel="Context used"
      tooltip={`Context: ${title}`}
      className="composer-popover"
      trigger={
        <button
          type="button"
          className="composer-context-btn ghost"
          aria-label={`Context used: ${title}`}
        >
          {pct !== null ? (
            <>
              <MeterBar compact value={pct} ariaLabel={`Context used: ${pct}%`} />
              <span className="context-pct">{pct}%</span>
            </>
          ) : (
            <svg className="context-ring" viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
              <circle cx="10" cy="10" r="7.5" />
            </svg>
          )}
        </button>
      }
    >
      <div className="composer-popover-body">
        {pct !== null ? (
          <MeterBar value={pct} label="Context used" valueText={`${pct}%`} detail={title} />
        ) : (
          <>
            <span className="composer-popover-title">Context used</span>
            <strong>{title}</strong>
          </>
        )}
        {meter.used === null ? (
          <p className="muted small composer-popover-note">
            This fills in when the agent reports how much of the model&apos;s context a reply used.
          </p>
        ) : (
          <>
            <p className="muted small composer-popover-note">{meter.source}</p>
            {onOpenInspector ? <Breakdown {...props} /> : null}
          </>
        )}
        <p className="muted small composer-popover-note">{compactionNote(meter)}</p>
        {onOpenInspector ? (
          <div className="composer-popover-foot">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setOpen(false)
                onOpenInspector()
              }}
            >
              Open the full inspector
            </Button>
          </div>
        ) : null}
      </div>
    </Popover>
  )
}

function compactionNote({ used, agentSize }: ContextMeterReading): string {
  if (used !== null && agentSize === null) {
    return 'OpenCode shortens a long chat by itself, but it was not told this model\'s size, so it may do that too early or too late.'
  }
  const when = agentSize === null ? 'when the context is nearly full' : `at about ${formatContextLength(autoCompactionTokens(agentSize))}`
  return `OpenCode shortens a long chat by itself ${when}, unless this computer is set up differently.`
}

function Breakdown({ conversationId, meter, recordedAt, running }: ContextCircleProps) {
  const [snapshot, setSnapshot] = useState<ContextSnapshot | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let cancelled = false
    getContextInspector(conversationId)
      .then((state) => {
        if (!cancelled) setSnapshot(state.latest)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
    // The first reading of a run means its prompt has been recorded.
  }, [conversationId, running, recordedAt])

  if (error) return <p className="muted small composer-popover-note">The breakdown could not be loaded: {error}</p>
  if (!snapshot) return null
  // A prompt newer than the reading belongs to a run that has reported nothing.
  const sameRun = recordedAt === null || recordedAt >= snapshot.createdAt
  const { items, rest } = contextBreakdown(snapshot.blocks, sameRun ? meter.used : null)
  return (
    <>
      <dl className="context-breakdown">
        {items.map((item) => (
          <div key={item.label}>
            <dt>{item.label}</dt>
            <dd>about {formatContextLength(item.tokens)}</dd>
          </div>
        ))}
        {rest !== null ? (
          <div>
            <dt>Everything else</dt>
            <dd>about {formatContextLength(rest)}</dd>
          </div>
        ) : null}
      </dl>
      <p className="muted small composer-popover-note">
        The parts are estimates for your last message.
        {rest !== null
          ? ' Everything else is what remains of the total: earlier messages, tools, files the agent opened and its own instructions.'
          : ''}
      </p>
    </>
  )
}
