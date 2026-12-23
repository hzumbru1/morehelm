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

  /** Active working folder path and optional picker shortcut. */
  workingFolder?: string | null
  canPickWorkingFolder?: boolean
  workingFolderBusy?: boolean
  onPickWorkingFolder?: () => void

  /** Per-message reasoning effort level. */
  effort: ComposerEffort
  onEffortChange: (effort: ComposerEffort) => void
  /** Per-message response verbosity / style. */
  responseStyle: ComposerResponseStyle
  onResponseStyleChange: (style: ComposerResponseStyle) => void
  /** Optional hint displayed inside the Effort & Style popover. */
  effortHint?: string
  /** Hide the Tools & Connectors popover button when a surface only wants Effort & Style. */
  hideTools?: boolean
}

const EFFORT_OPTIONS: readonly { value: ComposerEffort; label: string; hint: string }[] = [
  { value: 'low', label: 'Low', hint: 'Faster replies with light reasoning.' },
  { value: 'medium', label: 'Medium', hint: 'Balanced reasoning depth (default).' },
  { value: 'high', label: 'High', hint: 'Deeper multi-step analysis before answering.' },
]

const STYLE_OPTIONS: readonly { value: ComposerResponseStyle; label: string; hint: string }[] = [
  { value: 'concise', label: 'Concise', hint: 'Brief, direct answers without filler.' },
  { value: 'normal', label: 'Normal', hint: 'Balanced clarity and detail (default).' },
  { value: 'detailed', label: 'Detailed', hint: 'Thorough explanations with full context.' },
]

const EFFORT_LABELS: Record<ComposerEffort, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
}

const STYLE_LABELS: Record<ComposerResponseStyle, string> = {
  concise: 'Concise',
  normal: 'Normal',
  detailed: 'Detailed',
}

function shortFolderLabel(folder: string): string {
  const normalized = folder.replace(/\\/g, '/').replace(/\/+$/, '')
  if (!normalized) return folder
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length <= 2) return normalized
  return `…/${parts.slice(-2).join('/')}`
}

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

/**
 * Compact Claude Desktop-style toolbar control group for the chat composer:
 * 1. Tools & Connectors popover (Web Search, Deep Research, Computer Use,
 *    My Chrome, per-chat MCP & hub connectors, and Working folder shortcut).
 * 2. Thinking / Effort & Response Style popover with crisp segmented controls.
 */
export function ComposerControls({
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
  workingFolder,
  canPickWorkingFolder = false,
  workingFolderBusy = false,
  onPickWorkingFolder,
  effort,
  onEffortChange,
  responseStyle,
  onResponseStyleChange,
  effortHint,
  hideTools = false,
}: ComposerControlsProps) {
  const [toolsOpen, setToolsOpen] = useState(false)
  const [effortOpen, setEffortOpen] = useState(false)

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
  const showWorkingFolder = Boolean(
    (workingFolder !== undefined && workingFolder !== null && workingFolder.trim().length > 0) ||
      (canPickWorkingFolder && onPickWorkingFolder),
  )
  const hasAnyToolControls =
    showWebSearch ||
    showDeepResearch ||
    showComputerUse ||
    showBrowserBridge ||
    showConnectors ||
    showWorkingFolder

  const activeToolsCount =
    (webSearchAvailable !== false && webSearchEnabled ? 1 : 0) +
    (deepResearchAvailable && deepResearchEnabled ? 1 : 0) +
    ((computerUseAvailable || computerUseEnabled) && computerUseEnabled ? 1 : 0) +
    ((browserBridgeAvailable || browserBridgeEnabled) && browserBridgeEnabled ? 1 : 0) +
    enabledConnectorsCount

  const isCustomEffortOrStyle = effort !== 'medium' || responseStyle !== 'normal'
  const effortChipLabel =
    responseStyle === 'normal'
      ? `Effort: ${EFFORT_LABELS[effort]}`
      : `Effort: ${EFFORT_LABELS[effort]} · ${STYLE_LABELS[responseStyle]}`

  const activeEffortHint =
    EFFORT_OPTIONS.find((opt) => opt.value === effort)?.hint ?? ''
  const activeStyleHint =
    STYLE_OPTIONS.find((opt) => opt.value === responseStyle)?.hint ?? ''

  return (
    <div className="composer-controls" role="group" aria-label="Composer tools and reasoning controls">
      {!hideTools && hasAnyToolControls ? (
        <Popover
          open={toolsOpen}
          onOpenChange={setToolsOpen}
          side="top"
          align="start"
          ariaLabel="Tools and connectors"
          tooltip="Tools, connectors & working folder"
          tooltipSide="top"
          className="composer-controls-popover"
          trigger={
            <button
              type="button"
              className={activeToolsCount > 0 ? 'composer-chip-btn active' : 'composer-chip-btn'}
              aria-label={
                activeToolsCount > 0
                  ? `Tools and connectors (${activeToolsCount} enabled)`
                  : 'Tools and connectors'
              }
              disabled={disabled}
            >
              <svg
                viewBox="0 0 24 24"
                width="14"
                height="14"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <line x1="4" y1="6" x2="20" y2="6" />
                <line x1="4" y1="12" x2="20" y2="12" />
                <line x1="4" y1="18" x2="20" y2="18" />
                <circle cx="9" cy="6" r="2" fill="currentColor" />
                <circle cx="15" cy="12" r="2" fill="currentColor" />
                <circle cx="11" cy="18" r="2" fill="currentColor" />
              </svg>
              <span className="composer-chip-label">Tools</span>
              {activeToolsCount > 0 ? (
                <Tag tone="accent" className="composer-tools-badge">
                  {activeToolsCount}
                </Tag>
              ) : null}
              <span className="composer-caret" aria-hidden="true">
                ▾
              </span>
            </button>
          }
        >
          <div className="composer-controls-stack">
            <div className="composer-controls-section">
              <div className="composer-controls-section-head">
                <span className="composer-popover-title">Tools &amp; capabilities</span>
                {activeToolsCount > 0 ? (
                  <Tag tone="accent">{activeToolsCount} active</Tag>
                ) : (
                  <Tag tone="neutral">Off</Tag>
                )}
              </div>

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

            {showWorkingFolder ? (
              <div className="composer-controls-section">
                <span className="composer-popover-title">Working folder</span>
                <div className="composer-folder-row">
                  <span
                    className="composer-folder-path"
                    title={workingFolder?.trim() || 'Default workspace folder'}
                  >
                    {workingFolder?.trim()
                      ? shortFolderLabel(workingFolder.trim())
                      : 'Default workspace folder'}
                  </span>
                  {canPickWorkingFolder && onPickWorkingFolder ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={disabled || running || workingFolderBusy}
                      onClick={() => {
                        setToolsOpen(false)
                        onPickWorkingFolder()
                      }}
                    >
                      {workingFolder?.trim() ? 'Change…' : 'Choose…'}
                    </Button>
                  ) : null}
                </div>
              </div>
            ) : null}
          </div>
        </Popover>
      ) : null}

      <Popover
        open={effortOpen}
        onOpenChange={setEffortOpen}
        side="top"
        align="end"
        ariaLabel="Thinking effort and response style"
        tooltip="Thinking effort & response style"
        tooltipSide="top"
        className="composer-controls-popover"
        trigger={
          <button
            type="button"
            className={isCustomEffortOrStyle ? 'composer-chip-btn active' : 'composer-chip-btn'}
            aria-label={`Reasoning effort ${EFFORT_LABELS[effort]}, response style ${STYLE_LABELS[responseStyle]}`}
            disabled={disabled}
          >
            <svg
              viewBox="0 0 24 24"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M12 3v3" />
              <path d="M12 18v3" />
              <path d="M4.93 4.93l2.12 2.12" />
              <path d="M16.95 16.95l2.12 2.12" />
              <path d="M3 12h3" />
              <path d="M18 12h3" />
              <path d="M4.93 19.07l2.12-2.12" />
              <path d="M16.95 7.05l2.12-2.12" />
              <circle cx="12" cy="12" r="3" />
            </svg>
            <span className="composer-chip-label">{effortChipLabel}</span>
            <span className="composer-caret" aria-hidden="true">
              ▾
            </span>
          </button>
        }
      >
        <div className="composer-controls-stack">
          <div className="composer-controls-section">
            <div className="composer-controls-section-head">
              <span className="composer-popover-title">Thinking effort</span>
              <Tag tone={effort === 'medium' ? 'neutral' : 'accent'}>
                {EFFORT_LABELS[effort]}
              </Tag>
            </div>
            <div className="composer-segmented" role="radiogroup" aria-label="Thinking effort">
              {EFFORT_OPTIONS.map((option, index) => {
                const selected = effort === option.value
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={disabled}
                    className={
                      selected ? 'composer-segmented-btn selected' : 'composer-segmented-btn'
                    }
                    onClick={() => onEffortChange(option.value)}
                    onKeyDown={(event) =>
                      handleSegmentedKeyDown(event, EFFORT_OPTIONS, index, onEffortChange)
                    }
                  >
                    {option.label}
                  </button>
                )
              })}
            </div>
            <p className="muted small composer-popover-note">{activeEffortHint}</p>
          </div>

          <div className="composer-controls-section">
            <div className="composer-controls-section-head">
              <span className="composer-popover-title">Response style</span>
              <Tag tone={responseStyle === 'normal' ? 'neutral' : 'accent'}>
                {STYLE_LABELS[responseStyle]}
              </Tag>
            </div>
            <div className="composer-segmented" role="radiogroup" aria-label="Response style">
              {STYLE_OPTIONS.map((option, index) => {
                const selected = responseStyle === option.value
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={disabled}
                    className={
                      selected ? 'composer-segmented-btn selected' : 'composer-segmented-btn'
                    }
                    onClick={() => onResponseStyleChange(option.value)}
                    onKeyDown={(event) =>
                      handleSegmentedKeyDown(event, STYLE_OPTIONS, index, onResponseStyleChange)
                    }
                  >
                    {option.label}
                  </button>
                )
              })}
            </div>
            <p className="muted small composer-popover-note">{activeStyleHint}</p>
          </div>

          {effortHint ? (
            <p className="muted small composer-popover-note">{effortHint}</p>
          ) : null}

          <div className="composer-popover-foot">
            <Button
              variant="ghost"
              size="sm"
              disabled={disabled || !isCustomEffortOrStyle}
              onClick={() => {
                onEffortChange('medium')
                onResponseStyleChange('normal')
              }}
            >
              Reset defaults
            </Button>
          </div>
        </div>
      </Popover>
    </div>
  )
}
