import { Fragment, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { MessagePart, MessageThinkingPart, MessageToolPart } from '@morehelm/shared'
import { extractArtifacts, timelineText } from '@morehelm/shared'
import {
  describeGroup,
  failedExitCode,
  groupActivity,
  labelledFields,
  outputText,
  patchTextOf,
  stepKind,
} from '../chat-activity.js'
import type { ActivityGroup } from '../chat-activity.js'
import { formatElapsedMs, shouldAutoExpandWorkGroup, childLive } from '../ux-wave2.js'
import { StatusDot } from '../ui/index.js'
import { computeUnifiedDiff, DiffView, editTargetPath } from './DiffView.js'

type Live = 'running' | 'waiting'

export interface ReplyTimelineProps {
  parts: readonly MessagePart[]
  /** Set for the reply being written now; `waiting` while it needs an approval. */
  live?: Live
  /**
   * Render one stretch of reply text. `artifactOffset` is how many artifacts
   * the reply's earlier text already produced.
   */
  renderText: (text: string, artifactOffset: number) => ReactNode
}

/** One assistant reply in the order it happened: text, and a line for what was done between. */
export function ReplyTimeline({ parts, live, renderText }: ReplyTimelineProps) {
  const items = groupActivity(parts)
  return (
    <>
      {items.map((item, i) => {
        if (item.type === 'text') {
          const mayHoldArtifact = item.part.text.includes('```') || item.part.text.includes('~~~')
          const offset = mayHoldArtifact
            ? extractArtifacts('', timelineText(parts.slice(0, item.index))).length
            : 0
          return <Fragment key={item.index}>{renderText(item.part.text, offset)}</Fragment>
        }
        if (item.type === 'omitted') {
          return (
            <p key={item.index} className="muted small step-line-note">
              {item.count === 1 ? '1 more step was' : `${item.count} more steps were`} not saved.
            </p>
          )
        }
        // Parts are only ever appended or filled in, so an index is a stable
        // key — and tool call ids are not unique.
        return <Activity key={item.index} group={item} live={i === items.length - 1 ? live : undefined} />
      })}
    </>
  )
}

function Activity({ group, live }: { group: Pick<ActivityGroup, 'steps'>; live?: Live }) {
  const autoExpand = shouldAutoExpandWorkGroup(group, live)
  const [userOpen, setUserOpen] = useState<boolean | null>(null)
  const isOpen = userOpen ?? autoExpand
  // Build the body on first open: a reloaded chat can hold hundreds of closed lines.
  const [opened, setOpened] = useState(isOpen)
  const startedAtRef = useRef<number | null>(live ? Date.now() : null)
  const [elapsedMs, setElapsedMs] = useState<number | null>(null)

  useEffect(() => {
    if (autoExpand && userOpen === null) setOpened(true)
  }, [autoExpand, userOpen])

  useEffect(() => {
    if (!live) {
      if (startedAtRef.current !== null && elapsedMs === null) {
        setElapsedMs(Date.now() - startedAtRef.current)
      }
      return
    }
    if (startedAtRef.current === null) startedAtRef.current = Date.now()
    setElapsedMs(Date.now() - startedAtRef.current)
    const timer = window.setInterval(() => {
      if (startedAtRef.current !== null) {
        setElapsedMs(Date.now() - startedAtRef.current)
      }
    }, 200)
    return () => window.clearInterval(timer)
  }, [live, elapsedMs])

  const isThinkingOnly = group.steps.every((step) => step.type === 'thinking')
  const line = describeGroup(group, live, elapsedMs)
  const [only] = group.steps
  return (
    <details
      className={`step-line ${line.tone}`}
      open={isOpen}
      onToggle={(event) => {
        const nextOpen = event.currentTarget.open
        setUserOpen(nextOpen)
        if (nextOpen) setOpened(true)
      }}
    >
      <summary>
        {line.tone === 'active' ? (
          <StatusDot state={live === 'waiting' ? 'waiting' : 'working'} size="sm" />
        ) : line.tone === 'failed' ? (
          <StatusDot state="offline" size="sm" />
        ) : null}
        <span className="step-line-label">{line.label}</span>
        {line.changes ? (
          <span className="step-line-changes">
            <span className="step-line-added">+{line.changes.added}</span>{' '}
            <span className="step-line-removed">−{line.changes.removed}</span>
          </span>
        ) : null}
        {line.note ? <span className="step-line-outcome">{line.note}</span> : null}
        {elapsedMs !== null && elapsedMs >= 100 && !(isThinkingOnly && !live) ? (
          <span className="step-line-elapsed">{formatElapsedMs(elapsedMs)}</span>
        ) : null}
      </summary>
      {opened ? (
        <div className="step-line-body">
          {group.steps.length === 1 && only ? (
            <StepDetails step={only} />
          ) : (
            group.steps.map((step, index) => <Activity key={index} group={{ steps: [step] }} live={childLive(group.steps, index, live)} />)
          )}
        </div>
      ) : null}
    </details>
  )
}

function StepDetails({ step }: { step: MessageToolPart | MessageThinkingPart }) {
  if (step.type === 'thinking') {
    return (
      <>
        <p className="step-line-thinking">{step.text}</p>
        {step.truncated ? <p className="muted small step-line-note">Only the start was saved.</p> : null}
      </>
    )
  }
  const kind = stepKind(step)
  const exitCode = failedExitCode(step)
  const output = kind === 'edit' || kind === 'write' ? (step.ok === false ? step.result : undefined) : step.result
  const lost = [step.argsTruncated && 'input', step.resultTruncated && 'output'].filter(Boolean)
  return (
    <>
      <StepInput step={step} />
      {kind === 'other' && output !== undefined ? <p className="muted small step-line-note">Result</p> : null}
      <Value value={output} parseJson={kind === 'other'} />
      {exitCode !== null && !/exit code/i.test(outputText(output) ?? '') ? <p className="muted small step-line-note">Exit code {exitCode}</p> : null}
      {step.autoApproved ? (
        <p className="muted small step-line-note">
          Allowed without asking ({step.autoApproved.approvalMode} approvals, {step.autoApproved.sandboxMode} sandbox)
        </p>
      ) : null}
      {lost.length > 0 ? (
        <p className="muted small step-line-note">
          The saved {lost.join(' and ')} {lost.length > 1 ? 'are' : 'is'} incomplete: long or binary data is left out.
        </p>
      ) : null}
    </>
  )
}

function StepInput({ step }: { step: MessageToolPart }) {
  const kind = stepKind(step)
  const args = (typeof step.args === 'object' && step.args !== null ? step.args : {}) as Record<string, unknown>
  if (kind === 'run') return <pre>$ {String(args.command)}</pre>
  if (kind === 'edit' || kind === 'write') {
    const path = editTargetPath(args)
    const { oldString, newString, content } = args
    const patch = patchTextOf(step)
    // The call's own before and after, not the file as it is today: it may have changed since.
    const change =
      typeof oldString === 'string' && typeof newString === 'string' ? (
        <DiffView hunks={computeUnifiedDiff(oldString, newString)} filePath={path ?? 'file'} excerpt />
      ) : (patch ?? typeof content === 'string') ? (
        <pre>{patch ?? String(content)}</pre>
      ) : null
    if (change) {
      return (
        <>
          {path ? <div className="diff-path">{path}</div> : null}
          {change}
        </>
      )
    }
  }
  return <Value value={step.args} parseJson />
}

/** Text as it is; anything else as labelled fields. */
function Value({ value, parseJson }: { value: unknown; parseJson: boolean }) {
  const text = outputText(value)
  const parsed = parseJson && text !== null ? parseObject(text) : null
  if (text !== null && parsed === null) return text.trim() === '' ? null : <pre>{text}</pre>
  const fields = labelledFields(parsed ?? value)
  if (fields.length === 0) return null
  return (
    <dl className="step-line-fields">
      {fields.map((field, index) => (
        <div key={index}>
          <dt>{field.label}</dt>
          <dd>{field.value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** Connected tools often answer with JSON inside a string. */
function parseObject(text: string): object | null {
  if (!/^\s*[[{]/.test(text)) return null
  try {
    return JSON.parse(text) as object
  } catch {
    return null
  }
}
