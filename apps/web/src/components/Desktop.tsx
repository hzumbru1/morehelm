import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent, MouseEvent as ReactMouseEvent, ReactNode, SyntheticEvent } from 'react'
import type { Device } from '@overseeker/shared'
import {
  ApiError,
  desktopErrorMessage,
  errorMessage,
  getDesktopScreenshot,
  getDesktopStatus,
  postDesktopActions,
} from '../api.js'
import type { DesktopAction, DesktopImage, DesktopStatus } from '../api.js'
import { DesktopLive } from './DesktopLive.js'
import { Banner, EmptyState, Tag } from '../ui/index.js'

interface DesktopPanelProps {
  device: Device
  /** Tab buttons rendered by the shell at the start of the pane header. */
  tabs?: ReactNode
  onClose: () => void
}

/** Quick key combos offered as buttons; the free-form input accepts any combo. */
const QUICK_KEYS = ['Return', 'Tab', 'Escape', 'ctrl+c', 'ctrl+l']

/** Delay before a single click is sent, so a double-click does not click twice. */
const CLICK_DELAY_MS = 220

/**
 * Remote desktop pane for a configured `open-terminal` device.
 *
 * Two modes share the pane:
 *
 * - **Screenshot / actions (default, the fallback):** loads `GET …/desktop/status`
 *   (dimensions/transport) and `GET …/desktop/screenshot` (PNG), maps clicks on
 *   the scaled image back to the screenshot's natural pixel coordinates, and
 *   posts them as actions to `POST …/desktop/actions`. Text and key combos go
 *   through the same endpoint; each action reply is a fresh screenshot.
 * - **Live (the `Live` toggle):** hands the pane to `DesktopLive`, which streams
 *   JPEG regions over the WebSocket at `/api/devices/:id/desktop/stream` and
 *   sends pointer/key/paste input directly. Screenshot mode stays one click away
 *   (`Use screenshots` inside the live view) for a device or server that cannot
 *   stream.
 */
export function DesktopPanel({ device, tabs, onClose }: DesktopPanelProps) {
  const [status, setStatus] = useState<DesktopStatus | null>(null)
  const [shot, setShot] = useState<DesktopImage | null>(null)
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [actionError, setActionError] = useState('')
  const [typedText, setTypedText] = useState('')
  const [keyCombo, setKeyCombo] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  /** Live mode streams JPEG regions over a WebSocket; off keeps screenshot/actions. */
  const [live, setLive] = useState(false)
  /** Bumped to remount the live viewer (reconnect) without leaving live mode. */
  const [liveKey, setLiveKey] = useState(0)

  const shotRef = useRef<DesktopImage | null>(null)
  const clickTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const applyShot = useCallback((next: DesktopImage) => {
    const previous = shotRef.current
    shotRef.current = next
    setShot(next)
    if (previous && previous.revocable && previous.url !== next.url) {
      URL.revokeObjectURL(previous.url)
    }
  }, [])

  // Load status + first screenshot (and on Refresh).
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    Promise.all([getDesktopStatus(device.id), getDesktopScreenshot(device.id)])
      .then(([nextStatus, nextImage]) => {
        if (cancelled) {
          if (nextImage.revocable) URL.revokeObjectURL(nextImage.url)
          return
        }
        setStatus(nextStatus)
        applyShot(nextImage)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(desktopErrorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [device.id, reloadKey, applyShot])

  // Release the object URL and any pending click when the pane closes.
  useEffect(() => {
    return () => {
      if (clickTimer.current) clearTimeout(clickTimer.current)
      clickTimer.current = null
      const current = shotRef.current
      shotRef.current = null
      if (current?.revocable) URL.revokeObjectURL(current.url)
    }
  }, [])

  /** Post actions and swap in the returned screenshot (or refetch when JSON). */
  async function runActions(actions: DesktopAction[]): Promise<boolean> {
    if (busy) return false
    setBusy(true)
    setActionError('')
    try {
      const next = await postDesktopActions(device.id, actions)
      applyShot(next ?? (await getDesktopScreenshot(device.id)))
      return true
    } catch (err) {
      setActionError(desktopErrorMessage(err))
      // An action may have partially run; try to show the current screen anyway.
      try {
        applyShot(await getDesktopScreenshot(device.id))
      } catch {
        /* keep the previous frame */
      }
      return false
    } finally {
      setBusy(false)
    }
  }

  function handleImageClick(event: ReactMouseEvent<HTMLImageElement>) {
    if (busy) return
    const point = imagePoint(event, status)
    if (!point) return
    if (clickTimer.current) clearTimeout(clickTimer.current)
    clickTimer.current = setTimeout(() => {
      clickTimer.current = null
      void runActions([{ action: 'click', x: point.x, y: point.y }])
    }, CLICK_DELAY_MS)
  }

  function handleImageDoubleClick(event: ReactMouseEvent<HTMLImageElement>) {
    if (busy) return
    if (clickTimer.current) {
      clearTimeout(clickTimer.current)
      clickTimer.current = null
    }
    const point = imagePoint(event, status)
    if (!point) return
    void runActions([{ action: 'double_click', x: point.x, y: point.y }])
  }

  async function handleTypeSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = typedText
    if (!text || busy) return
    if (await runActions([{ action: 'type', text }])) setTypedText('')
  }

  async function handleKeySubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    await sendKey(keyCombo)
  }

  async function sendKey(combo: string) {
    const key = combo.trim()
    if (!key || busy) return
    if (!/^[A-Za-z0-9_+]+$/.test(key)) {
      setActionError('Key combos use letters, digits, "_" and "+" — e.g. Return, ctrl+c, command+l.')
      return
    }
    if (await runActions([{ action: 'key', key }])) setKeyCombo('')
  }

  /** Refresh the screenshot, or reopen the live stream when live mode is on. */
  function handleRefresh() {
    if (live) {
      setLiveKey((key) => key + 1)
      return
    }
    setReloadKey((key) => key + 1)
  }

  const width = status?.width ?? naturalSize?.width
  const height = status?.height ?? naturalSize?.height
  const dimensions = width && height ? `${width} × ${height}` : 'unknown size'
  const unavailable = status?.available === false

  return (
    <div className="drawer desktop-drawer">
      <div className="drawer-header">
        {tabs}
        <strong>Desktop</strong>
        <span className="muted small">{device.name}</span>
        <span className="desktop-meta">{dimensions}</span>
        {status?.transport ? <Tag tone="neutral">{status.transport}</Tag> : null}
        {!live && busy ? <Tag tone="warn">sending…</Tag> : null}
        <span className="spacer" />
        <button
          type="button"
          className={`ghost desktop-live-toggle${live ? ' active' : ''}`}
          aria-pressed={live}
          title={
            live
              ? 'Switch back to the screenshot + action desktop'
              : 'Stream the desktop live over a WebSocket (JPEG regions)'
          }
          onClick={() => setLive((value) => !value)}
        >
          {live ? 'Screenshots' : 'Live'}
        </button>
        <button type="button" className="ghost" disabled={loading} onClick={handleRefresh}>
          {!live && loading ? 'Refreshing…' : 'Refresh'}
        </button>
        <button type="button" className="ghost" onClick={onClose}>
          Close
        </button>
      </div>

      {live ? (
        <DesktopLive
          key={`live-${device.id}-${liveKey}`}
          device={device}
          onUseScreenshots={() => setLive(false)}
        />
      ) : (
        <>
          <div className="desktop-controls">
            <form className="desktop-form" onSubmit={handleTypeSubmit}>
              <input
                aria-label="Text to type on the remote desktop"
                value={typedText}
                autoComplete="off"
                placeholder="Text to type"
                onChange={(event) => setTypedText(event.target.value)}
              />
              <button type="submit" disabled={busy || !typedText}>
                Type
              </button>
            </form>
            <form className="desktop-form" onSubmit={handleKeySubmit}>
              <input
                aria-label="Key combination"
                value={keyCombo}
                autoComplete="off"
                spellCheck={false}
                placeholder="Key combo, e.g. Return / ctrl+c"
                onChange={(event) => setKeyCombo(event.target.value)}
              />
              <button type="submit" disabled={busy || !keyCombo.trim()}>
                Press
              </button>
            </form>
            <div className="desktop-quick-keys">
              {QUICK_KEYS.map((key) => (
                <button
                  key={key}
                  type="button"
                  className="ghost"
                  disabled={busy}
                  onClick={() => void sendKey(key)}
                >
                  {key}
                </button>
              ))}
            </div>
          </div>

          {error ? (
            <Banner tone="danger" className="pane-banner">
              {error}
            </Banner>
          ) : null}
          {unavailable ? (
            <Banner tone="warn" className="pane-banner">
              The device reports no usable desktop{status?.reason ? `: ${status.reason}` : '.'}
            </Banner>
          ) : null}
          {actionError ? (
            <Banner tone="danger" className="pane-banner">
              {actionError}
            </Banner>
          ) : null}

          <div className="desktop-body">
            {shot ? (
              <img
                className={`desktop-frame${busy ? ' busy' : ''}`}
                src={shot.url}
                alt="Remote desktop screenshot"
                draggable={false}
                onLoad={(event: SyntheticEvent<HTMLImageElement>) => {
                  const image = event.currentTarget
                  if (image.naturalWidth > 0 && image.naturalHeight > 0) {
                    setNaturalSize({ width: image.naturalWidth, height: image.naturalHeight })
                  }
                }}
                onClick={handleImageClick}
                onDoubleClick={handleImageDoubleClick}
              />
            ) : (
              <EmptyState
                title={loading ? 'Loading desktop…' : 'No desktop screenshot yet'}
                description={
                  loading
                    ? 'Loading the device desktop…'
                    : 'No desktop screenshot yet — press Refresh.'
                }
              />
            )}
          </div>

          <div className="desktop-hint small muted">
            Click or double-click the image to send mouse actions at the screenshot coordinates.
            Type text or press keys for keyboard input; every action refreshes the image.
          </div>
        </>
      )}
    </div>
  )
}

/**
 * Map a click on the scaled `<img>` to natural screenshot pixels.
 *
 * The element keeps the image's aspect ratio, but the letterbox-safe math also
 * covers any future `object-fit: contain` styling.
 */
function imagePoint(
  event: ReactMouseEvent<HTMLImageElement>,
  status: DesktopStatus | null,
): { x: number; y: number } | null {
  const image = event.currentTarget
  const rect = image.getBoundingClientRect()
  const width = image.naturalWidth || status?.width || 0
  const height = image.naturalHeight || status?.height || 0
  if (!width || !height || rect.width <= 0 || rect.height <= 0) return null

  const scale = Math.min(rect.width / width, rect.height / height)
  if (!Number.isFinite(scale) || scale <= 0) return null
  const offsetX = (rect.width - width * scale) / 2
  const offsetY = (rect.height - height * scale) / 2
  const x = (event.clientX - rect.left - offsetX) / scale
  const y = (event.clientY - rect.top - offsetY) / scale
  if (x < 0 || y < 0 || x >= width || y >= height) return null
  return { x: Math.floor(x), y: Math.floor(y) }
}
