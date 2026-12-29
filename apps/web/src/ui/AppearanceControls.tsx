import { useEffect, useId, useState } from 'react'
import { ACCENT_PRESETS, normalizeHex } from '../theme/themeEngine.js'
import type { SurfaceMode } from '../theme/themeEngine.js'
import { Icon, type IconName } from './Icon.js'

export interface AppearanceControlsProps {
  mode: SurfaceMode
  accent: string
  onChange: (mode: SurfaceMode, accent: string) => void
  compact?: boolean
  className?: string
}

const SURFACE_OPTIONS: readonly { id: SurfaceMode; label: string; icon: IconName }[] = [
  { id: 'dark', label: 'Dark', icon: 'moon' },
  { id: 'oled', label: 'OLED', icon: 'contrast' },
  { id: 'light', label: 'Light', icon: 'sun' },
]

function resolveDisplayHex(accent: string): string {
  const preset = ACCENT_PRESETS.find((item) => item.id === accent)
  if (preset) return preset.hex
  return normalizeHex(accent) ?? ACCENT_PRESETS[0]!.hex
}

export function AppearanceControls({
  mode,
  accent,
  onChange,
  compact = false,
  className,
}: AppearanceControlsProps) {
  const customInputId = useId()
  const activeHex = resolveDisplayHex(accent)
  const [hexDraft, setHexDraft] = useState(activeHex)

  useEffect(() => {
    setHexDraft(activeHex)
  }, [activeHex])

  const rootClasses = [
    'ui-appearance',
    compact ? 'ui-appearance-compact' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ')

  function commitHexDraft() {
    const normalized = normalizeHex(hexDraft)
    if (normalized) {
      setHexDraft(normalized)
      onChange(mode, normalized)
    } else {
      setHexDraft(activeHex)
    }
  }

  return (
    <div className={rootClasses}>
      <div className="ui-appearance-group">
        <span className="ui-appearance-label">Surface</span>
        <div className="ui-appearance-modes" role="radiogroup" aria-label="Surface mode">
          {SURFACE_OPTIONS.map((option) => {
            const checked = mode === option.id
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={checked}
                className={
                  checked
                    ? 'ui-appearance-mode ui-appearance-mode-active'
                    : 'ui-appearance-mode'
                }
                onClick={() => onChange(option.id, accent)}
              >
                <Icon name={option.icon} size={14} />
                <span>{option.label}</span>
              </button>
            )
          })}
        </div>
      </div>

      <div className="ui-appearance-group">
        <span className="ui-appearance-label">Accent</span>
        <div className="ui-appearance-swatches" role="group" aria-label="Accent presets">
          {ACCENT_PRESETS.map((preset) => {
            const active = accent === preset.id || normalizeHex(accent) === preset.hex
            return (
              <button
                key={preset.id}
                type="button"
                title={preset.label}
                aria-label={`${preset.label} accent`}
                aria-pressed={active}
                className={
                  active
                    ? 'ui-appearance-swatch ui-appearance-swatch-active'
                    : 'ui-appearance-swatch'
                }
                style={{ backgroundColor: preset.hex }}
                onClick={() => onChange(mode, preset.id)}
              />
            )
          })}
        </div>

        <div className="ui-appearance-custom">
          <label className="ui-appearance-custom-label" htmlFor={customInputId}>
            Custom hex
          </label>
          <div className="ui-appearance-custom-row">
            <input
              type="color"
              aria-label="Custom accent color picker"
              className="ui-appearance-color-picker"
              value={activeHex}
              onChange={(event) => {
                const normalized = normalizeHex(event.target.value)
                if (normalized) {
                  setHexDraft(normalized)
                  onChange(mode, normalized)
                }
              }}
            />
            <input
              id={customInputId}
              type="text"
              inputMode="text"
              spellCheck={false}
              maxLength={7}
              aria-label="Custom accent hex code"
              className="ui-input ui-appearance-hex-input"
              value={hexDraft}
              onChange={(event) => {
                const raw = event.target.value
                setHexDraft(raw)
                if (/^#?[0-9a-f]{6}$/i.test(raw.trim())) {
                  const normalized = normalizeHex(raw)
                  if (normalized) onChange(mode, normalized)
                }
              }}
              onBlur={commitHexDraft}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  commitHexDraft()
                }
              }}
            />
          </div>
        </div>
      </div>
    </div>
  )
}
