import { Fragment, useState } from 'react'
import type { ReactNode } from 'react'
import type { Device, MessagePart, MessageToolPart } from '@overseeker/shared'
import { extractArtifacts, timelineText } from '@overseeker/shared'
import { DiffPreview, isDiffTool } from './DiffView.js'
import { Tag } from '../ui/index.js'

export interface ReplyTimelineProps {
  parts: readonly MessagePart[]
  device: Device | null
  cwd?: string
  /**
   * Render one stretch of reply text. `artifactOffset` is how many artifacts
   * the reply's earlier text already produced.
   */
  renderText: (text: string, artifactOffset: number) => ReactNode
}

/** One assistant reply in the order it happened: text, thinking and tool steps. */
export function ReplyTimeline({ parts, device, cwd, renderText }: ReplyTimelineProps) {
  const nodes: ReactNode[] = []
  let steps: ReactNode[] = []
  const flushSteps = (key: number) => {
    if (steps.length === 0) return
    nodes.push(
      <div key={`steps-${key}`} className="msg-activity">
        {steps}
      </div>,
    )
    steps = []
  }
  // Parts are only ever appended or filled in, so an index is a stable key —
  // and tool call ids are not unique.
  parts.forEach((part, index) => {
    if (part.type === 'text') {
      if (part.text.trim().length === 0) return
      flushSteps(index)
      const mayHoldArtifact = part.text.includes('```') || part.text.includes('~~~')
      const offset = mayHoldArtifact
        ? extractArtifacts('', timelineText(parts.slice(0, index))).length
        : 0
      nodes.push(<Fragment key={`text-${index}`}>{renderText(part.text, offset)}</Fragment>)
    } else if (part.type === 'tool') {
      steps.push(<ToolStep key={index} tool={part} device={device} cwd={cwd} />)
    } else if (part.type === 'omitted') {
      steps.push(
        <p key={index} className="muted small step-note">
          {part.count === 1 ? '1 more step was' : `${part.count} more steps were`} not saved.
        </p>,
      )
    } else if (part.text.trim().length > 0) {
      steps.push(
        <details key={index} className="thinking">
          <summary>Thinking</summary>
          <pre>{part.text}</pre>
        </details>,
      )
    }
  })
  flushSteps(parts.length)
  return <>{nodes}</>
}

function ToolStep({
  tool,
  device,
  cwd,
}: {
  tool: MessageToolPart
  device: Device | null
  cwd?: string
}) {
  // Mount the body on first open: a diff preview reads the file from the
  // device, and a reloaded chat can hold hundreds of closed steps.
  const [opened, setOpened] = useState(false)
  return (
    <details
      className="tool"
      onToggle={(event) => {
        if (event.currentTarget.open) setOpened(true)
      }}
    >
      <summary>
        {tool.name}
        {tool.autoApproved ? (
          <Tag
            tone="neutral"
            title={`Auto-approved (${tool.autoApproved.approvalMode}, ${tool.autoApproved.sandboxMode} sandbox)`}
          >
            Auto-approved
          </Tag>
        ) : null}
        {tool.ok === true ? <span className="tool-status ok">ok</span> : null}
        {tool.ok === false ? <span className="tool-status fail">failed</span> : null}
      </summary>
      {opened ? (
        <>
          {isDiffTool(tool.name) ? (
            <DiffPreview toolName={tool.name} args={tool.args} device={device} cwd={cwd} />
          ) : (
            <pre>{pretty(tool.args)}</pre>
          )}
          {tool.result !== undefined ? <pre>{pretty(tool.result)}</pre> : null}
          {tool.argsTruncated || tool.resultTruncated ? (
            <p className="muted small step-note">
              The saved {tool.argsTruncated ? (tool.resultTruncated ? 'input and output are' : 'input is') : 'output is'}{' '}
              incomplete: long or binary data is left out.
            </p>
          ) : null}
        </>
      ) : null}
    </details>
  )
}

function pretty(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}
