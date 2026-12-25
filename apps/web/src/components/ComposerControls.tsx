import { useState } from 'react'
import type { KeyboardEvent } from 'react'
import { Banner, Button, Popover, Switch, Tag } from '../ui/index.js'

export type ComposerEffort = 'low' | 'medium' | 'high'
export type ComposerResponseStyle = 'concise' | 'normal' | 'detailed'

export interface ComposerConnectorItem {
  /** Unique identifier (org MCP server name or hub connector key). */
  id: string
  /** Display name rendered in the popover list. */
  name: string
  /** Optional subtitle (e.g. "MCP · local", "Hub connector"). */
  description?: string
  /** Whether this connector is active for the current conversation. */
  enabled: boolean
  /** Disable toggling this individual connector. */
  disabled?: boolean
  /** Optional reason explaining why this connector cannot currently be enabled. */
  unavailableReason?: string
}

export interface ComposerControlsProps {
  /** What can be added to the message, listed first. */
  actions: readonly { label: string; disabled?: boolean; onSelect: () => void }[]

  /** Disable all controls (e.g. archived conversation). */
  disabled?: boolean
  /** True while a run is actively streaming (locks tools that cannot change mid-run). */
  running?: boolean

  /** Built-in Web Search capability & toggle. */
  webSearchAvailable?: boolean
  webSearchEnabled?: boolean
  webSearchBusy?: boolean
  onToggleWebSearch?: (enabled: boolean) => void | Promise<void>

  /** Deep Research toggle / launcher (hidden unless `deepResearchAvailable` is true). */
  deepResearchAvailable?: boolean
  deepResearchEnabled?: boolean
  deepResearchBusy?: boolean
  onToggleDeepResearch?: (enabled: boolean) => void | Promise<void>
  /** Optional shortcut to open the full Deep Research panel. */
  onOpenDeepResearch?: () => void

  /** Computer Use / Desktop GUI control toggle (hidden unless available or enabled). */
  computerUseAvailable?: boolean
  computerUseEnabled?: boolean
  computerUseBusy?: boolean
  onToggleComputerUse?: (enabled: boolean) => void | Promise<void>

  /** Optional My Chrome browser bridge toggle (hidden unless available or enabled). */
  browserBridgeAvailable?: boolean
  browserBridgeEnabled?: boolean
  browserBridgeOnline?: boolean
  browserBridgeBusy?: boolean
  onToggleBrowserBridge?: (enabled: boolean) => void | Promise<void>

  /** Per-chat MCP servers & hub connectors list. */
  connectors?: readonly ComposerConnectorItem[]
  connectorsBusy?: boolean
  /** Optional note shown when connectors are suspended (e.g. Plan mode active). */
  connectorsDisabledNote?: string
  onToggleConnector?: (id: string, enabled: boolean) => void | Promise<void>
  /** Optional callback to open the full MCP & Connectors dialog. */
  onOpenConnectorsDialog?: () => void

  /** Voice mode; absent where the surface has none. */
  voice?: { enabled: boolean; available: boolean; onToggle: () => void }

  /** Response verbosity; absent where the surface does not send one. */
  responseStyle?: ComposerResponseStyle
  onResponseStyleChange?: (style: ComposerResponseStyle) => void
}

export const EFFORT_OPTIONS: readonly { value: ComposerEffort; label: string; hint: string }[] = [
  { value: 'low', label: 'Low', hint: 'Faster replies with light reasoning.' },
  { value: 'medium', label: 'Medium', hint: 'Balanced reasoning depth (default).' },
  { value: 'high', label: 'High', hint: 'Deeper multi-step analysis before answering.' },
]

const STYLE_OPTIONS: readonly { value: ComposerResponseStyle; label: string; hint: string }[] = [
  { value: 'concise', label: 'Concise', hint: 'Brief, direct answers without filler.' },
  { value: 'normal', label: 'Normal', hint: 'Balanced clarity and detail (default).' },
  { value: 'detailed', label: 'Detailed', hint: 'Thorough explanations with full context.' },
]

function handleSegmentedKeyDown<T extends string>(
  event: KeyboardEvent<HTMLButtonElement>,
  options: readonly { value: T }[],
  currentIndex: number,
  onChange: (value: T) => void,
) {
  let nextIndex = -1
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    nextIndex = (currentIndex + 1) % options.length
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    nextIndex = (currentIndex - 1 + options.length) % options.length
  } else if (event.key === 'Home') {
    nextIndex = 0
  } else if (event.key === 'End') {
    nextIndex = options.length - 1
  }
  if (nextIndex >= 0) {
    event.preventDefault()
    const next = options[nextIndex]
    if (next) {
      onChange(next.value)
      const nextEl = event.currentTarget.parentElement?.children[nextIndex]
      if (nextEl instanceof HTMLElement) nextEl.focus()
    }
  }
}

/** One choice out of a few, as a row of buttons with the chosen one explained. */
export function Segmented<T extends string>({
  label,
  options,
  value,
  disabled = false,
  onChange,
}: {
  label: string
  options: readonly { value: T; label: string; hint: string }[]
  value: T
  disabled?: boolean
  onChange: (value: T) => void
}) {
  return (
    <div className="composer-controls-section">
      <span className="composer-popover-title">{label}</span>
      <div className="composer-segmented" role="radiogroup" aria-label={label}>
        {options.map((option, index) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={value === option.value}
            disabled={disabled}
            className={value === option.value ? 'composer-segmented-btn selected' : 'composer-segmented-btn'}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => handleSegmentedKeyDown(event, options, index, onChange)}
          >
            {option.label}
          </button>
        ))}
      </div>
      <p className="muted small composer-popover-note">{options.find((option) => option.value === value)?.hint}</p>
    </div>
  )
}

/**
 * The message box's + menu: things to add to the message, then the tools the
 * agent may use, then how it should answer.
 */
export function ComposerControls({
  actions,
  disabled = false,
  running = false,
  webSearchAvailable,
  webSearchEnabled = false,
  webSearchBusy = false,
  onToggleWebSearch,
  deepResearchAvailable = false,
  deepResearchEnabled = false,
  deepResearchBusy = false,
  onToggleDeepResearch,
  onOpenDeepResearch,
  computerUseAvailable = false,
  computerUseEnabled = false,
  computerUseBusy = false,
  onToggleComputerUse,
  browserBridgeAvailable = false,
  browserBridgeEnabled = false,
  browserBridgeOnline = false,
  browserBridgeBusy = false,
  onToggleBrowserBridge,
  connectors,
  connectorsBusy = false,
  connectorsDisabledNote,
  onToggleConnector,
  onOpenConnectorsDialog,
  voice,
  responseStyle,
  onResponseStyleChange,
}: ComposerControlsProps) {
  const [toolsOpen, setToolsOpen] = useState(false)

  const connectorList = connectors ?? []
  const connectorsSuspended = Boolean(connectorsDisabledNote)
  const enabledConnectorsCount = connectorsSuspended
    ? 0
    : connectorList.filter((item) => item.enabled).length

  const showWebSearch = Boolean(onToggleWebSearch || webSearchAvailable)
  const showDeepResearch = Boolean(
    deepResearchAvailable && (onToggleDeepResearch || onOpenDeepResearch),
  )
  const showComputerUse = Boolean(
    (computerUseAvailable || computerUseEnabled) && onToggleComputerUse,
  )
  const showBrowserBridge = Boolean(
    (browserBridgeAvailable || browserBridgeEnabled) && onToggleBrowserBridge,
  )
  const showConnectors = Boolean(
    connectors !== undefined && (connectorList.length > 0 || onOpenConnectorsDialog),
  )
  const hasAnyToolControls =
    showWebSearch ||
    showDeepResearch ||
    showComputerUse ||
    showBrowserBridge ||
    Boolean(voice)

  return (
    <Popover
      open={toolsOpen}
      onOpenChange={setToolsOpen}
      side="top"
      align="start"
      ariaLabel="Add to message and tools"
      className="composer-controls-popover"
      trigger={
        <button
          type="button"
          className="composer-icon-btn ghost"
          aria-label="Add attachment or option"
          title="Add files, tools and options"
          disabled={disabled}
        >
          <svg
            viewBox="0 0 24 24"
            width="16"
            height="16"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <path d="M12 5v14M5 12h14" />
          </svg>
        </button>
      }
    >
      <div className="composer-controls-stack">
        <ul className="composer-popover-list">
          {actions.map((action) => (
            <li key={action.label}>
              <button
                type="button"
                className="composer-popover-item"
                disabled={action.disabled}
                onClick={() => {
                  setToolsOpen(false)
                  action.onSelect()
                }}
              >
                {action.label}
              </button>
            </li>
          ))}
        </ul>
        {hasAnyToolControls ? (
          <>
            <div className="composer-controls-section">
              <span className="composer-popover-title">Tools</span>
              {showWebSearch ? (
                <Switch
                  checked={webSearchAvailable !== false && webSearchEnabled}
                  onCheckedChange={(checked) => {
                    void onToggleWebSearch?.(checked)
                  }}
                  disabled={
                    disabled ||
                    running ||
                    webSearchBusy ||
                    webSearchAvailable === false ||
                    !onToggleWebSearch
                  }
                  label="Web search"
                  description={
                    webSearchAvailable === false
                      ? 'Configure SearXNG, Brave, or Tavily in Settings'
                      : 'Search the web for up-to-date answers'
                  }
                />
              ) : null}

              {showDeepResearch ? (
                onToggleDeepResearch ? (
                  <Switch
                    checked={deepResearchEnabled}
                    onCheckedChange={(checked) => {
                      void onToggleDeepResearch(checked)
                    }}
                    disabled={disabled || running || deepResearchBusy}
                    label="Deep research"
                    description="Multi-source investigation with a report artifact"
                  />
                ) : (
                  <div className="composer-controls-section-head">
                    <div className="composer-controls-copy">
                      <span className="composer-popover-title">Deep research</span>
                      <p className="muted small composer-popover-note">
                        Multi-source investigation with a report artifact
                      </p>
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={disabled || running}
                      onClick={() => {
                        setToolsOpen(false)
                        onOpenDeepResearch?.()
                      }}
                    >
                      Open…
                    </Button>
                  </div>
                )
              ) : null}

              {showComputerUse ? (
                <Switch
                  checked={computerUseEnabled}
                  onCheckedChange={(checked) => {
                    void onToggleComputerUse?.(checked)
                  }}
                  disabled={disabled || computerUseBusy || (running && !computerUseEnabled)}
                  label="Computer use"
                  description="Operate desktop GUI apps on this computer"
                />
              ) : null}

              {showBrowserBridge ? (
                <Switch
                  checked={browserBridgeEnabled}
                  onCheckedChange={(checked) => {
                    void onToggleBrowserBridge?.(checked)
                  }}
                  disabled={disabled || browserBridgeBusy || (running && !browserBridgeEnabled)}
                  label="My Chrome"
                  description={
                    browserBridgeOnline
                      ? 'Inspect and act on approved Chrome tabs'
                      : 'Paired extension is currently offline'
                  }
                />
              ) : null}

              {voice ? (
                <Switch
                  checked={voice.enabled}
                  onCheckedChange={voice.onToggle}
                  disabled={disabled || !voice.available}
                  label="Voice mode"
                  description={
                    voice.available
                      ? 'Speaks finished replies aloud'
                      : 'Needs a browser with speech, or text-to-speech on the hub'
                  }
                />
              ) : null}
            </div>

            {showConnectors ? (
              <div className="composer-controls-section">
                <div className="composer-controls-section-head">
                  <span className="composer-popover-title">MCP &amp; connectors</span>
                  <Tag tone={enabledConnectorsCount > 0 ? 'accent' : 'neutral'}>
                    {enabledConnectorsCount}/{connectorList.length}
                  </Tag>
                </div>

                {connectorsDisabledNote ? (
                  <Banner tone="warn">{connectorsDisabledNote}</Banner>
                ) : null}

                {connectorList.length > 0 ? (
                  <div className="composer-connectors-list">
                    {connectorList.map((item) => {
                      const rowDisabled =
                        disabled ||
                        running ||
                        connectorsBusy ||
                        connectorsSuspended ||
                        Boolean(item.disabled) ||
                        !onToggleConnector ||
                        (Boolean(item.unavailableReason) && !item.enabled)
                      const desc = item.unavailableReason
                        ? `Unavailable — ${item.unavailableReason}`
                        : item.description
                      return (
                        <Switch
                          key={item.id}
                          checked={item.enabled}
                          onCheckedChange={(checked) => {
                            void onToggleConnector?.(item.id, checked)
                          }}
                          disabled={rowDisabled}
                          label={item.name}
                          description={desc}
                        />
                      )
                    })}
                  </div>
                ) : (
                  <p className="muted small composer-popover-note">
                    No MCP servers or connectors configured yet.
                  </p>
                )}

                {onOpenConnectorsDialog ? (
                  <div className="composer-popover-foot">
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={disabled || connectorsBusy}
                      onClick={() => {
                        setToolsOpen(false)
                        onOpenConnectorsDialog()
                      }}
                    >
                      Manage connectors…
                    </Button>
                    {showDeepResearch && onToggleDeepResearch && onOpenDeepResearch ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={disabled}
                        onClick={() => {
                          setToolsOpen(false)
                          onOpenDeepResearch()
                        }}
                      >
                        Research panel…
                      </Button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

          </>
        ) : null}
        {responseStyle && onResponseStyleChange ? (
          <Segmented
            label="Response style"
            options={STYLE_OPTIONS}
            value={responseStyle}
            disabled={disabled}
            onChange={onResponseStyleChange}
          />
        ) : null}
      </div>
    </Popover>
  )
}
