/**
 * Browser sign-in for the desktop app (#162). The app opens
 * `/?desktop_signin=<challenge>`; the signed-in browser confirms and hands a
 * one-time code back through `morehelm://auth`.
 */
const PARAM = 'desktop_signin'
const STORE = 'morehelm.desktopSignin'
const TOKEN = /^[A-Za-z0-9_-]{43}$/

export function challengeFromSearch(search: string): string | null {
  const value = new URLSearchParams(search).get(PARAM)
  return value && TOKEN.test(value) ? value : null
}

/** Shown by the app and the browser, so a person can tell the request is theirs. */
export const matchCode = (challenge: string): string => challenge.slice(0, 6)

export const signinLink = (code: string): string => `morehelm://auth?code=${code}`

/** Keep the request across the login screen and an SSO round trip (same tab). */
export function rememberSigninRequest(): void {
  if (typeof window === 'undefined') return
  const challenge = challengeFromSearch(window.location.search)
  if (!challenge) return
  window.sessionStorage.setItem(STORE, challenge)
  const url = new URL(window.location.href)
  url.searchParams.delete(PARAM)
  window.history.replaceState(window.history.state, '', url)
}

export const pendingSigninChallenge = (): string | null => window.sessionStorage.getItem(STORE)
export const forgetSigninRequest = (): void => window.sessionStorage.removeItem(STORE)
