import { createRoot } from 'react-dom/client'
import { App } from './App.js'
import { QuickEntry } from './components/QuickEntry.js'
import { isQuickEntrySearch } from './quick-entry.js'
import './styles.css'
import './styles/agent-browser.css'

const container = document.getElementById('root')
if (!container) throw new Error('morehelm web: missing #root element')

// The desktop shell's quick-entry window loads the hub with `?quick=1` and
// gets the minimal prompt UI instead of the full app (see
// docs/desktop-shell.md, "Quick entry").
createRoot(container).render(
  isQuickEntrySearch(window.location.search) ? <QuickEntry /> : <App />,
)

/**
 * PWA: register the app-shell service worker for production builds only.
 *
 * Dev (`vite` + HMR) must keep loading modules from the dev server, so the
 * worker is never registered there — `import.meta.env.PROD` is false under
 * `vite dev` and true in the built bundle. Registration happens after `load`
 * so it never competes with the first render, and the worker itself is
 * network-first for navigations, so a new deploy is picked up on reload.
 */
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  // Whether this page load was already controlled by a worker. The worker
  // activates new versions by itself (skipWaiting + clients.claim), so when
  // a NEW worker takes over an already-controlled page, a fresh deploy just
  // went live: tell the app, which shows the "new version — Reload" banner
  // (App.tsx's UpdateBanner listens for this event). A first install (no
  // prior controller) is not an update and stays silent.
  const hadController = Boolean(navigator.serviceWorker.controller)
  let updateAnnounced = false
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || updateAnnounced) return
    updateAnnounced = true
    window.dispatchEvent(new CustomEvent('morehelm:update-ready'))
  })
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .then((registration) => {
        // Long-lived tabs check for a new worker when they return to the
        // foreground and every 30 minutes, so the banner can appear
        // without waiting for the next navigation.
        const check = () => {
          void registration.update().catch(() => undefined)
        }
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') check()
        })
        window.setInterval(check, 30 * 60 * 1000)
      })
      .catch((err: unknown) => {
        // A failed registration must never break the app (private mode, old
        // browser, insecure origin): log and carry on.
        console.warn('MoreHelm: service worker registration failed', err)
      })
  })
}
