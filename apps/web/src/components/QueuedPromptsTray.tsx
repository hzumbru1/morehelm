import { useState } from 'react'
import type { QueuedPrompt } from '@morehelm/shared'
import { partitionQueueItems } from '../ux-wave2.js'
import { Button, Icon, StatusDot, Tag } from '../ui/index.js'

export interface QueuedPromptsTrayProps {
  items: readonly QueuedPrompt[]
  running: boolean
  readOnly: boolean
  busyId: string | null
  deviceName?: string
  onSteer: (item: QueuedPrompt) => void
  onReorder: (item: QueuedPrompt, direction: 'up' | 'down') => void
  onEdit: (item: QueuedPrompt) => void
  onCancel: (item: QueuedPrompt) => void
}

/**
 * Attached Queue / Steer tray docked directly above the floating composer card.
 * Caps visible rows at 3 with an inline expand toggle and exposes Steer / Send now,
 * ↑/↓ reorder, Edit (loads back into composer), and Cancel.
 */
export function QueuedPromptsTray({
  items,
  running,
  readOnly,
  busyId,
  deviceName,
  onSteer,
  onReorder,
  onEdit,
  onCancel,
}: QueuedPromptsTrayProps) {
  const [expanded, setExpanded] = useState(false)
  if (items.length === 0) return null

  const activeItems = items.filter((item) => item.status === 'queued' || item.status === 'paused')
  const { visible, hiddenCount } = partitionQueueItems(items, expanded)
  const waitingIndexById = new Map(activeItems.map((item, idx) => [item.id, idx]))

  return (
    <section className="queue-tray" aria-label="Queued follow-up prompts">
      <div className="queue-tray-head">
        <span className="queue-tray-title">
          <StatusDot
            state={running ? 'working' : activeItems.length > 0 ? 'waiting' : 'offline'}
            size="sm"
          />
          <span>
            {activeItems.length > 0
              ? `Queued (${activeItems.length})`
              : `Queue notices (${items.length})`}
          </span>
        </span>
        {hiddenCount > 0 ? (
          <Button variant="ghost" size="sm" onClick={() => setExpanded(true)}>
            Show {hiddenCount} more
          </Button>
        ) : expanded && items.length > 3 ? (
          <Button variant="ghost" size="sm" onClick={() => setExpanded(false)}>
            Show fewer
          </Button>
        ) : null}
      </div>

      <ul className="queue-tray-list">
        {visible.map((item) => {
          const waiting = item.status === 'queued' || item.status === 'paused'
          const waitIdx = waitingIndexById.get(item.id)
          const canMoveUp = waiting && waitIdx !== undefined && waitIdx > 0
          const canMoveDown =
            waiting && waitIdx !== undefined && waitIdx < activeItems.length - 1
          const itemBusy = busyId !== null

          const statusMeta =
            item.status === 'paused'
              ? { label: 'Paused', tone: 'warn' as const }
              : item.status === 'expired'
                ? { label: 'Expired', tone: 'neutral' as const }
                : item.status === 'failed'
                  ? { label: 'Failed', tone: 'danger' as const }
                  : running
                    ? { label: 'Next', tone: 'accent' as const }
                    : { label: `Waiting for ${deviceName ?? 'device'}`, tone: 'warn' as const }

          return (
            <li key={item.id} className="queue-tray-row">
              <div className="queue-tray-copy">
                <span className="queue-tray-text" title={item.text}>
                  {item.text}
                </span>
                <span className="queue-tray-meta">
                  <Tag tone={statusMeta.tone}>{statusMeta.label}</Tag>
                  {item.error ? <span className="muted small">{item.error}</span> : null}
                </span>
              </div>

              {waiting && !readOnly ? (
                <div className="queue-tray-actions">
                  {activeItems.length > 1 ? (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        iconOnly
                        disabled={itemBusy || !canMoveUp}
                        aria-label="Move queued prompt up"
                        title="Move up"
                        onClick={() => onReorder(item, 'up')}
                      >
                        ↑
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        iconOnly
                        disabled={itemBusy || !canMoveDown}
                        aria-label="Move queued prompt down"
                        title="Move down"
                        onClick={() => onReorder(item, 'down')}
                      >
                        ↓
                      </Button>
                    </>
                  ) : null}
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={itemBusy}
                    title={
                      running
                        ? 'Steer / send now (interrupts or takes precedence on the active run)'
                        : 'Send now'
                    }
                    onClick={() => onSteer(item)}
                  >
                    <Icon name="play" size={12} />
                    <span>{running ? 'Steer' : 'Send now'}</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={itemBusy}
                    aria-label="Edit queued prompt in composer"
                    title="Load back into composer to edit"
                    onClick={() => onEdit(item)}
                  >
                    <Icon name="edit" size={13} />
                    <span>Edit</span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    disabled={itemBusy}
                    aria-label="Cancel queued prompt"
                    title="Remove from queue"
                    onClick={() => onCancel(item)}
                  >
                    <Icon name="x" size={13} />
                  </Button>
                </div>
              ) : null}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
