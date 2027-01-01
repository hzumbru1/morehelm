export const SESSION_UNAUTHORIZED_EVENT = 'morehelm:session-unauthorized'

/**
 * True when an HTTP 401 indicates a revoked/expired session cookie rather than
 * a login attempt or an inline admin re-authentication password/2FA typo.
 */
export function shouldEmitSessionUnauthorized(
  path: string,
  status: number,
  message: string,
): boolean {
  if (status !== 401) return false
  if (message.trim().toLowerCase() !== 'unauthorized') return false
  return !path.startsWith('/api/auth/')
}

export function onSessionUnauthorized(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const handler = () => listener()
  window.addEventListener(SESSION_UNAUTHORIZED_EVENT, handler)
  return () => window.removeEventListener(SESSION_UNAUTHORIZED_EVENT, handler)
}

export function emitSessionUnauthorized(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(SESSION_UNAUTHORIZED_EVENT))
  }
}

export function handleSessionUnauthorizedResponse(
  path: string,
  status: number,
  message: string,
  onUnauthorized?: () => void,
): void {
  if (!shouldEmitSessionUnauthorized(path, status, message)) return
  onUnauthorized?.()
  emitSessionUnauthorized()
}
