import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent, MouseEvent as ReactMouseEvent, ReactNode, SyntheticEvent } from 'react'
import type { Device } from '@morehelm/shared'
import {
  desktopErrorMessage,
  getDesktopScreenshot,
  getDesktopStatus,
  postDesktopActions,
} from '../api.js'
import type { DesktopAction, DesktopImage, DesktopStatus } from '../api.js'
import { DesktopLive } from './DesktopLive.js'
import { Banner, Button, ButtonGroup, EmptyState, Tag } from '../ui/index.js'

type ExtendedDesktopStatus = DesktopStatus & {
  liveStream?: boolean
}

function desktopPlatformGuidance(status: ExtendedDesktopStatus | null): string {
  const platform = (status?.platform ?? '').toLowerCase()
  if (platform.includes('darwin') || platform.includes('mac')) {
    return 'Check macOS Screen Recording and Accessibility permissions for Open Terminal.'
  }
  if (platform.includes('win')) {
    return 'Ensure Open Terminal is running in your interactive desktop session with desktop capture enabled.'
  }
  if (platform.includes('linux')) {
    return 'Ensure Open Terminal has a working X11/VNC desktop capture stack (Xtigervnc/xdotool/scrot).'
  }
  return 'Check Open Terminal desktop capture permissions (macOS Screen Recording or Windows interactive desktop session).'
}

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
  const [status, setStatus] = useState<ExtendedDesktopStatus | null>(null)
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

  // Load status + first screenshot (and on Refresh). Using allSettled ensures
  // status metadata (including `available: false`, `liveStream: false`, and
  // platform/reason) is always captured even when screenshot capture fails.
  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    void Promise.allSettled([getDesktopStatus(device.id), getDesktopScreenshot(device.id)])
      .then(([statusResult, shotResult]) => {
        if (cancelled) {
          if (shotResult.status === 'fulfilled' && shotResult.value.revocable) {
            URL.revokeObjectURL(shotResult.value.url)
          }
          return
        }
        const resolvedStatus =
          statusResult.status === 'fulfilled'
            ? (statusResult.value as ExtendedDesktopStatus)
            : null
        if (resolvedStatus) setStatus(resolvedStatus)
        if (shotResult.status === 'fulfilled') {
          applyShot(shotResult.value)
        }
        if (statusResult.status === 'rejected' && shotResult.status === 'rejected') {
          setError(desktopErrorMessage(shotResult.reason))
        } else if (shotResult.status === 'rejected') {
          const isAlreadyUnavailable = resolvedStatus?.available === false
          if (!isAlreadyUnavailable) {
            setError(desktopErrorMessage(shotResult.reason))
          }
        }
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

  /** Refresh the screenshot, re-check blocked status, or reopen the live stream. */
  function handleRefresh() {
    if (live && !liveBlockedReason) {
      setLiveKey((key) => key + 1)
      return
    }
    setReloadKey((key) => key + 1)
  }

  const width = status?.width ?? naturalSize?.width
  const height = status?.height ?? naturalSize?.height
  const dimensions = width && height ? `${width} × ${height}` : null
  const unavailable = status?.available === false
  const liveStreamUnsupported = status?.liveStream === false
  const liveBlockedReason = unavailable
    ? `${status?.reason ? `${status.reason}. ` : 'This computer reports no usable desktop right now. '}${desktopPlatformGuidance(status)}`
    : liveStreamUnsupported
      ? `${status?.reason ? `${status.reason}. ` : 'Live streaming is not enabled on this computer. '}${desktopPlatformGuidance(status)}`
      : ''

  return (
    <div className="drawer desktop-drawer">
      <div className="drawer-header">
        {tabs}
        <strong>Desktop</strong>
        <span className="muted small">{device.name}</span>
        {dimensions ? <span className="desktop-meta">{dimensions}</span> : null}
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
              : liveBlockedReason || 'Stream the desktop live over a WebSocket (JPEG regions)'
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
        liveBlockedReason ? (
          <div className="desktop-body">
            <Banner
              tone="warn"
              className="pane-banner"
              action={
                <ButtonGroup>
                  <Button variant="secondary" size="sm" onClick={() => setReloadKey((k) => k + 1)}>
                    Check again
                  </Button>
                  <Button variant="primary" size="sm" onClick={() => setLive(false)}>
                    Switch to Screenshots
                  </Button>
                </ButtonGroup>
              }
            >
              {liveBlockedReason}
            </Banner>
          </div>
        ) : (
          <DesktopLive
            key={`live-${device.id}-${liveKey}`}
            device={device}
            onUseScreenshots={() => setLive(false)}
          />
        )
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
              {status?.reason
                ? `Desktop unavailable: ${status.reason}. `
                : 'This computer reports no usable desktop right now. '}
              {desktopPlatformGuidance(status)}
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
