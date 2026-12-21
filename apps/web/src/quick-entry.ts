/**
 * Desktop quick entry — the contract between the hub-served page and the
 * desktop shell (see docs/desktop-shell.md, "Quick entry").
 *
 * The desktop shell opens the hub with `?quick=1` in a small always-on-top
 * window. The page rendered for that URL is the SPA bundle's QuickEntry
 * component (main.tsx branches on `isQuickEntrySearch`): same origin, same
 * session cookie, same API layer as the full app — no second login and no
 * shell-side credential handling.
 *
 * The page talks back to the shell purely by navigating, and the shell's
 * `on_navigation` handler intercepts three targets before they load:
 *
 *   - `/?c=<conversationId>` — the existing conversation deep link: the
 *     shell hides the quick-entry window and opens the conversation in
 *     the main window instead.
 *   - `/__quick_entry_close__` — dismiss (Esc): the shell hides the window.
 *   - `/__quick_entry_signin__` — "open the main window" (sign-in needed
 *     or hub unreachable): the shell hides the window and focuses the
 *     main one.
 *
 * The sentinel paths are never meant to be served; if one ever is (an old
 * shell without the interception), the hub's SPA fallback would load the
 * full app there — noisy, not broken.
 */

/** Query flag the desktop shell adds when it opens the quick-entry window. */
export const QUICK_ENTRY_PARAM = 'quick'

/** Sentinel path the quick-entry page navigates to when the user dismisses it. */
export const QUICK_ENTRY_CLOSE_PATH = '/__quick_entry_close__'

/** Sentinel path for "open the main window" (sign in / inspect the hub). */
export const QUICK_ENTRY_SIGNIN_PATH = '/__quick_entry_signin__'

/** Sentinel path for triggering native Tauri screen capture from Quick Entry. */
export const QUICK_ENTRY_SCREENSHOT_PATH = '/__quick_entry_screenshot__'

/**
 * localStorage key holding the most recently used device id. The full app
 * records it whenever a conversation is selected (App.tsx); quick entry
 * reads it to preselect the device the user most likely wants, falling
 * back to the first device. Shared because both windows load the same hub
 * origin from the same webview data store.
 */
export const LAST_DEVICE_STORAGE_KEY = 'overseeker-last-device-id'

/** localStorage key holding a JSON map of `{ [deviceId]: modelId }` for Quick Entry. */
export const LAST_MODEL_BY_DEVICE_STORAGE_KEY = 'overseeker-last-model-by-device'

/** True when the current URL is the desktop shell's quick-entry load. */
export function isQuickEntrySearch(search: string): boolean {
  try {
    return new URLSearchParams(search).has(QUICK_ENTRY_PARAM)
  } catch {
    return false
  }
}

/** The deep link the main window already understands (`?c=<id>`). */
export function conversationDeepLink(conversationId: string): string {
  return `/?c=${encodeURIComponent(conversationId)}`
}

/**
 * Which device the picker starts on: the stored most-recently-used device
 * when it is still in the list, otherwise the first device, otherwise null
 * (no devices at all).
 */
export function pickDefaultDeviceId(
  devices: readonly { id: string }[],
  storedDeviceId: string | null,
): string | null {
  if (storedDeviceId && devices.some((device) => device.id === storedDeviceId)) {
    return storedDeviceId
  }
  return devices[0]?.id ?? null
}

/** Read the last selected model for `deviceId` from localStorage (empty string = device default). */
export function readStoredModelForDevice(deviceId: string): string {
  try {
    const raw = window.localStorage.getItem(LAST_MODEL_BY_DEVICE_STORAGE_KEY)
    if (!raw) return ''
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const value = (parsed as Record<string, unknown>)[deviceId]
      return typeof value === 'string' ? value : ''
    }
    return ''
  } catch {
    return ''
  }
}

/** Remember the last selected model for `deviceId` in localStorage. */
export function storeModelForDevice(deviceId: string, model: string): void {
  try {
    const raw = window.localStorage.getItem(LAST_MODEL_BY_DEVICE_STORAGE_KEY)
    const map: Record<string, string> = {}
    if (raw) {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === 'string') map[k] = v
        }
      }
    }
    if (model) map[deviceId] = model
    else delete map[deviceId]
    window.localStorage.setItem(LAST_MODEL_BY_DEVICE_STORAGE_KEY, JSON.stringify(map))
  } catch {
    /* storage is a convenience here, never a requirement */
  }
}
