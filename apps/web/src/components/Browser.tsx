import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent, MouseEvent, ReactNode, TouchEvent, WheelEvent } from 'react'
import { safeHttpUrl, type Device } from '@morehelm/shared'
import {
  ApiError,
  browserViewBlockReason,
  closeBrowserSession,
  createBrowserSession,
  errorMessage,
} from '../api.js'
import type { BrowserSession } from '../api.js'
import {
  closeAgentBrowserSession,
  createAgentBrowserSession,
  getAgentBrowserAvailability,
  getAgentBrowserConsole,
  handBackAgentBrowser,
  listAgentBrowserSessions,
  mapControlStateBadge,
  navigateAgentBrowser,
  normalizeAgentBrowserUrlInput,
  normalizeViewportPoint,
  openAgentBrowserStream,
  sendAgentBrowserInput,
  sendAgentBrowserNavAction,
  takeOverAgentBrowser,
  type AgentBrowserAvailability,
  type AgentBrowserConsoleEntry,
  type AgentBrowserCursorEvent,
  type AgentBrowserFrameEvent,
  type AgentBrowserSessionSummary,
} from '../agent-browser-api.js'
import { Banner, Button, EmptyState, Icon, StatusDot, Tag } from '../ui/index.js'

interface BrowserPanelProps {
  device: Device
  /** Tab buttons rendered by the shell at the start of the pane header. */
  tabs?: ReactNode
  /** Fills the address field; the person still presses Open. */
  initialUrl?: string
  /** Optional conversation ID to bind Agent Browser sessions cleanly. */
  conversationId?: string
  onClose: () => void
}

type BrowserPaneMode = 'agent' | 'remote-iframe'

function modifierBitmask(event: KeyboardEvent): number {
  return (
    (event.altKey ? 1 : 0) |
    (event.ctrlKey ? 2 : 0) |
    (event.metaKey ? 4 : 0) |
    (event.shiftKey ? 8 : 0)
  )
}

/**
 * Dual-mode Browser pane:
 * 1. **Built-in Agent Browser (default):** streams live ephemeral CDP JPEG
 *    frames over authenticated SSE (works on Desktop & iPhone Safari with zero
 *    extension sideloading or X-Frame-Options blocks), shows live agent cursor
 *    ripples, and supports seamless human **Take over** / **Hand back to agent**
 *    for sign-ins, 2FA, and CAPTCHAs.
 * 2. **Remote iframe (secondary fallback):** embeds the paired Open Terminal
 *    device's browser proxy session directly.
 */
export function BrowserPanel({
  device,
  tabs,
  initialUrl = '',
  conversationId,
  onClose,
}: BrowserPanelProps) {
  const [mode, setMode] = useState<BrowserPaneMode>('agent')
  const [availability, setAvailability] = useState<AgentBrowserAvailability | null>(null)
  const [abSession, setAbSession] = useState<AgentBrowserSessionSummary | null>(null)
  const [abUrlInput, setAbUrlInput] = useState(initialUrl)
  const [abOpening, setAbOpening] = useState(false)
  const [abError, setAbError] = useState('')
  const [abFrame, setAbFrame] = useState<AgentBrowserFrameEvent | null>(null)
  const [abCursor, setAbCursor] = useState<AgentBrowserCursorEvent | null>(null)
  const [abConsoleOpen, setAbConsoleOpen] = useState(false)
  const [abConsoleLogs, setAbConsoleLogs] = useState<AgentBrowserConsoleEntry[]>([])
  const [mobileTypeText, setMobileTypeText] = useState('')
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const touchStartRef = useRef<{ x: number; y: number } | null>(null)
  const cursorTimerRef = useRef<number | null>(null)
  const prevConversationIdRef = useRef<string | undefined>(conversationId)

  // Reset live Agent Browser state cleanly whenever the bound conversation changes.
  useEffect(() => {
    if (prevConversationIdRef.current === conversationId) return
    prevConversationIdRef.current = conversationId
    setAbSession(null)
    setAbFrame(null)
    setAbCursor(null)
    setAbConsoleLogs([])
    setAbError('')
    setAbUrlInput(initialUrl)
  }, [conversationId, initialUrl])

  // Secondary fallback state: Open Terminal remote iframe mode.
  const [remoteUrlInput, setRemoteUrlInput] = useState(initialUrl)
  const [remoteTargetUrl, setRemoteTargetUrl] = useState('')
  const [remoteSession, setRemoteSession] = useState<BrowserSession | null>(null)
  const [remoteOpening, setRemoteOpening] = useState(false)
  const [remoteError, setRemoteError] = useState('')
  const [remoteFrameKey, setRemoteFrameKey] = useState(0)
  const remoteSessionRef = useRef<BrowserSession | null>(null)

  useEffect(() => {
    remoteSessionRef.current = remoteSession
  }, [remoteSession])

  useEffect(() => {
    return () => {
      const current = remoteSessionRef.current
      remoteSessionRef.current = null
      if (current) void closeBrowserSession(device.id, current.sessionId).catch(() => undefined)
      if (cursorTimerRef.current !== null) window.clearTimeout(cursorTimerRef.current)
    }
  }, [device.id])

  // Check host Chromium/Edge availability & attach to any active Agent Browser session.
  useEffect(() => {
    if (mode !== 'agent') return
    let active = true
    void getAgentBrowserAvailability()
      .then((res) => {
        if (active) setAvailability(res)
      })
      .catch(() => {
        if (active) setAvailability({ available: false, browserName: null })
      })

    const syncExisting = () => {
      void listAgentBrowserSessions(conversationId)
        .then((list) => {
          if (!active) return
          const matching = conversationId
            ? list.filter((entry) => entry.conversationId === conversationId)
            : list.filter((entry) => !entry.conversationId)
          const first = matching[0]
          if (first) {
            setAbSession((prev) => (prev?.sessionId === first.sessionId ? prev : first))
            setAbUrlInput((prev) => (prev ? prev : first.url !== 'about:blank' ? first.url : ''))
          }
        })
        .catch(() => undefined)
    }
    syncExisting()
    const poll = window.setInterval(() => {
      if (!abSession) syncExisting()
    }, 4_000)
    return () => {
      active = false
      window.clearInterval(poll)
    }
  }, [mode, conversationId, abSession?.sessionId])

  // Subscribe to the live SSE stream whenever an Agent Browser session is active.
  useEffect(() => {
    if (mode !== 'agent' || !abSession) return
    const stop = openAgentBrowserStream(abSession.sessionId, {
      onStatus: (next) => {
        setAbSession(next)
        if (next.url && next.url !== 'about:blank') {
          setAbUrlInput(next.url)
        }
      },
      onFrame: (frame) => {
        setAbFrame(frame)
      },
      onCursor: (cursor) => {
        setAbCursor(cursor)
        if (cursorTimerRef.current !== null) window.clearTimeout(cursorTimerRef.current)
        cursorTimerRef.current = window.setTimeout(() => setAbCursor(null), 900)
      },
      onClosed: () => {
        setAbSession(null)
        setAbFrame(null)
        setAbCursor(null)
      },
    })
    return () => {
      stop()
    }
  }, [mode, abSession?.sessionId])

  const refreshConsole = useCallback(async (sessionId: string) => {
    try {
      const entries = await getAgentBrowserConsole(sessionId)
      setAbConsoleLogs(entries)
    } catch {
      /* ignore transient fetch errors */
    }
  }, [])

  useEffect(() => {
    if (!abConsoleOpen || !abSession) return
    void refreshConsole(abSession.sessionId)
  }, [abConsoleOpen, abSession?.sessionId, refreshConsole])

  async function handleAgentOpenOrNavigate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (abOpening) return
    const normalized = normalizeAgentBrowserUrlInput(abUrlInput)
    if (!normalized) {
      setAbError('Enter an http:// or https:// URL, e.g. https://example.com')
      return
    }
    setAbOpening(true)
    setAbError('')
    try {
      const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(normalized)
      if (!abSession) {
        const created = await createAgentBrowserSession({
          url: normalized,
          ...(conversationId ? { conversationId } : {}),
          allowLocalhostPreview: isLocal,
        })
        setAbSession(created)
        setAbUrlInput(created.url)
      } else {
        const updated = await navigateAgentBrowser(abSession.sessionId, normalized)
        setAbSession(updated)
        setAbUrlInput(updated.url)
      }
    } catch (err) {
      setAbError(errorMessage(err))
    } finally {
      setAbOpening(false)
    }
  }

  async function handleNavAction(action: 'back' | 'forward' | 'reload') {
    if (!abSession) return
    setAbError('')
    try {
      const updated = await sendAgentBrowserNavAction(abSession.sessionId, action)
      setAbSession(updated)
    } catch (err) {
      setAbError(errorMessage(err))
    }
  }

  async function handleTakeOver() {
    if (!abSession) return
    setAbError('')
    try {
      const updated = await takeOverAgentBrowser(abSession.sessionId)
      setAbSession(updated)
      viewportRef.current?.focus()
    } catch (err) {
      setAbError(errorMessage(err))
    }
  }

  async function handleHandBack() {
    if (!abSession) return
    setAbError('')
    try {
      const updated = await handBackAgentBrowser(abSession.sessionId)
      setAbSession(updated)
    } catch (err) {
      setAbError(errorMessage(err))
    }
  }

  async function handleStopAgentSession() {
    if (!abSession) return
    const targetId = abSession.sessionId
    setAbSession(null)
    setAbFrame(null)
    setAbCursor(null)
    setAbConsoleLogs([])
    setAbError('')
    try {
      await closeAgentBrowserSession(targetId)
    } catch (err) {
      setAbError(errorMessage(err))
    }
  }

  async function handleViewportClick(event: MouseEvent<HTMLDivElement>) {
    if (!abSession || !viewportRef.current) return
    const rect = viewportRef.current.getBoundingClientRect()
    const pt = normalizeViewportPoint(event.clientX, event.clientY, rect, abSession.viewport)
    try {
      if (abSession.controlState !== 'human') {
        const updated = await takeOverAgentBrowser(abSession.sessionId)
        setAbSession(updated)
      }
      viewportRef.current.focus()
      await sendAgentBrowserInput(abSession.sessionId, {
        kind: 'mouse',
        action: event.detail >= 2 ? 'dblclick' : 'click',
        x: pt.x,
        y: pt.y,
        button: event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left',
      })
    } catch (err) {
      setAbError(errorMessage(err))
    }
  }

  function handleViewportWheel(event: WheelEvent<HTMLDivElement>) {
    if (!abSession || abSession.controlState !== 'human' || !viewportRef.current) return
    event.preventDefault()
    const rect = viewportRef.current.getBoundingClientRect()
    const pt = normalizeViewportPoint(event.clientX, event.clientY, rect, abSession.viewport)
    void sendAgentBrowserInput(abSession.sessionId, {
      kind: 'wheel',
      x: pt.x,
      y: pt.y,
      deltaX: event.deltaX,
      deltaY: event.deltaY,
    }).catch(() => undefined)
  }

  function handleViewportTouchStart(event: TouchEvent<HTMLDivElement>) {
    const touch = event.touches[0]
    if (!touch) return
    touchStartRef.current = { x: touch.clientX, y: touch.clientY }
  }

  function handleViewportTouchEnd(event: TouchEvent<HTMLDivElement>) {
    if (!abSession || !viewportRef.current || !touchStartRef.current) return
    const touch = event.changedTouches[0]
    if (!touch) return
    const dx = touchStartRef.current.x - touch.clientX
    const dy = touchStartRef.current.y - touch.clientY
    touchStartRef.current = null
    if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return
    if (abSession.controlState !== 'human') return
    const rect = viewportRef.current.getBoundingClientRect()
    const pt = normalizeViewportPoint(touch.clientX, touch.clientY, rect, abSession.viewport)
    void sendAgentBrowserInput(abSession.sessionId, {
      kind: 'wheel',
      x: pt.x,
      y: pt.y,
      deltaX: dx * 2,
      deltaY: dy * 2,
    }).catch(() => undefined)
  }

  function handleViewportKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!abSession || abSession.controlState !== 'human') return
    if ((event.metaKey || event.ctrlKey) && (event.key === 'r' || event.key === 'w')) return
    event.preventDefault()
    const modifiers = modifierBitmask(event)
    if (event.key.length === 1 && modifiers === 0) {
      void sendAgentBrowserInput(abSession.sessionId, { kind: 'text', text: event.key }).catch(() => undefined)
      return
    }
    void sendAgentBrowserInput(abSession.sessionId, {
      kind: 'key',
      action: 'press',
      key: event.key,
      code: event.code,
      modifiers,
    }).catch(() => undefined)
  }

  async function handleMobileTypeSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!abSession || abSession.controlState !== 'human' || !mobileTypeText) return
    const text = mobileTypeText
    setMobileTypeText('')
    try {
      await sendAgentBrowserInput(abSession.sessionId, { kind: 'text', text })
    } catch (err) {
      setAbError(errorMessage(err))
    }
  }

  // --- Secondary fallback: Open Terminal Remote iframe ---
  async function handleRemoteOpen(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (remoteOpening) return
    const target = parseTargetUrl(remoteUrlInput)
    if (!target) {
      setRemoteError('Enter an http(s) URL, e.g. https://example.com')
      return
    }
    setRemoteOpening(true)
    setRemoteError('')
    try {
      const previous = remoteSessionRef.current
      if (previous) {
        remoteSessionRef.current = null
        setRemoteSession(null)
        setRemoteTargetUrl('')
        await closeBrowserSession(device.id, previous.sessionId).catch(() => undefined)
      }
      const next = await createBrowserSession(device.id, target.href)
      remoteSessionRef.current = next
      setRemoteSession(next)
      setRemoteTargetUrl(target.href)
      setRemoteUrlInput(target.href)
      setRemoteFrameKey((key) => key + 1)
    } catch (err) {
      setRemoteError(remoteBrowserErrorMessage(err))
    } finally {
      setRemoteOpening(false)
    }
  }

  async function handleRemoteCloseSession() {
    const current = remoteSessionRef.current
    remoteSessionRef.current = null
    setRemoteSession(null)
    setRemoteTargetUrl('')
    setRemoteError('')
    if (!current) return
    try {
      await closeBrowserSession(device.id, current.sessionId)
    } catch (err) {
      setRemoteError(remoteBrowserErrorMessage(err))
    }
  }

  const badge = abSession ? mapControlStateBadge(abSession.controlState) : null
  const cursorLeftPct =
    abCursor && abSession && abSession.viewport.width > 0
      ? Math.max(0, Math.min(100, (abCursor.x / abSession.viewport.width) * 100))
      : null
  const cursorTopPct =
    abCursor && abSession && abSession.viewport.height > 0
      ? Math.max(0, Math.min(100, (abCursor.y / abSession.viewport.height) * 100))
      : null
  const consoleErrorCount = abConsoleLogs.filter((e) => e.level === 'error').length

  const frameUrl = remoteSession ? browserFrameUrl(remoteSession.viewUrl, remoteTargetUrl) : null
  const viewBlockReason =
    frameUrl !== null && typeof window !== 'undefined'
      ? browserViewBlockReason(window.location.protocol, frameUrl)
      : null
  const remoteLabel = remoteSession ? remoteSession.title || remoteSession.url || remoteTargetUrl : ''

  return (
    <div className="drawer browser-drawer">
      <div className="drawer-header">
        {tabs}
        <strong>Browser</strong>
        <div className="ab-mode-switch" role="group" aria-label="Browser mode">
          <button
            type="button"
            className={`ab-mode-btn${mode === 'agent' ? ' active' : ''}`}
            aria-pressed={mode === 'agent'}
            onClick={() => setMode('agent')}
          >
            <Icon name="globe" size={13} />
            Agent browser
          </button>
          <button
            type="button"
            className={`ab-mode-btn${mode === 'remote-iframe' ? ' active' : ''}`}
            aria-pressed={mode === 'remote-iframe'}
            onClick={() => setMode('remote-iframe')}
          >
            <Icon name="external-link" size={13} />
            Remote iframe
          </button>
        </div>

        {mode === 'agent' && badge ? (
          <span className={`ab-status-pill tone-${badge.tone}`} aria-live="polite">
            <StatusDot state={badge.dotState} size="sm" />
            {badge.label}
          </span>
        ) : null}
        {mode === 'remote-iframe' && remoteSession ? <Tag tone="ok">session open</Tag> : null}

        <span className="spacer" />

        <div className="ab-header-actions">
          {mode === 'agent' && abSession ? (
            <>
              {abSession.controlState === 'human' ? (
                <Button variant="primary" size="sm" onClick={() => void handleHandBack()}>
                  <Icon name="sparkles" size={13} />
                  Hand back to agent
                </Button>
              ) : (
                <Button variant="primary" size="sm" onClick={() => void handleTakeOver()}>
                  <Icon name="user" size={13} />
                  Take over
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                aria-pressed={abConsoleOpen}
                onClick={() => setAbConsoleOpen((open) => !open)}
              >
                <Icon name="terminal" size={13} />
                Console{consoleErrorCount > 0 ? ` (${consoleErrorCount})` : ''}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => void handleStopAgentSession()}>
                <Icon name="square" size={12} />
                Stop session
              </Button>
            </>
          ) : null}
          {mode === 'remote-iframe' && remoteSession ? (
            <>
              <Button variant="ghost" size="sm" onClick={() => setRemoteFrameKey((k) => k + 1)}>
                Reload frame
              </Button>
              <Button variant="ghost" size="sm" onClick={() => void handleRemoteCloseSession()}>
                Close session
              </Button>
            </>
          ) : null}
          <Button variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>

      {mode === 'agent' ? (
        <>
          <div className="ab-nav-bar">
            <div className="ab-nav-actions">
              <button
                type="button"
                className="ab-nav-btn"
                aria-label="Back"
                title="Back"
                disabled={!abSession || !abSession.canGoBack}
                onClick={() => void handleNavAction('back')}
              >
                <Icon name="arrow-right" size={14} className="ab-icon-flip" />
              </button>
              <button
                type="button"
                className="ab-nav-btn"
                aria-label="Forward"
                title="Forward"
                disabled={!abSession || !abSession.canGoForward}
                onClick={() => void handleNavAction('forward')}
              >
                <Icon name="arrow-right" size={14} />
              </button>
              <button
                type="button"
                className="ab-nav-btn"
                aria-label="Reload page"
                title="Reload page"
                disabled={!abSession}
                onClick={() => void handleNavAction('reload')}
              >
                <Icon name="refresh" size={14} />
              </button>
            </div>

            <form className="ab-url-form" onSubmit={handleAgentOpenOrNavigate}>
              <input
                aria-label="Browser URL"
                className="url-input"
                value={abUrlInput}
                spellCheck={false}
                autoComplete="off"
                placeholder="https://example.com"
                onChange={(event) => setAbUrlInput(event.target.value)}
              />
              <Button type="submit" variant="primary" size="sm" disabled={abOpening}>
                {abOpening ? 'Opening…' : abSession ? 'Go' : 'Open'}
              </Button>
            </form>
          </div>

          {abError ? (
            <Banner tone="danger" className="pane-banner">
              {abError}
            </Banner>
          ) : null}

          {abSession?.controlState === 'needs_human' ? (
            <div className="ab-control-bar tone-warn" role="status">
              <div className="ab-control-copy">
                <Icon name="alert-circle" size={15} />
                <span className="ab-control-text">
                  {abSession.takeoverReason || 'Action needed — click Take over to continue.'}
                </span>
              </div>
              <div className="ab-control-actions">
                <Button variant="primary" size="sm" onClick={() => void handleTakeOver()}>
                  Take over
                </Button>
              </div>
            </div>
          ) : abSession?.controlState === 'human' ? (
            <div className="ab-control-bar tone-ok" role="status">
              <div className="ab-control-copy">
                <Icon name="user" size={14} />
                <span className="ab-control-text">
                  You have control — click, scroll, or type directly in the viewport.
                </span>
              </div>
              <div className="ab-control-actions">
                <Button variant="primary" size="sm" onClick={() => void handleHandBack()}>
                  Hand back to agent
                </Button>
              </div>
            </div>
          ) : abSession?.lastAction ? (
            <div className="ab-control-bar">
              <div className="ab-control-copy">
                <StatusDot state={badge?.dotState ?? 'idle'} size="sm" />
                <span className="ab-control-text">{abSession.lastAction}</span>
              </div>
            </div>
          ) : null}

          {abSession?.controlState === 'human' ? (
            <form className="ab-mobile-type-form" onSubmit={handleMobileTypeSubmit}>
              <input
                aria-label="Send text to browser"
                className="ab-mobile-type-input"
                value={mobileTypeText}
                placeholder="Type text into focused field (touch / mobile keyboard)…"
                onChange={(event) => setMobileTypeText(event.target.value)}
              />
              <Button type="submit" variant="ghost" size="sm" disabled={!mobileTypeText}>
                Type
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() =>
                  void sendAgentBrowserInput(abSession.sessionId, {
                    kind: 'key',
                    action: 'press',
                    key: 'Enter',
                    code: 'Enter',
                  }).catch(() => undefined)
                }
              >
                Enter
              </Button>
            </form>
          ) : null}

          <div className="ab-stage-wrap">
            {abSession ? (
              <div
                ref={viewportRef}
                tabIndex={0}
                role="application"
                aria-label="Live agent browser viewport"
                className={`ab-viewport-frame${
                  abSession.controlState === 'human'
                    ? ' interactive'
                    : abSession.controlState === 'needs_human'
                      ? ' needs-human'
                      : ''
                }`}
                onClick={handleViewportClick}
                onWheel={handleViewportWheel}
                onTouchStart={handleViewportTouchStart}
                onTouchEnd={handleViewportTouchEnd}
                onKeyDown={handleViewportKeyDown}
              >
                {abFrame ? (
                  <img
                    className="ab-viewport-img"
                    src={`data:image/jpeg;base64,${abFrame.dataBase64}`}
                    alt={abSession.title || abSession.url || 'Live agent browser viewport'}
                    draggable={false}
                  />
                ) : (
                  <div className="ab-viewport-waiting">
                    <StatusDot state="working" size="md" />
                    <span>Streaming live browser viewport…</span>
                  </div>
                )}

                {abCursor && cursorLeftPct !== null && cursorTopPct !== null ? (
                  <div
                    className="ab-cursor-indicator"
                    style={{ left: `${cursorLeftPct}%`, top: `${cursorTopPct}%` }}
                  >
                    <span className="ab-cursor-dot" />
                    <span className="ab-cursor-ripple" />
                    {abCursor.label ? <span className="ab-cursor-label">{abCursor.label}</span> : null}
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="browser-empty">
                <EmptyState
                  title={
                    availability?.available === false
                      ? 'No local Chromium browser detected'
                      : 'Built-in Agent Browser'
                  }
                  description={
                    availability?.available === false
                      ? availability.reason ||
                        'Install Chrome, Chromium, Brave, or Edge on the hub host (or switch to Remote iframe above).'
                      : `Enter a URL above or ask the agent to browse a site${
                          availability?.browserName ? ` (${availability.browserName} ready)` : ''
                        }. Ephemeral profile — nothing is saved after the session closes.`
                  }
                />
              </div>
            )}
          </div>

          {abConsoleOpen && abSession ? (
            <div className="ab-console-drawer">
              <div className="ab-console-header">
                <strong>Console ({abConsoleLogs.length})</strong>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void refreshConsole(abSession.sessionId)}
                >
                  Refresh
                </Button>
              </div>
              <div className="ab-console-list">
                {abConsoleLogs.length === 0 ? (
                  <span className="muted">No console entries yet.</span>
                ) : (
                  abConsoleLogs.map((entry, idx) => (
                    <div key={`${entry.timestamp}-${idx}`} className={`ab-console-row level-${entry.level}`}>
                      <span>[{entry.level}]</span>
                      <span>{entry.text}</span>
                    </div>
                  ))
                )}
              </div>
            </div>
          ) : null}

          <div className="ab-footer-hint">
            <span>
              Ephemeral session · frames &amp; inputs are never saved to chat history or audit logs.
            </span>
            {abSession?.title ? <span className="browser-label">{abSession.title}</span> : null}
          </div>
        </>
      ) : (
        <>
          <div className="browser-toolbar">
            <form className="url-form" onSubmit={handleRemoteOpen}>
              <input
                aria-label="Browser URL"
                className="url-input"
                value={remoteUrlInput}
                spellCheck={false}
                autoComplete="off"
                placeholder="https://example.com"
                onChange={(event) => setRemoteUrlInput(event.target.value)}
              />
              <Button type="submit" variant="primary" size="sm" disabled={remoteOpening}>
                {remoteOpening ? 'Opening…' : 'Open'}
              </Button>
            </form>
            {remoteLabel ? (
              <span className="browser-label" title={remoteLabel}>
                {remoteLabel}
              </span>
            ) : null}
            {(() => {
              const safeFrameUrl = safeHttpUrl(frameUrl)
              if (!safeFrameUrl) return null
              return (
                <a
                  className="browser-open-link"
                  href={safeFrameUrl}
                  target="_blank"
                  rel="noreferrer noopener"
                >
                  Open in tab
                </a>
              )
            })()}
          </div>

          {remoteError ? (
            <Banner tone="danger" className="pane-banner">
              {remoteError}
            </Banner>
          ) : null}
          {viewBlockReason ? (
            <Banner tone="warn" className="pane-banner">
              {viewBlockReason}
            </Banner>
          ) : null}

          <div className="browser-body">
            {viewBlockReason ? (
              <div className="browser-empty">
                <EmptyState title="Embedded view blocked" description={viewBlockReason} />
              </div>
            ) : frameUrl ? (
              <iframe
                key={remoteFrameKey}
                className="browser-frame"
                src={frameUrl}
                title={remoteSession?.title || remoteTargetUrl || 'Remote browser'}
                sandbox="allow-same-origin allow-scripts allow-forms allow-popups"
                referrerPolicy="no-referrer"
              />
            ) : (
              <div className="browser-empty">
                <EmptyState
                  title={remoteSession ? 'No page loaded' : 'Start a remote iframe session'}
                  description={
                    remoteSession
                      ? 'This tab has no page to show; enter a URL and click Open.'
                      : `Enter a URL and click Open to embed a browser proxy session on ${device.name}.`
                  }
                />
              </div>
            )}
          </div>

          {frameUrl && !viewBlockReason ? (
            <div className="browser-hint small muted">
              Blank frame? Switch back to “Agent browser” above for live streamed frames without
              iframe or mixed-content restrictions.
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed
  const local = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?=[:/?#]|$)/i.test(trimmed)
  return `${local ? 'http' : 'https'}://${trimmed}`
}

function parseTargetUrl(raw: string): URL | null {
  const normalized = normalizeUrl(raw)
  if (!normalized) return null
  let url: URL
  try {
    url = new URL(normalized)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  return url
}

function browserFrameUrl(prefix: string, target: string): string | null {
  let url: URL
  try {
    url = new URL(target)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const base = prefix.endsWith('/') ? prefix : `${prefix}/`
  const scheme = url.protocol.slice(0, -1)
  return `${base}frame/${scheme}/${encodeURIComponent(url.host)}${url.pathname}${url.search}${url.hash}`
}

function remoteBrowserErrorMessage(err: unknown): string {
  const message = errorMessage(err)
  if (err instanceof ApiError) {
    if (err.status === 400) {
      return `${message} — browser sessions need a configured open-terminal device (base URL and token) and an http(s) URL.`
    }
    if (err.status === 404) return `${message} — the device was not found.`
    if (err.status === 409) {
      return `${message} — the device already has too many browser sessions; close one first.`
    }
    if (err.status === 502) {
      return `${message} — the Open Terminal device did not answer; check its base URL and token.`
    }
  }
  return message
}
