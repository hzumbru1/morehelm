import type { KeyboardEvent } from 'react'
import {
  EFFORT_LEVEL_META,
  type EffortLevel,
  type HarnessId,
  type ProviderModel,
} from '@morehelm/shared'
import { resolveComposerEffortState } from '../composer-effort.js'

export interface EffortControlProps {
  harness?: HarnessId | string | null
  model?: Pick<ProviderModel, 'reasoning'> | null
  advertised?: readonly string[] | null
  value: EffortLevel
  disabled?: boolean
  onChange: (effort: EffortLevel) => void
}

function handleEffortKeyDown(
  event: KeyboardEvent<HTMLButtonElement>,
  levels: readonly EffortLevel[],
  currentIndex: number,
  onChange: (value: EffortLevel) => void,
) {
  let nextIndex = -1
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    nextIndex = (currentIndex + 1) % levels.length
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    nextIndex = (currentIndex - 1 + levels.length) % levels.length
  } else if (event.key === 'Home') {
    nextIndex = 0
  } else if (event.key === 'End') {
    nextIndex = levels.length - 1
  }
  if (nextIndex >= 0) {
    event.preventDefault()
    const next = levels[nextIndex]
    if (next) {
      onChange(next)
      const nextEl = event.currentTarget.parentElement?.children[nextIndex]
      if (nextEl instanceof HTMLElement) nextEl.focus()
    }
  }
}

/**
 * Adaptive reasoning-effort segmented control: shows only the levels supported
 * by the selected harness + model, wraps cleanly from 320px to 1440px, and
 * gently notes when a persisted choice maps to a nearby supported level.
 */
export function EffortControl({
  harness,
  model,
  advertised,
  value,
  disabled = false,
  onChange,
}: EffortControlProps) {
  const { supported, effective, fallbackNote } = resolveComposerEffortState({
    harness,
    model,
    advertised,
    requested: value,
  })
  const activeMeta = EFFORT_LEVEL_META[effective]

  return (
    <div className="composer-controls-section">
      <span className="composer-popover-title">Reasoning effort</span>
      <div className="composer-effort-segmented" role="radiogroup" aria-label="Reasoning effort">
        {supported.map((level, index) => {
          const meta = EFFORT_LEVEL_META[level]
          const selected = effective === level
          return (
            <button
              key={level}
              type="button"
              role="radio"
              aria-checked={selected}
              disabled={disabled}
              className={selected ? 'composer-effort-btn selected' : 'composer-effort-btn'}
              title={meta.description}
              onClick={() => onChange(level)}
              onKeyDown={(event) => handleEffortKeyDown(event, supported, index, onChange)}
            >
              {meta.label}
            </button>
          )
        })}
      </div>
      <p className="muted small composer-popover-note">{activeMeta.description}</p>
      {fallbackNote ? (
        <p className="muted small composer-effort-fallback" role="status">
          {fallbackNote}
        </p>
      ) : null}
    </div>
  )
}
