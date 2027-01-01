/**
 * Cross-device sync for a user's surface mode (`dark` / `oled` / `light`) and
 * accent color via `PUT /api/account/appearance` + `SessionUser.appearance`.
 *
 * Local changes apply immediately to the DOM and `localStorage` (preserving
 * zero-flash pre-paint in `index.html`) and then sync to the account in the
 * background with a short debounce so color-picker drags don't flood the hub.
 */
import { useEffect, useRef } from 'react'
import type { AccountAppearance, SessionUser } from '@morehelm/shared'
import { ensureCsrfToken } from '../api.js'
import {
  ACCENT_STORAGE_KEY,
  THEME_STORAGE_KEY,
  applyTheme,
  readStoredAccent,
  readStoredSurfaceMode,
  subscribeThemeChange,
  type SurfaceMode,
} from './themeEngine.js'

async function saveAccountAppearance(appearance: AccountAppearance): Promise<void> {
  const csrf = await ensureCsrfToken().catch(() => null)
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (csrf) headers['x-csrf-token'] = csrf
  await fetch('/api/account/appearance', {
    method: 'PUT',
    credentials: 'same-origin',
    headers,
    body: JSON.stringify(appearance),
  })
}

/**
 * Keep the active account's display preferences synced across devices:
 * - On sign-in / session load: apply the server's saved `appearance` (if set),
 *   or seed the server once from this device's existing localStorage choice if
 *   the account has none saved yet.
 * - On any local theme/accent edit: debounce and persist to `/api/account/appearance`.
 */
export function useAccountAppearanceSync(session: SessionUser | null): void {
  const applyingRemoteRef = useRef(false)
  const hydratedUserRef = useRef<string | null>(null)
  const lastSavedRef = useRef<string>('')
  const timerRef = useRef<number | null>(null)
  const userId = session?.user.id ?? null
  const remoteMode = session?.appearance?.themeMode ?? null
  const remoteAccent = session?.appearance?.accentColor ?? null

  useEffect(() => {
    if (!userId) {
      hydratedUserRef.current = null
      lastSavedRef.current = ''
      return
    }
    if (hydratedUserRef.current === userId) return
    hydratedUserRef.current = userId

    if (remoteMode || remoteAccent) {
      const nextMode: SurfaceMode = remoteMode ?? readStoredSurfaceMode()
      const nextAccent = remoteAccent ?? readStoredAccent()
      const key = `${nextMode}|${nextAccent}`
      lastSavedRef.current = key
      if (nextMode !== readStoredSurfaceMode() || nextAccent !== readStoredAccent()) {
        applyingRemoteRef.current = true
        try {
          applyTheme(nextMode, nextAccent, true)
        } finally {
          applyingRemoteRef.current = false
        }
      }
      return
    }

    // Account has no saved appearance yet: seed it once if this device already
    // chose a custom surface or accent in localStorage.
    try {
      const hasLocalMode = window.localStorage.getItem(THEME_STORAGE_KEY) !== null
      const hasLocalAccent = window.localStorage.getItem(ACCENT_STORAGE_KEY) !== null
      if (hasLocalMode || hasLocalAccent) {
        const mode = readStoredSurfaceMode()
        const accent = readStoredAccent()
        lastSavedRef.current = `${mode}|${accent}`
        void saveAccountAppearance({ themeMode: mode, accentColor: accent }).catch(() => {})
      }
    } catch {
      /* storage unavailable */
    }
  }, [userId, remoteMode, remoteAccent])

  useEffect(() => {
    if (!userId) return
    return subscribeThemeChange(({ mode, accent }) => {
      if (applyingRemoteRef.current) return
      const key = `${mode}|${accent}`
      if (key === lastSavedRef.current) return
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null
        lastSavedRef.current = key
        void saveAccountAppearance({ themeMode: mode, accentColor: accent }).catch(() => {})
      }, 300)
    })
  }, [userId])

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [])
}
