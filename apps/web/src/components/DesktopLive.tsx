import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react'
import type { Device } from '@morehelm/shared'
import {
  desktopStreamFrameAck,
  desktopStreamSocketUrl,
  ensureCsrfToken,
  errorMessage,
  parseDesktopStreamPacket,
} from '../api.js'
import type { DesktopStreamInputFrame, DesktopStreamPacket } from '../api.js'
import { Banner, Button, ButtonGroup, Tag } from '../ui/index.js'
import { onConnectionResumed } from '../connection-recovery.js'

/** How many automatic reconnect attempts before the pane asks for a manual one. */
const MAX_RETRIES = 5
/** Max time (8s) to wait while connecting / before first binary JPEG frame before offering Screenshots fallback. */
const FIRST_FRAME_TIMEOUT_MS = 8_000
/** Upper bound on undecoded packets; the protocol allows one in flight. */
const MAX_QUEUED_PACKETS = 8
/** Window used to compute the displayed frame rate. */
const FPS_SAMPLE_MS = 500

/**
 * Pointer button bitmask used by the desktop protocol:
 * `1` left, `2` right, `4` middle (Open Terminal `native.py`).
 */
const BUTTON_MASKS: Record<number, number> = { 0: 1, 1: 4, 2: 2 }

/**
 * `KeyboardEvent.code` values the device maps to keys (Open Terminal `KEYS`).
 *
 * Modifier keys are included so combinations stay pressed on the device (a
 * forwarded `KeyC` while `ControlLeft` is down is a device-side Ctrl+C), and
 * only known codes are sent so a browser-only key never reaches the device.
 */
const FORWARDED_KEYS: ReadonlySet<string> = buildForwardedKeys()

function buildForwardedKeys(): Set<string> {
  const codes = [
    'Enter',
    'NumpadEnter',
    'Escape',
    'Space',
    'Backspace',
    'Tab',
    'Delete',
    'Insert',
    'Home',
    'End',
    'PageUp',
    'PageDown',
    'ArrowLeft',
    'ArrowRight',
    'ArrowUp',
    'ArrowDown',
    'ShiftLeft',
    'ShiftRight',
    'ControlLeft',
    'ControlRight',
    'AltLeft',
    'AltRight',
    'MetaLeft',
    'MetaRight',
    'CapsLock',
    'Minus',
    'Equal',
    'BracketLeft',
    'BracketRight',
    'Backslash',
    'Semicolon',
    'Quote',
    'Comma',
    'Period',
    'Slash',
    'Backquote',
  ]
  for (let code = 65; code <= 90; code += 1) codes.push(`Key${String.fromCharCode(code)}`)
  for (let digit = 0; digit <= 9; digit += 1) codes.push(`Digit${digit}`)
  for (let fn = 1; fn <= 12; fn += 1) codes.push(`F${fn}`)
  return new Set(codes)
}

interface DesktopLiveProps {
  device: Device
  /** Switch the pane back to the screenshot/action fallback. */
  onUseScreenshots: () => void
}

type StreamStatus = 'connecting' | 'open' | 'closed' | 'error'

interface ScreenSize {
  width: number
  height: number
}

interface StreamStats {
  frames: number
  fps: number
  /** H.264 packets received and ignored (the viewer only decodes JPEG). */
  videos: number
}

/** A decoded JPEG region plus the cleanup its decoder needs. */
interface DecodedRegion {
  source: CanvasImageSource
  release: () => void
}

/** Pointer state kept in a ref so throttled sends never read stale renders. */
interface PointerState {
  buttons: number
  x: number
  y: number
  moveFrame: number
}

/**
 * Live remote desktop pane for a configured `open-terminal` device.
 *
 * Opens the WebSocket at `/api/devices/:id/desktop/stream` (the server proxies
 * and authenticates the device) and paints the binary JPEG region packets onto
 * a canvas sized to the streamed screen:
 *
 *   `[screenW, screenH, left, top, regionW, regionH]` (six big-endian uint16)
 *   followed by the JPEG bytes of that one changed region.
 *
 * Every packet is acknowledged with `{type:"frameAck",window:1,h264:false}`,
 * which also keeps the device on JPEG encoding (an H.264 packet, marked by a
 * zero-sized region, is ignored). Canvas pointer/wheel/key/paste events are
 * translated back into the device's input frames using the streamed screen's
 * natural pixel coordinates.
 *
 * Screenshot/action mode stays the fallback: this pane never talks to the
 * screenshot endpoints, and `onUseScreenshots` hands the device back to the
 * screenshot view (e.g. when the stream cannot open).
 */
export function DesktopLive({ device, onUseScreenshots }: DesktopLiveProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const socketRef = useRef<WebSocket | null>(null)
  const disposedRef = useRef(false)
  const retriesRef = useRef(0)
  const receivedFrameRef = useRef(false)
  const terminalErrorRef = useRef(false)
  const queueRef = useRef<ArrayBuffer[]>([])
  const drainingRef = useRef(false)
  const screenRef = useRef<ScreenSize | null>(null)
  const countersRef = useRef({ frames: 0, windowFrames: 0, windowStart: 0, videos: 0 })
  const pointerRef = useRef<PointerState>({ buttons: 0, x: 0, y: 0, moveFrame: 0 })

  const [status, setStatus] = useState<StreamStatus>('connecting')
  const [stalled, setStalled] = useState(false)
  const [error, setError] = useState('')
  const [screen, setScreen] = useState<ScreenSize | null>(null)
  const [stats, setStats] = useState<StreamStats>({ frames: 0, fps: 0, videos: 0 })
  const [attempt, setAttempt] = useState(0)
  const [pasteText, setPasteText] = useState('')
  const [focused, setFocused] = useState(false)
  const statusRef = useRef<StreamStatus>(status)
  statusRef.current = status

  /* ------------------------------------------------------------ sending ---- */

  const sendFrame = useCallback((frame: DesktopStreamInputFrame) => {
    const socket = socketRef.current
    if (!socket || socket.readyState !== WebSocket.OPEN) return false
    try {
      socket.send(JSON.stringify(frame))
      return true
    } catch {
      // The socket went away between the readyState check and the send.
      return false
    }
  }, [])

  const sendMouse = useCallback(
    (x: number, y: number, buttons: number, scroll: { scrollX?: number; scrollY?: number } = {}) => {
      sendFrame({
        type: 'mouse',
        x,
        y,
        buttons,
        deltaX: 0,
        deltaY: 0,
        scrollX: scroll.scrollX ?? 0,
        scrollY: scroll.scrollY ?? 0,
      })
    },
    [sendFrame],
  )

  const sendKey = useCallback(
    (code: string, down: boolean, shift: boolean) => {
      sendFrame({ type: 'key', code, down, shift })
    },
    [sendFrame],
  )

  /** Send `{type:"release"}` so neither keys nor buttons stay stuck on the device. */
  const releaseInput = useCallback(() => {
    pointerRef.current.buttons = 0
    sendFrame({ type: 'release' })
  }, [sendFrame])

  /* ------------------------------------------------------------ drawing ---- */

  const noteFrame = useCallback(() => {
    const counters = countersRef.current
    const now = performance.now()
    counters.frames += 1
    counters.windowFrames += 1
    if (counters.windowStart === 0) counters.windowStart = now
    // Publish the first frame immediately so the pane stops saying "waiting".
    if (counters.frames === 1) {
      setStats({ frames: 1, fps: 0, videos: counters.videos })
      return
    }
    const elapsed = now - counters.windowStart
    if (elapsed >= FPS_SAMPLE_MS) {
      const fps = Math.round((counters.windowFrames * 1000) / elapsed)
      counters.windowStart = now
      counters.windowFrames = 0
      setStats({ frames: counters.frames, fps, videos: counters.videos })
    }
  }, [])

  /**
   * Size the canvas to the streamed screen (a resolution change clears it) and
   * paint one JPEG region at its natural position.
   */
  const drawRegion = useCallback(
    async (packet: Extract<DesktopStreamPacket, { kind: 'jpeg' }>) => {
      const canvas = canvasRef.current
      if (!canvas) return
      const current = screenRef.current
      if (!current || current.width !== packet.screenWidth || current.height !== packet.screenHeight) {
        canvas.width = packet.screenWidth
        canvas.height = packet.screenHeight
        const next = { width: packet.screenWidth, height: packet.screenHeight }
        screenRef.current = next
        setScreen(next)
        const context = canvas.getContext('2d')
        if (context) {
          context.fillStyle = '#000000'
          context.fillRect(0, 0, canvas.width, canvas.height)
        }
      }

      const context = canvas.getContext('2d')
      if (!context) return
      const region = await decodeJpegRegion(packet.jpeg)
      if (!region) return
      try {
        context.imageSmoothingEnabled = false
        context.drawImage(region.source, packet.left, packet.top)
      } catch {
        // A malformed region must not break the stream loop; it is just dropped.
      } finally {
        region.release()
      }
      noteFrame()
    },
    [noteFrame],
  )

  /** Decode queued packets one at a time, acknowledging each one. */
  const drainQueue = useCallback(async () => {
    if (drainingRef.current) return
    drainingRef.current = true
    try {
      for (;;) {
        const payload = queueRef.current.shift()
        if (!payload) break
        if (disposedRef.current) break
        const packet = parseDesktopStreamPacket(payload)
        if (!packet) {
          // Not a usable packet, but the device still waits for an ack.
          sendFrame(desktopStreamFrameAck(1))
          continue
        }
        if (packet.kind === 'video') {
          // Every ack we send says h264:false, so this is a protocol surprise:
          // count it, drop it, and keep acknowledging so JPEG frames resume.
          countersRef.current.videos += 1
          sendFrame(desktopStreamFrameAck(1))
          continue
        }
        await drawRegion(packet)
        sendFrame(desktopStreamFrameAck(1))
      }
    } finally {
      drainingRef.current = false
    }
  }, [drawRegion, sendFrame])

  const enqueuePacket = useCallback(
    (payload: ArrayBuffer) => {
      const queue = queueRef.current
      queue.push(payload)
      while (queue.length > MAX_QUEUED_PACKETS) {
        queue.shift()
        // A dropped frame must still be acknowledged or the device stalls.
        sendFrame(desktopStreamFrameAck(1))
      }
      void drainQueue()
    },
    [drainQueue, sendFrame],
  )

  /* --------------------------------------------------------- connection ---- */

  // `disposedRef` only ever means "the component is gone": it stops the packet
  // loop after unmount. A connection attempt uses its own `cancelled` flag, so
  // the close event of a replaced socket cannot schedule a spurious reconnect.
  useEffect(() => {
    disposedRef.current = false
    return () => {
      disposedRef.current = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let firstFrameTimer: ReturnType<typeof setTimeout> | undefined
    let socket: WebSocket | undefined

    setStatus('connecting')
    setStalled(false)
    setError('')
    receivedFrameRef.current = false
    terminalErrorRef.current = false
    queueRef.current = []
    screenRef.current = null
    countersRef.current = { frames: 0, windowFrames: 0, windowStart: 0, videos: 0 }
    setScreen(null)
    setStats({ frames: 0, fps: 0, videos: 0 })

    const clearFirstFrameWatchdog = () => {
      if (firstFrameTimer) {
        clearTimeout(firstFrameTimer)
        firstFrameTimer = undefined
      }
    }

    const startFirstFrameWatchdog = (target: WebSocket) => {
      clearFirstFrameWatchdog()
      firstFrameTimer = setTimeout(() => {
        if (cancelled || receivedFrameRef.current || terminalErrorRef.current) return
        terminalErrorRef.current = true
        setStatus('error')
        setStalled(true)
        setError('')
        try {
          target.close(1000, 'first frame timeout')
        } catch {
          // Already closing.
        }
      }, FIRST_FRAME_TIMEOUT_MS)
    }

    // The hub requires the CSRF token on browser WebSocket handshakes
    // (`?csrfToken=` — handshakes cannot carry headers). Fetch it first so
    // the socket URL is populated; if the fetch fails the handshake is
    // rejected and the retry loop below reports it like any other drop.
    void (async () => {
      try {
        await ensureCsrfToken()
      } catch {
        /* handshake will fail closed; retry loop handles it */
      }
      if (cancelled) return

      let created: WebSocket
      try {
        created = new WebSocket(desktopStreamSocketUrl(device.id))
      } catch (err) {
        setStatus('error')
        setError(errorMessage(err))
        return
      }
      socket = created
      created.binaryType = 'arraybuffer'
      socketRef.current = created
      startFirstFrameWatchdog(created)

      const handleServerFrame = (text: string) => {
        let frame: unknown
        try {
          frame = JSON.parse(text)
        } catch {
          return
        }
        if (typeof frame !== 'object' || frame === null) return
        const record = frame as Record<string, unknown>
        if (record.type === 'error') {
          clearFirstFrameWatchdog()
          terminalErrorRef.current = true
          setStatus('error')
          const message = typeof record.message === 'string' ? record.message : ''
          setError(message || 'The live desktop stream reported an error.')
        }
      }

      created.onopen = () => {
        if (cancelled) return
        setStatus('open')
        setError('')
        startFirstFrameWatchdog(created)
      }

      created.onmessage = (event: MessageEvent) => {
        if (cancelled) return
        const data: unknown = event.data
        if (typeof data === 'string') {
          handleServerFrame(data)
          return
        }
        if (data instanceof ArrayBuffer) {
          if (!receivedFrameRef.current) {
            receivedFrameRef.current = true
            retriesRef.current = 0
            setStalled(false)
            clearFirstFrameWatchdog()
          }
          enqueuePacket(data)
        }
      }

      created.onerror = () => {
        if (cancelled) return
        // The close event that follows carries the actionable state; keep a hint
        // in case no close arrives (some proxies drop the socket silently).
        setError((current) => current || 'live desktop connection error')
      }

      created.onclose = (event: CloseEvent) => {
        if (cancelled) return
        clearFirstFrameWatchdog()
        socketRef.current = null
        if (terminalErrorRef.current) {
          setStatus('error')
          return
        }
        const reason = event.reason ? `: ${event.reason}` : ''
        if (retriesRef.current >= MAX_RETRIES) {
          setStatus('error')
          setError(
            (current) =>
              current ||
              `The live desktop stream could not be opened (close code ${event.code}${reason}). ` +
                'The device may be offline or missing desktop capture permissions — switch to Screenshots or retry.',
          )
          return
        }
        retriesRef.current += 1
        setStatus('closed')
        retryTimer = setTimeout(() => {
          setAttempt((value) => value + 1)
        }, Math.min(500 * retriesRef.current, 5000))
      }
    })()

    return () => {
      cancelled = true
      clearFirstFrameWatchdog()
      if (retryTimer) clearTimeout(retryTimer)
      socketRef.current = null
      queueRef.current = []
      try {
        socket?.close(1000, 'pane closed')
      } catch {
        // Already closed.
      }
    }
  }, [device.id, attempt, enqueuePacket])

  /* ------------------------------------------------------------- input ---- */

  const canvasPointFromClient = useCallback((clientX: number, clientY: number) => {
    const canvas = canvasRef.current
    if (!canvas || canvas.width === 0 || canvas.height === 0) return null
    const rect = canvas.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return null
    // The canvas keeps its aspect ratio via CSS, so this maps display pixels to
    // the streamed screen's natural pixels.
    const x = Math.floor(((clientX - rect.left) / rect.width) * canvas.width)
    const y = Math.floor(((clientY - rect.top) / rect.height) * canvas.height)
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return null
    return { x, y }
  }, [])

  /** Natural point for an event, falling back to the last known one (drags out). */
  const pointerPosition = useCallback(
    (clientX: number, clientY: number) =>
      canvasPointFromClient(clientX, clientY) ?? {
        x: pointerRef.current.x,
        y: pointerRef.current.y,
      },
    [canvasPointFromClient],
  )

  function handlePointerDown(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (event.button < 0) return
    const point = canvasPointFromClient(event.clientX, event.clientY)
    if (!point) return
    event.preventDefault()
    const canvas = event.currentTarget
    canvas.focus()
    try {
      canvas.setPointerCapture(event.pointerId)
    } catch {
      // Pointer capture is best-effort (drag outside the canvas).
    }
    const pointer = pointerRef.current
    pointer.buttons |= BUTTON_MASKS[event.button] ?? 0
    pointer.x = point.x
    pointer.y = point.y
    sendMouse(point.x, point.y, pointer.buttons)
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLCanvasElement>) {
    const point = canvasPointFromClient(event.clientX, event.clientY)
    if (!point) return
    const pointer = pointerRef.current
    pointer.x = point.x
    pointer.y = point.y
    if (pointer.moveFrame !== 0) return
    pointer.moveFrame = requestAnimationFrame(() => {
      pointer.moveFrame = 0
      const { x, y, buttons } = pointerRef.current
      sendMouse(x, y, buttons)
    })
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLCanvasElement>) {
    const point = pointerPosition(event.clientX, event.clientY)
    const pointer = pointerRef.current
    pointer.buttons &= ~(BUTTON_MASKS[event.button] ?? 0)
    pointer.x = point.x
    pointer.y = point.y
    try {
      event.currentTarget.releasePointerCapture(event.pointerId)
    } catch {
      // Capture was never taken.
    }
    sendMouse(point.x, point.y, pointer.buttons)
  }

  function handlePointerCancel() {
    const pointer = pointerRef.current
    if (pointer.buttons === 0) return
    pointer.buttons = 0
    sendMouse(pointer.x, pointer.y, 0)
  }

  // Wheel needs a non-passive native listener so the page does not scroll while
  // the pointer is over the live desktop; right-click is kept on the device.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const onWheel = (event: WheelEvent) => {
      const point = canvasPointFromClient(event.clientX, event.clientY)
      if (!point) return
      event.preventDefault()
      const unit =
        event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? Math.max(1, canvas.height) : 1
      const scrollX = Math.round(event.deltaX * unit)
      const scrollY = Math.round(event.deltaY * unit)
      if (scrollX === 0 && scrollY === 0) return
      sendMouse(point.x, point.y, pointerRef.current.buttons, { scrollX, scrollY })
    }
    const onContextMenu = (event: MouseEvent) => event.preventDefault()
    canvas.addEventListener('wheel', onWheel, { passive: false })
    canvas.addEventListener('contextmenu', onContextMenu)
    return () => {
      canvas.removeEventListener('wheel', onWheel)
      canvas.removeEventListener('contextmenu', onContextMenu)
    }
  }, [canvasPointFromClient, sendMouse])

  function handleKeyDown(event: ReactKeyboardEvent<HTMLCanvasElement>) {
    if (!FORWARDED_KEYS.has(event.code)) return
    // Stop the browser from acting on the key (scrolling, tabbing, shortcuts).
    event.preventDefault()
    sendKey(event.code, true, event.shiftKey)
  }

  function handleKeyUp(event: ReactKeyboardEvent<HTMLCanvasElement>) {
    if (!FORWARDED_KEYS.has(event.code)) return
    event.preventDefault()
    sendKey(event.code, false, event.shiftKey)
  }

  function handleCanvasBlur() {
    setFocused(false)
    releaseInput()
  }

  function handlePasteSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!pasteText) return
    if (sendFrame({ type: 'paste', text: pasteText })) setPasteText('')
  }

  // Release anything held when the window loses focus or the tab is hidden, and
  // cancel a pending move frame when the pane unmounts.
  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) releaseInput()
    }
    window.addEventListener('blur', releaseInput)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('blur', releaseInput)
      document.removeEventListener('visibilitychange', onVisibility)
      if (pointerRef.current.moveFrame !== 0) {
        cancelAnimationFrame(pointerRef.current.moveFrame)
        pointerRef.current.moveFrame = 0
      }
    }
  }, [releaseInput])

  const reconnect = useCallback(() => {
    retriesRef.current = 0
    setStalled(false)
    setError('')
    setAttempt((value) => value + 1)
  }, [])

  // Auto-retry cleanly when connectivity returns or the computer wakes from sleep.
  useEffect(() => {
    return onConnectionResumed(() => {
      if (statusRef.current === 'closed' || statusRef.current === 'error' || !receivedFrameRef.current) {
        reconnect()
      }
    })
  }, [reconnect])

  const statusLabel = streamStatusLabel(status)
  const dotClass = status === 'open' ? 'online' : status === 'connecting' ? 'unknown' : 'offline'
  const waitingLabel =
    status === 'connecting'
      ? 'Connecting to the live desktop…'
      : status === 'open'
        ? 'Waiting for the first frame…'
        : status === 'closed'
          ? 'Stream closed — reconnecting…'
          : 'No live picture yet — press Reconnect or use screenshots.'

  return (
    <div className="desktop-live">
      <div className="desktop-live-status">
        <span className={`dot ${dotClass}`} aria-hidden="true" />
        <span className="small" role="status" aria-live="polite">
          {statusLabel}
        </span>
        {screen ? (
          <span className="desktop-meta">
            {screen.width} × {screen.height}
          </span>
        ) : null}
        {status === 'open' ? (
          <span className="desktop-meta">
            {stats.frames === 0
              ? 'waiting for frames…'
              : stats.fps > 0
                ? `${stats.fps} fps · ${stats.frames} frames`
                : `${stats.frames} frames`}
          </span>
        ) : null}
        {stats.videos > 0 ? (
          <Tag tone="warn">{stats.videos} video packets ignored</Tag>
        ) : null}
        <span className="spacer" />
        <button
          type="button"
          className="ghost"
          disabled={status === 'connecting'}
          onClick={reconnect}
        >
          Reconnect
        </button>
        <button type="button" className="ghost" onClick={onUseScreenshots}>
          Use screenshots
        </button>
      </div>

      {stalled ? (
        <Banner
          tone="warn"
          className="pane-banner desktop-stall-banner"
          action={
            <ButtonGroup>
              <Button variant="primary" size="sm" onClick={onUseScreenshots}>
                Use Screenshots instead
              </Button>
              <Button variant="secondary" size="sm" onClick={reconnect}>
                Retry
              </Button>
            </ButtonGroup>
          }
        >
          Live desktop is taking too long to connect — on Windows, background services cannot capture the desktop screen.
        </Banner>
      ) : error ? (
        <Banner
          tone="danger"
          className="pane-banner"
          action={
            <ButtonGroup>
              <Button variant="secondary" size="sm" onClick={reconnect}>
                Retry live stream
              </Button>
              <Button variant="primary" size="sm" onClick={onUseScreenshots}>
                Switch to Screenshots
              </Button>
            </ButtonGroup>
          }
        >
          {error}
        </Banner>
      ) : null}

      <div className="desktop-live-body">
        {/* The canvas size is owned imperatively by the packet renderer
            (resizing it through props would clear the painted regions). */}
        <canvas
          ref={canvasRef}
          className={`desktop-canvas${focused ? ' focused' : ''}`}
          tabIndex={0}
          aria-label="Live remote desktop. Click to focus, then use the mouse and keyboard; a Paste box is below."
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onLostPointerCapture={handlePointerCancel}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onFocus={() => setFocused(true)}
          onBlur={handleCanvasBlur}
        />
        {screen ? null : <p className="empty-hint desktop-live-waiting">{waitingLabel}</p>}
      </div>

      <div className="desktop-live-footer">
        <form className="desktop-form" onSubmit={handlePasteSubmit}>
          <input
            aria-label="Text to paste on the remote desktop"
            value={pasteText}
            autoComplete="off"
            spellCheck={false}
            placeholder="Text to paste"
            onChange={(event) => setPasteText(event.target.value)}
          />
          <button type="submit" disabled={status !== 'open' || !pasteText}>
            Paste
          </button>
        </form>
        <span className="muted small">
          Click the stream to send keys (Ctrl/⌘+V pastes into the box, then press Paste). Use
          screenshots if the stream is unavailable.
        </span>
      </div>
    </div>
  )
}

function streamStatusLabel(status: StreamStatus): string {
  switch (status) {
    case 'connecting':
      return 'connecting…'
    case 'open':
      return 'streaming'
    case 'closed':
      return 'disconnected'
    case 'error':
      return 'error'
  }
}

/**
 * Decode one JPEG region, preferring `createImageBitmap` (off-main-thread, no
 * object URL) and falling back to a blob URL on an `<img>` element. The caller
 * must call `release()` after drawing (an `ImageBitmap` holds GPU memory).
 */
async function decodeJpegRegion(blob: Blob): Promise<DecodedRegion | null> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob)
      return { source: bitmap, release: () => bitmap.close() }
    } catch {
      // Fall through to the <img> decoder (older partial implementations).
    }
  }

  const url = URL.createObjectURL(blob)
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image()
      element.decoding = 'sync'
      element.onload = () => resolve(element)
      element.onerror = () => reject(new Error('could not decode a JPEG desktop region'))
      element.src = url
    })
    return { source: image, release: () => undefined }
  } catch {
    return null
  } finally {
    // Safe once the image has loaded (the decoded pixels are already in memory).
    URL.revokeObjectURL(url)
  }
}
