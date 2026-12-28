import { useEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { safeHttpUrl, type Device } from '@morehelm/shared'
import {
  ApiError,
  browserViewBlockReason,
  closeBrowserSession,
  createBrowserSession,
  errorMessage,
} from '../api.js'
import type { BrowserSession } from '../api.js'
import { Banner, EmptyState, Tag } from '../ui/index.js'

interface BrowserPanelProps {
  device: Device
  /** Tab buttons rendered by the shell at the start of the pane header. */
  tabs?: ReactNode
  /** Fills the address field; the person still presses Open. */
  initialUrl?: string
  onClose: () => void
}

/**
 * Remote browser pane for a configured `open-terminal` device.
 *
 * `Open` creates a browser session (`POST /api/devices/:id/browser/sessions`)
 * and embeds the target page in a sandboxed iframe. `viewUrl` is a *view
 * prefix*, not an HTML page: Open Terminal serves pages under
 * `<viewUrl>frame/<scheme>/<encoded host><path>`, so the pane builds that URL itself.
 *
 * The view URL points at the device (Open Terminal's capability-token URL), so
 * the pane warns about mixed content when MoreHelm is served over HTTPS and
 * the device is not. A URL is required because a blank tab has no page to frame.
 *
 * The session is closed through `DELETE /api/devices/:id/browser/sessions/:id`
 * when the pane unmounts (tab close, device switch, logout) and on the explicit
 * "Close session" button.
 */
export function BrowserPanel({ device, tabs, initialUrl = '', onClose }: BrowserPanelProps) {
  const [urlInput, setUrlInput] = useState(initialUrl)
  const [targetUrl, setTargetUrl] = useState('')
  const [session, setSession] = useState<BrowserSession | null>(null)
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState('')
  const [frameKey, setFrameKey] = useState(0)
  const sessionRef = useRef<BrowserSession | null>(null)

  // Keep the ref in sync so the unmount cleanup sees the current session.
  useEffect(() => {
    sessionRef.current = session
  }, [session])

  // Close the remote tab when the pane goes away (tab close / device switch).
  useEffect(() => {
    return () => {
      const current = sessionRef.current
      sessionRef.current = null
      if (current) void closeBrowserSession(device.id, current.sessionId).catch(() => undefined)
    }
  }, [device.id])

  async function handleOpen(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (opening) return

    // A blank tab has no page to frame, so require a real http(s) URL.
    const target = parseTargetUrl(urlInput)
    if (!target) {
      setError('Enter an http(s) URL, e.g. https://example.com')
      return
    }

    setOpening(true)
    setError('')
    try {
      const previous = sessionRef.current
      if (previous) {
        sessionRef.current = null
        setSession(null)
        setTargetUrl('')
        await closeBrowserSession(device.id, previous.sessionId).catch(() => undefined)
      }
      const next = await createBrowserSession(device.id, target.href)
      sessionRef.current = next
      setSession(next)
      setTargetUrl(target.href)
      setUrlInput(target.href)
      setFrameKey((key) => key + 1)
    } catch (err) {
      setError(browserErrorMessage(err))
    } finally {
      setOpening(false)
    }
  }

  async function handleCloseSession() {
    const current = sessionRef.current
    sessionRef.current = null
    setSession(null)
    setTargetUrl('')
    setError('')
    if (!current) return
    try {
      await closeBrowserSession(device.id, current.sessionId)
    } catch (err) {
      setError(browserErrorMessage(err))
    }
  }

  const frameUrl = session ? browserFrameUrl(session.viewUrl, targetUrl) : null
  // On an HTTPS hub page an HTTP device view is blocked as mixed content and
  // can only render blank, so the pane explains that (below) instead of
  // embedding a frame that can never paint.
  const viewBlockReason =
    frameUrl !== null && typeof window !== 'undefined'
      ? browserViewBlockReason(window.location.protocol, frameUrl)
      : null

  // Prefer the page title/URL over the capability view URL (which carries the
  // per-tab token and is only meant for the iframe / "Open in tab" link).
  const label = session ? session.title || session.url || targetUrl : ''

  return (
    <div className="drawer browser-drawer">
      <div className="drawer-header">
        {tabs}
        <strong>Browser</strong>
        <span className="muted small">{device.name}</span>
        {session ? <Tag tone="ok">session open</Tag> : null}
        <span className="spacer" />
        {session ? (
          <button type="button" className="ghost" onClick={() => setFrameKey((key) => key + 1)}>
            Reload frame
          </button>
        ) : null}
        {session ? (
          <button type="button" className="ghost" onClick={() => void handleCloseSession()}>
            Close session
          </button>
        ) : null}
        <button type="button" className="ghost" onClick={onClose}>
          Close
        </button>
      </div>

      <div className="browser-toolbar">
        <form className="url-form" onSubmit={handleOpen}>
          <input
            aria-label="Browser URL"
            className="url-input"
            value={urlInput}
            spellCheck={false}
            autoComplete="off"
            placeholder="https://example.com"
            onChange={(event) => setUrlInput(event.target.value)}
          />
          <button type="submit" className="primary" disabled={opening}>
            {opening ? 'Opening…' : 'Open'}
          </button>
        </form>
        {label ? (
          <span className="browser-label" title={label}>
            {label}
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

      {error ? (
        <Banner tone="danger" className="pane-banner">
          {error}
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
            key={frameKey}
            className="browser-frame"
            src={frameUrl}
            title={session?.title || targetUrl || 'Remote browser'}
            sandbox="allow-same-origin allow-scripts allow-forms allow-popups"
            referrerPolicy="no-referrer"
          />
        ) : (
          <div className="browser-empty">
            <EmptyState
              title={session ? 'No page loaded' : 'Start a remote browser session'}
              description={
                session
                  ? 'This tab has no page to show; enter a URL and click Open.'
                  : `Enter a URL and click Open to start a browser session on ${device.name}. The page runs on the device, not in this server.`
              }
            />
          </div>
        )}
      </div>

      {frameUrl && !viewBlockReason ? (
        <div className="browser-hint small muted">
          Blank frame? The device view URL must be reachable from this browser (same
          Tailscale/network as the device), and some pages refuse to be embedded. Use “Open in
          tab” or reload the frame.
        </div>
      ) : null}
    </div>
  )
}

/** Add a scheme to a bare host; local hostnames default to http. */
function normalizeUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed
  const local = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(?=[:/?#]|$)/i.test(trimmed)
  return `${local ? 'http' : 'https'}://${trimmed}`
}

/** Parse and accept only http(s) targets (the browser proxy cannot frame others). */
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

/**
 * Open Terminal embeds a page under the capability prefix, not at the prefix
 * itself: `<prefix>frame/<scheme>/<encoded host><path><search><hash>`.
 * The prefix ends with `/`, so no extra slash.
 */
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

function browserErrorMessage(err: unknown): string {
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
