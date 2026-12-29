/**
 * Typed client and pure coordinate/state helpers for MoreHelm's built-in
 * controllable Agent Browser (`/api/agent-browser/*`).
 *
 * Self-contained with zero Node-incompatible relative runtime imports so unit
 * tests can import the pure helpers directly under `node --test`.
 */

export type AgentBrowserControlState = 'idle' | 'agent' | 'needs_human' | 'human' | 'closed'

export interface AgentBrowserViewport {
  width: number
  height: number
}

export interface AgentBrowserAvailability {
  available: boolean
  browserName: string | null
  reason?: string
}

export interface AgentBrowserSessionSummary {
  sessionId: string
  conversationId: string | null
  url: string
  title: string
  controlState: AgentBrowserControlState
  takeoverReason: string | null
  lastAction: string | null
  canGoBack: boolean
  canGoForward: boolean
  allowLocalhostPreview: boolean
  viewport: AgentBrowserViewport
  createdAt: string
  lastActivityAt: string
}

export interface AgentBrowserFrameEvent {
  dataBase64: string
  width: number
  height: number
  timestamp: number
}

export interface AgentBrowserCursorEvent {
  x: number
  y: number
  kind: 'move' | 'click' | 'type' | 'scroll'
  actor: 'agent' | 'human'
  label?: string
  timestamp: number
}

export interface AgentBrowserConsoleEntry {
  level: 'log' | 'info' | 'warn' | 'error'
  text: string
  timestamp: number
}

export type AgentBrowserHumanInput =
  | {
      kind: 'mouse'
      action: 'move' | 'down' | 'up' | 'click' | 'dblclick'
      x: number
      y: number
      button?: 'left' | 'right' | 'middle'
    }
  | {
      kind: 'wheel'
      x: number
      y: number
      deltaX: number
      deltaY: number
    }
  | {
      kind: 'key'
      action: 'down' | 'up' | 'press'
      key: string
      code?: string
      text?: string
      modifiers?: number
    }
  | {
      kind: 'text'
      text: string
    }

export interface ControlStateBadge {
  dotState: 'ready' | 'working' | 'waiting' | 'offline' | 'idle'
  label: string
  tone: 'accent' | 'ok' | 'warn' | 'neutral'
}

/**
 * Normalize pointer/touch client coordinates inside an element bounding rect
 * into exact CDP viewport pixel coordinates (`0..viewport.width`, `0..viewport.height`).
 */
export function normalizeViewportPoint(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  viewport: AgentBrowserViewport,
): { x: number; y: number } {
  if (rect.width <= 0 || rect.height <= 0 || viewport.width <= 0 || viewport.height <= 0) {
    return { x: 0, y: 0 }
  }
  const relX = (clientX - rect.left) / rect.width
  const relY = (clientY - rect.top) / rect.height
  const clampedX = Math.max(0, Math.min(1, relX))
  const clampedY = Math.max(0, Math.min(1, relY))
  return {
    x: Math.round(clampedX * viewport.width),
    y: Math.round(clampedY * viewport.height),
  }
}

/** Map a live Agent Browser control state to a Wave 1 `<StatusDot>` + label + tone. */
export function mapControlStateBadge(state: AgentBrowserControlState): ControlStateBadge {
  switch (state) {
    case 'agent':
      return { dotState: 'working', label: 'Agent controlling', tone: 'accent' }
    case 'needs_human':
      return { dotState: 'waiting', label: 'Needs you', tone: 'warn' }
    case 'human':
      return { dotState: 'ready', label: 'You have control', tone: 'ok' }
    case 'closed':
      return { dotState: 'offline', label: 'Session closed', tone: 'neutral' }
    default:
      return { dotState: 'idle', label: 'Ready', tone: 'neutral' }
  }
}

/** Normalize user-typed URL input to a valid `http:` or `https:` URL (or null if invalid/unsafe). */
export function normalizeAgentBrowserUrlInput(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const hasExplicitAuthorityScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
  if (
    !hasExplicitAuthorityScheme &&
    /^(?:javascript|data|blob|about|mailto|file|chrome|chrome-extension|edge|view-source|ftp):/i.test(
      trimmed,
    )
  ) {
    return null
  }
  const withScheme = hasExplicitAuthorityScheme
    ? trimmed
    : `${/^(localhost|127\.0\.0\.1|\[::1\])(?=[:/?#]|$)/i.test(trimmed) ? 'http' : 'https'}://${trimmed}`
  try {
    const parsed = new URL(withScheme)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.toString()
  } catch {
    return null
  }
}

const CSRF_HEADER = 'x-csrf-token'
const CSRF_ERROR = 'csrf token missing or invalid'
let csrfTokenCache: string | null = null

async function getCsrfToken(): Promise<string> {
  if (csrfTokenCache) return csrfTokenCache
  const res = await fetch('/api/auth/csrf', { credentials: 'same-origin' })
  if (!res.ok) throw new Error(`CSRF token request failed (${res.status})`)
  const data = (await res.json().catch(() => null)) as { csrfToken?: unknown } | null
  if (!data || typeof data.csrfToken !== 'string' || !data.csrfToken) {
    throw new Error('Hub did not return a CSRF token')
  }
  csrfTokenCache = data.csrfToken
  return csrfTokenCache
}

async function requestJson<T>(
  path: string,
  init: { method?: 'GET' | 'POST' | 'DELETE'; body?: unknown } = {},
): Promise<T> {
  const method = init.method ?? 'GET'
  const isUnsafe = method !== 'GET'

  const send = async (): Promise<Response> => {
    const headers: Record<string, string> = { accept: 'application/json' }
    let bodyStr: string | undefined
    if (init.body !== undefined) {
      headers['content-type'] = 'application/json'
      bodyStr = JSON.stringify(init.body)
    }
    if (isUnsafe) {
      headers[CSRF_HEADER] = await getCsrfToken()
    }
    return fetch(path, {
      method,
      credentials: 'same-origin',
      headers,
      ...(bodyStr !== undefined ? { body: bodyStr } : {}),
    })
  }

  let response = await send()
  if (isUnsafe && response.status === 403) {
    const cloned = response.clone()
    const payload = (await cloned.json().catch(() => null)) as { error?: unknown } | null
    if (payload?.error === CSRF_ERROR) {
      csrfTokenCache = null
      response = await send()
    }
  }

  if (response.status === 204) {
    return undefined as T
  }
  const text = await response.text()
  let parsed: unknown = null
  if (text) {
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
  }
  if (!response.ok) {
    const msg =
      parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string'
        ? (parsed as { error: string }).error
        : `Request failed (${response.status})`
    throw new Error(msg)
  }
  return parsed as T
}

export async function getAgentBrowserAvailability(): Promise<AgentBrowserAvailability> {
  return requestJson<AgentBrowserAvailability>('/api/agent-browser/availability')
}

export async function listAgentBrowserSessions(
  conversationId?: string,
): Promise<AgentBrowserSessionSummary[]> {
  const query = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : ''
  const data = await requestJson<{ sessions: AgentBrowserSessionSummary[] }>(
    `/api/agent-browser/sessions${query}`,
  )
  return Array.isArray(data?.sessions) ? data.sessions : []
}

export async function createAgentBrowserSession(input: {
  url?: string
  conversationId?: string
  allowLocalhostPreview?: boolean
  viewport?: AgentBrowserViewport
}): Promise<AgentBrowserSessionSummary> {
  return requestJson<AgentBrowserSessionSummary>('/api/agent-browser/sessions', {
    method: 'POST',
    body: input,
  })
}

export async function navigateAgentBrowser(
  sessionId: string,
  url: string,
): Promise<AgentBrowserSessionSummary> {
  return requestJson<AgentBrowserSessionSummary>(
    `/api/agent-browser/sessions/${encodeURIComponent(sessionId)}/navigate`,
    { method: 'POST', body: { url } },
  )
}

export async function sendAgentBrowserNavAction(
  sessionId: string,
  action: 'back' | 'forward' | 'reload',
): Promise<AgentBrowserSessionSummary> {
  return requestJson<AgentBrowserSessionSummary>(
    `/api/agent-browser/sessions/${encodeURIComponent(sessionId)}/nav-action`,
    { method: 'POST', body: { action } },
  )
}

export async function takeOverAgentBrowser(
  sessionId: string,
): Promise<AgentBrowserSessionSummary> {
  return requestJson<AgentBrowserSessionSummary>(
    `/api/agent-browser/sessions/${encodeURIComponent(sessionId)}/takeover`,
    { method: 'POST', body: {} },
  )
}

export async function handBackAgentBrowser(
  sessionId: string,
): Promise<AgentBrowserSessionSummary> {
  return requestJson<AgentBrowserSessionSummary>(
    `/api/agent-browser/sessions/${encodeURIComponent(sessionId)}/handback`,
    { method: 'POST', body: {} },
  )
}

export async function sendAgentBrowserInput(
  sessionId: string,
  input: AgentBrowserHumanInput,
): Promise<void> {
  await requestJson<void>(
    `/api/agent-browser/sessions/${encodeURIComponent(sessionId)}/input`,
    { method: 'POST', body: input },
  )
}

export async function getAgentBrowserConsole(
  sessionId: string,
): Promise<AgentBrowserConsoleEntry[]> {
  const data = await requestJson<{ entries: AgentBrowserConsoleEntry[] }>(
    `/api/agent-browser/sessions/${encodeURIComponent(sessionId)}/console`,
  )
  return Array.isArray(data?.entries) ? data.entries : []
}

export async function closeAgentBrowserSession(sessionId: string): Promise<void> {
  await requestJson<void>(
    `/api/agent-browser/sessions/${encodeURIComponent(sessionId)}`,
    { method: 'DELETE' },
  )
}

export interface AgentBrowserStreamHandlers {
  onStatus?: (session: AgentBrowserSessionSummary) => void
  onFrame?: (frame: AgentBrowserFrameEvent) => void
  onCursor?: (cursor: AgentBrowserCursorEvent) => void
  onClosed?: (detail: { sessionId: string; reason: string }) => void
  onError?: () => void
}

/**
 * Subscribe to the live authenticated SSE stream for an Agent Browser session.
 * Works identically on Desktop browsers, Tauri WebViews, and iPhone Safari.
 */
export function openAgentBrowserStream(
  sessionId: string,
  handlers: AgentBrowserStreamHandlers,
): () => void {
  const url = `/api/agent-browser/sessions/${encodeURIComponent(sessionId)}/stream`
  const source = new EventSource(url, { withCredentials: true })

  const parseJson = <T,>(raw: string): T | null => {
    try {
      return JSON.parse(raw) as T
    } catch {
      return null
    }
  }

  source.addEventListener('status', (ev) => {
    const data = parseJson<AgentBrowserSessionSummary>((ev as MessageEvent<string>).data)
    if (data) handlers.onStatus?.(data)
  })
  source.addEventListener('frame', (ev) => {
    const data = parseJson<AgentBrowserFrameEvent>((ev as MessageEvent<string>).data)
    if (data) handlers.onFrame?.(data)
  })
  source.addEventListener('cursor', (ev) => {
    const data = parseJson<AgentBrowserCursorEvent>((ev as MessageEvent<string>).data)
    if (data) handlers.onCursor?.(data)
  })
  source.addEventListener('closed', (ev) => {
    const data = parseJson<{ sessionId: string; reason: string }>((ev as MessageEvent<string>).data)
    if (data) handlers.onClosed?.(data)
    source.close()
  })
  source.onerror = () => {
    handlers.onError?.()
  }

  return () => {
    source.close()
  }
}
