import { useEffect, useRef, useState } from 'react'
import {
  Banner,
  Button,
  ButtonGroup,
  EmptyState,
  Icon,
  SectionCard,
  Tag,
} from '../ui/index.js'

export type ComparePaneStatus = 'streaming' | 'done' | 'error'

export interface CompareModelResponse {
  id: string
  modelLabel: string
  status: ComparePaneStatus
  content: string
  error?: string
  durationMs?: number
  outputTokens?: number
}

export interface MultiModelCompareViewProps {
  responses: readonly CompareModelResponse[]
  busy?: boolean
  onSelectWinner?: (responseId: string) => void | Promise<void>
}

const STATUS_TONE: Record<ComparePaneStatus, 'accent' | 'ok' | 'danger'> = {
  streaming: 'accent',
  done: 'ok',
  error: 'danger',
}

function formatMetric(durationMs?: number, outputTokens?: number): string {
  const parts: string[] = []
  if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0) {
    parts.push(`${(durationMs / 1000).toFixed(1)}s`)
  }
  if (typeof outputTokens === 'number' && Number.isFinite(outputTokens) && outputTokens >= 0) {
    parts.push(`${Math.floor(outputTokens)} tok`)
  }
  return parts.join(' · ')
}

/**
 * Side-by-side multi-model response comparison view (#209).
 * Renders deduplicated model responses with latency/token stats and a
 * "Continue with this model" handoff.
 */
export function MultiModelCompareView({
  responses,
  busy = false,
  onSelectWinner,
}: MultiModelCompareViewProps) {
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [selectingId, setSelectingId] = useState<string | null>(null)
  const [selectError, setSelectError] = useState('')
  const mountedRef = useRef(true)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
    }
  }, [])

  const seen = new Set<string>()
  const uniqueResponses: CompareModelResponse[] = []
  for (const item of responses) {
    if (!item.id || seen.has(item.id)) continue
    seen.add(item.id)
    uniqueResponses.push(item)
  }

  if (uniqueResponses.length === 0) {
    return (
      <EmptyState
        title="No model responses to compare yet"
        description="Pick two or more models to run the same prompt side by side."
      />
    )
  }

  const effectiveBusy = busy || selectingId !== null

  const copyContent = (id: string, content: string) => {
    void navigator.clipboard?.writeText(content).then(
      () => {
        if (!mountedRef.current) return
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current)
        }
        setCopiedId(id)
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null
          if (mountedRef.current) {
            setCopiedId((cur) => (cur === id ? null : cur))
          }
        }, 1800)
      },
      () => {
        // Ignore clipboard permission errors cleanly.
      },
    )
  }

  const handleSelect = async (id: string) => {
    if (!onSelectWinner || effectiveBusy) return
    setSelectingId(id)
    setSelectError('')
    try {
      await onSelectWinner(id)
    } catch (err) {
      if (mountedRef.current) {
        setSelectError(err instanceof Error ? err.message : 'Could not switch to this model response')
      }
    } finally {
      if (mountedRef.current) {
        setSelectingId(null)
      }
    }
  }

  return (
    <div className="stack">
      {selectError ? <Banner tone="danger">{selectError}</Banner> : null}
      <div className="workspace-grid">
        {uniqueResponses.map((pane) => {
          const metric = formatMetric(pane.durationMs, pane.outputTokens)
          return (
            <SectionCard
              key={pane.id}
              title={pane.modelLabel}
              description={metric || undefined}
              layer="01"
              actions={
                <Tag tone={STATUS_TONE[pane.status]}>
                  {pane.status === 'streaming'
                    ? 'Streaming'
                    : pane.status === 'done'
                      ? 'Done'
                      : 'Error'}
                </Tag>
              }
            >
              <div className="stack">
                {pane.status === 'error' ? (
                  <Banner tone="danger">{pane.error || 'Model run failed.'}</Banner>
                ) : (
                  <p className="small">{pane.content || 'Waiting for response…'}</p>
                )}
                <ButtonGroup>
                  {pane.content ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => copyContent(pane.id, pane.content)}
                    >
                      <Icon name={copiedId === pane.id ? 'check' : 'copy'} size={13} />
                      <span>{copiedId === pane.id ? 'Copied' : 'Copy'}</span>
                    </Button>
                  ) : null}
                  {onSelectWinner && pane.status === 'done' ? (
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={effectiveBusy}
                      onClick={() => void handleSelect(pane.id)}
                    >
                      <Icon name="check" size={13} />
                      <span>
                        {selectingId === pane.id ? 'Selecting…' : 'Continue with this model'}
                      </span>
                    </Button>
                  ) : null}
                </ButtonGroup>
              </div>
            </SectionCard>
          )
        })}
      </div>
    </div>
  )
}
