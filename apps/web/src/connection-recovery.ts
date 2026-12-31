/**
 * Sleep/wake, tab-resume, and network-switch connection recovery engine.
 *
 * Pure helpers are exported alongside the `useConnectionRecovery` React hook so
 * unit tests can verify wake-gap detection, hidden-return thresholds, backoff +
 * jitter math, `/health` probing, and `morehelm:connection-resumed` dispatch
 * directly under `node --test`.
 */
import { useCallback, useEffect, useRef, useState } from 'react'

/** Monotonic interval used to detect OS sleep/wake clock jumps. */
export const WALL_CLOCK_TICK_MS = 5_000
/** Elapsed wall-clock gap on a 5s tick that signals the computer woke from sleep. */
export const WAKE_GAP_THRESHOLD_MS = 15_000
/** Hidden duration threshold before returning to foreground triggers a resume probe. */
export const HIDDEN_RETURN_THRESHOLD_MS = 10_000
/** Minimum spacing between focus-triggered reachability checks. */
export const FOCUS_DEBOUNCE_MS = 1_500
/** Default same-origin health endpoint that bypasses service-worker runtime caching and works through Vite's `/api` proxy. */
export const HEALTH_CHECK_URL = '/api/health'
/** Timeout for the lightweight `GET /api/health` reachability check. */
export const HEALTH_CHECK_TIMEOUT_MS = 2_500
/** Canonical exponential backoff steps when disconnected (1s -> 2s -> 4s -> 8s -> 15s cap). */
export const RECONNECT_BACKOFF_STEPS_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const
/** Maximum reconnect backoff delay cap. */
export const MAX_RECONNECT_BACKOFF_MS = 15_000
/** Window CustomEvent dispatched whenever connectivity recovers or wakes from sleep. */
export const CONNECTION_RESUMED_EVENT = 'morehelm:connection-resumed'

export type ConnectionResumeReason = 'wake' | 'online' | 'visibility' | 'focus' | 'reconnect'

export interface ConnectionResumedDetail {
  reason: ConnectionResumeReason
  timestamp: number
}

export type HubHealthProbeResult = 'ok' | 'auth_required' | 'unreachable'

export type HubConnectionStatus = 'connected' | 'reconnecting' | 'offline' | 'auth_required'

export interface ConnectionRecoveryState {
  status: HubConnectionStatus
  reconnectAttempt: number
  lastWakeAt: number | null
  lastRecoveredAt: number | null
  /** Run an immediate `/api/health` reachability check (resets pending backoff). */
  checkNow: () => Promise<HubHealthProbeResult>
}

export interface UseConnectionRecoveryOptions {
  /** Disable background listeners/timers when unauthenticated or in tests. */
  enabled?: boolean
  /** Override `/health` URL (default `/health`). */
  healthUrl?: string
  /** Optional callback fired alongside `morehelm:connection-resumed`. */
  onResumed?: (detail: ConnectionResumedDetail) => void
}

/**
 * True when a 5s monotonic tick observes >15s of wall-clock time elapsed,
 * indicating the machine slept or the browser froze the tab.
 */
export function detectWallClockWakeGap(
  lastTickMs: number,
  nowMs: number,
  thresholdMs = WAKE_GAP_THRESHOLD_MS,
): boolean {
  const delta = nowMs - lastTickMs
  return Number.isFinite(delta) && delta > thresholdMs
}

/**
 * True when the page returns to visible after having been hidden for >10s.
 */
export function shouldResumeAfterHidden(
  hiddenAtMs: number | null,
  visibleAtMs: number,
  thresholdMs = HIDDEN_RETURN_THRESHOLD_MS,
): boolean {
  if (hiddenAtMs === null) return false
  const delta = visibleAtMs - hiddenAtMs
  return Number.isFinite(delta) && delta > thresholdMs
}

/**
 * Exponential backoff with jitter: 1s -> 2s -> 4s -> 8s -> 15s cap.
 * Midpoint `random() === 0.5` returns the exact base delay; extremes vary
 * within ±15% and never exceed `MAX_RECONNECT_BACKOFF_MS` (15s).
 */
export function computeReconnectBackoffMs(
  attempt: number,
  random: () => number = Math.random,
): number {
  const clampedAttempt = Math.max(0, Math.floor(Number.isFinite(attempt) ? attempt : 0))
  const stepIndex = Math.min(clampedAttempt, RECONNECT_BACKOFF_STEPS_MS.length - 1)
  const base = RECONNECT_BACKOFF_STEPS_MS[stepIndex] ?? MAX_RECONNECT_BACKOFF_MS
  const sample = Math.max(0, Math.min(1, Number.isFinite(random()) ? random() : 0.5))
  const jittered = Math.round(base * (0.85 + sample * 0.3))
  return Math.min(MAX_RECONNECT_BACKOFF_MS, Math.max(250, jittered))
}

/**
 * Lightweight `GET /api/health` reachability check bounded by a 2.5s AbortController timeout.
 * Distinguishes HTTP 401/403 (`auth_required`) from network/5xx errors (`unreachable`) so
 * expired reverse-proxy or Cloudflare Access sessions do not loop indefinitely.
 */
export async function probeHubHealth(options: {
  fetchFn?: typeof fetch
  url?: string
  timeoutMs?: number
} = {}): Promise<HubHealthProbeResult> {
  const fetchImpl = options.fetchFn ?? (typeof fetch === 'function' ? fetch : undefined)
  if (!fetchImpl) return 'unreachable'
  const url = options.url ?? HEALTH_CHECK_URL
  const timeoutMs = options.timeoutMs ?? HEALTH_CHECK_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      signal: controller.signal,
    })
    if (response.ok) return 'ok'
    if (response.status === 401 || response.status === 403) return 'auth_required'
    return 'unreachable'
  } catch {
    return 'unreachable'
  } finally {
    clearTimeout(timer)
  }
}

/** Pure next-state transition for a `/api/health` probe result. */
export function nextRecoveryStateFromProbe(
  result: HubHealthProbeResult,
  currentAttempt: number,
  isBrowserOffline: boolean,
): {
  status: HubConnectionStatus
  nextAttempt: number
  shouldRetry: boolean
} {
  if (result === 'ok') {
    return { status: 'connected', nextAttempt: 0, shouldRetry: false }
  }
  if (result === 'auth_required') {
    return { status: 'auth_required', nextAttempt: 0, shouldRetry: false }
  }
  return {
    status: isBrowserOffline ? 'offline' : 'reconnecting',
    nextAttempt: Math.max(0, Math.floor(currentAttempt)) + 1,
    shouldRetry: true,
  }
}

/** Dispatch `morehelm:connection-resumed` on `window` (or a custom EventTarget in tests). */
export function dispatchConnectionResumed(
  reason: ConnectionResumeReason,
  target: EventTarget | undefined = typeof window !== 'undefined' ? window : undefined,
): void {
  if (!target) return
  const detail: ConnectionResumedDetail = { reason, timestamp: Date.now() }
  target.dispatchEvent(new CustomEvent<ConnectionResumedDetail>(CONNECTION_RESUMED_EVENT, { detail }))
}

/** Subscribe to `morehelm:connection-resumed` with automatic cleanup. */
export function onConnectionResumed(
  handler: (detail: ConnectionResumedDetail) => void,
  target: EventTarget | undefined = typeof window !== 'undefined' ? window : undefined,
): () => void {
  if (!target) return () => {}
  const listener = (event: Event) => {
    const custom = event as CustomEvent<ConnectionResumedDetail | undefined>
    const detail = custom.detail ?? { reason: 'reconnect', timestamp: Date.now() }
    handler(detail)
  }
  target.addEventListener(CONNECTION_RESUMED_EVENT, listener)
  return () => {
    target.removeEventListener(CONNECTION_RESUMED_EVENT, listener)
  }
}

/**
 * React hook that monitors sleep/wake gaps, browser online/offline transitions,
 * long-hidden tab returns, and window focus, probes `/health` with exponential
 * backoff + jitter when disconnected, and dispatches `morehelm:connection-resumed`
 * so active chats, live desktop panes, and app state re-attach immediately.
 */
export function useConnectionRecovery(
  options: UseConnectionRecoveryOptions = {},
): ConnectionRecoveryState {
  const { enabled = true, healthUrl = HEALTH_CHECK_URL, onResumed } = options
  const [status, setStatus] = useState<HubConnectionStatus>(() =>
    typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'connected',
  )
  const [reconnectAttempt, setReconnectAttempt] = useState(0)
  const [lastWakeAt, setLastWakeAt] = useState<number | null>(null)
  const [lastRecoveredAt, setLastRecoveredAt] = useState<number | null>(null)

  const onResumedRef = useRef(onResumed)
  onResumedRef.current = onResumed
  const statusRef = useRef<HubConnectionStatus>(status)
  statusRef.current = status
  const attemptRef = useRef(0)
  const inFlightRef = useRef<Promise<HubHealthProbeResult> | null>(null)
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mountedRef = useRef(true)

  const clearRetryTimer = useCallback(() => {
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = null
    }
  }, [])

  const runProbe = useCallback(
    async (reason: ConnectionResumeReason): Promise<HubHealthProbeResult> => {
      if (inFlightRef.current) return inFlightRef.current
      clearRetryTimer()

      const probe = (async (): Promise<HubHealthProbeResult> => {
        const result = await probeHubHealth({ url: healthUrl })
        if (!mountedRef.current) return result
        const isBrowserOffline = typeof navigator !== 'undefined' && navigator.onLine === false
        const transition = nextRecoveryStateFromProbe(result, attemptRef.current, isBrowserOffline)

        if (result === 'ok') {
          const now = Date.now()
          const wasDown = statusRef.current !== 'connected'
          attemptRef.current = transition.nextAttempt
          statusRef.current = transition.status
          setReconnectAttempt(transition.nextAttempt)
          setStatus(transition.status)
          setLastRecoveredAt(now)
          if (reason === 'wake') setLastWakeAt(now)
          // Always notify on wake/online/visibility recovery or whenever recovering from an outage.
          if (wasDown || reason !== 'focus') {
            dispatchConnectionResumed(wasDown && reason === 'focus' ? 'reconnect' : reason)
            onResumedRef.current?.({
              reason: wasDown && reason === 'focus' ? 'reconnect' : reason,
              timestamp: now,
            })
          }
          return result
        }

        attemptRef.current = transition.nextAttempt
        statusRef.current = transition.status
        setReconnectAttempt(transition.nextAttempt)
        setStatus(transition.status)

        if (transition.shouldRetry) {
          const delayMs = computeReconnectBackoffMs(transition.nextAttempt - 1)
          retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = null
            void runProbe('reconnect')
          }, delayMs)
        }
        return result
      })()

      inFlightRef.current = probe
      try {
        return await probe
      } finally {
        if (inFlightRef.current === probe) inFlightRef.current = null
      }
    },
    [clearRetryTimer, healthUrl],
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return

    let lastTickMs = Date.now()
    let hiddenAtMs: number | null =
      typeof document !== 'undefined' && document.hidden ? Date.now() : null

    const tickTimer = setInterval(() => {
      const now = Date.now()
      const woke = detectWallClockWakeGap(lastTickMs, now)
      lastTickMs = now
      if (woke && statusRef.current !== 'auth_required') {
        setLastWakeAt(now)
        void runProbe('wake')
      }
    }, WALL_CLOCK_TICK_MS)

    const handleOnline = () => {
      if (statusRef.current === 'auth_required') return
      attemptRef.current = 0
      setReconnectAttempt(0)
      statusRef.current = 'reconnecting'
      setStatus('reconnecting')
      void runProbe('online')
    }

    const handleOffline = () => {
      if (statusRef.current === 'auth_required') return
      clearRetryTimer()
      statusRef.current = 'offline'
      setStatus('offline')
      const delayMs = computeReconnectBackoffMs(attemptRef.current)
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null
        void runProbe('reconnect')
      }, delayMs)
    }

    const handleVisibility = () => {
      if (typeof document === 'undefined') return
      const now = Date.now()
      if (document.hidden) {
        hiddenAtMs = now
        return
      }
      if (statusRef.current === 'auth_required') {
        hiddenAtMs = null
        return
      }
      const shouldResume = shouldResumeAfterHidden(hiddenAtMs, now) || statusRef.current !== 'connected'
      hiddenAtMs = null
      if (shouldResume) {
        void runProbe('visibility')
      }
    }

    const handleFocus = () => {
      if (focusTimerRef.current !== null) clearTimeout(focusTimerRef.current)
      focusTimerRef.current = setTimeout(() => {
        focusTimerRef.current = null
        if (statusRef.current !== 'connected' && statusRef.current !== 'auth_required') {
          void runProbe('focus')
        }
      }, FOCUS_DEBOUNCE_MS)
    }

    window.addEventListener('online', handleOnline)
    window.addEventListener('offline', handleOffline)
    window.addEventListener('focus', handleFocus)
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility)
    }

    return () => {
      clearInterval(tickTimer)
      clearRetryTimer()
      if (focusTimerRef.current !== null) {
        clearTimeout(focusTimerRef.current)
        focusTimerRef.current = null
      }
      window.removeEventListener('online', handleOnline)
      window.removeEventListener('offline', handleOffline)
      window.removeEventListener('focus', handleFocus)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility)
      }
    }
  }, [clearRetryTimer, enabled, runProbe])

  const checkNow = useCallback(() => runProbe('reconnect'), [runProbe])

  return {
    status,
    reconnectAttempt,
    lastWakeAt,
    lastRecoveredAt,
    checkNow,
  }
}
