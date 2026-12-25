/*
 * MoreHelm service worker (production only — main.tsx registers it just for
 * `import.meta.env.PROD`; Vite's dev server and HMR stay untouched).
 *
 * Strategy:
 *   - the HTML, Vite-hashed JS/CSS entries and offline page are precached as a
 *     required unit; icons and the manifest are best-effort;
 *   - navigations are network-first, falling back to the cached shell and then
 *     to /offline.html when the server cannot be reached;
 *   - static assets are cache-first (Vite emits content-hashed files);
 *   - /api is NEVER cached or answered from the cache: it always goes to the
 *     network, so quota/usage/chat/terminal data is never stale;
 *   - Web Push events show a notification whose click focuses an open app
 *     window and deep-links it to the payload's conversation (`?c=`), or
 *     opens a new window at that URL when the app is closed;
 *   - cross-origin requests (device browser iframes, Open Terminal views)
 *     are not touched at all.
 *
 * Update lifecycle: scripts/stamp-service-worker.mjs replaces the three build
 * placeholders below after every Vite build. The content-derived version
 * changes with the package version, this template, or any precached file. A
 * new worker calls skipWaiting only after its complete core cache succeeds,
 * then activation deletes older MoreHelm caches and claims clients. Reload
 * open tabs after an update so already-running code and the active shell move
 * to the new release together. Never serve this unstamped source in production.
 */

const VERSION = '__MOREHELM_BUILD_VERSION__'
const SHELL_CACHE = `${VERSION}-shell`
const RUNTIME_CACHE = `${VERSION}-runtime`
const SHELL_PREFIX = 'morehelm-'

/** Offline entry that needs no network and no app bundle. */
const OFFLINE_URL = '/offline.html'

/** Required HTML + Vite entry JS/CSS; stamped from dist/index.html. */
const CORE_ASSETS = [
  '__MOREHELM_CORE_ASSETS__'
]

/** Existing manifest/icons; unavailable optional files do not block install. */
const OPTIONAL_ASSETS = [
  '__MOREHELM_OPTIONAL_ASSETS__'
]

const STATIC_DESTINATIONS = new Set([
  'audio',
  'font',
  'image',
  'manifest',
  'script',
  'style',
  'video',
  'worker',
])

const STATIC_EXTENSIONS =
  /\.(?:css|js|mjs|cjs|map|json|webmanifest|png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|wasm|mp4|webm|mp3|wav)$/i

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE)
      // addAll rejects the install if any HTML/JS/CSS/offline response is
      // missing or unsuccessful. `reload` avoids satisfying a cold update from
      // stale HTTP-cache entries. A failed new worker therefore leaves the old
      // active worker and its complete caches in place.
      await cache.addAll(CORE_ASSETS.map((url) => new Request(url, { cache: 'reload' })))

      // Icons and the manifest improve the installed/offline experience but
      // are not required to run the app. Cache them independently so one 404,
      // denial, or quota error cannot reject an otherwise complete install.
      await Promise.all(
        OPTIONAL_ASSETS.map(async (url) => {
          try {
            await cache.add(new Request(url, { cache: 'reload' }))
          } catch {
            /* best-effort only */
          }
        }),
      )
      await self.skipWaiting()
    })(),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys()
      await Promise.all(
        keys
          .filter(
            (key) =>
              key.startsWith(SHELL_PREFIX) && key !== SHELL_CACHE && key !== RUNTIME_CACHE,
          )
          .map((key) => caches.delete(key)),
      )
      await self.clients.claim()
    })(),
  )
})

self.addEventListener('message', (event) => {
  if (event.origin !== self.location.origin) return
  const data = event.data
  if (data === 'SKIP_WAITING') {
    void self.skipWaiting()
    return
  }
  if (data === 'CLEAR_CACHES') {
    event.waitUntil(
      (async () => {
        const keys = await caches.keys()
        await Promise.all(
          keys.filter((key) => key.startsWith(SHELL_PREFIX)).map((key) => caches.delete(key)),
        )
      })(),
    )
  }
})

/*
 * Web Push: the hub sends a JSON payload ({ title, body, type,
 * notificationId, url }) for run finished / run failed / approval needed.
 * The notification's click-through URL is stored on the notification itself
 * so the click handler never has to parse the payload again. A malformed or
 * empty payload still produces a generic notification — a push that shows
 * nothing looks identical to a push that never arrived.
 */
self.addEventListener('push', (event) => {
  let payload = {}
  try {
    payload = event.data ? event.data.json() : {}
  } catch {
    try {
      payload = { body: event.data ? event.data.text() : '' }
    } catch {
      payload = {}
    }
  }
  const title =
    typeof payload.title === 'string' && payload.title ? payload.title : 'MoreHelm'
  const url = typeof payload.url === 'string' && payload.url.startsWith('/') ? payload.url : '/'
  event.waitUntil(
    self.registration.showNotification(title, {
      body: typeof payload.body === 'string' ? payload.body : '',
      icon: '/icons/icon-192.png',
      badge: '/icons/icon-192.png',
      tag: typeof payload.notificationId === 'string' ? payload.notificationId : undefined,
      data: { url },
    }),
  )
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const target =
    event.notification.data && typeof event.notification.data.url === 'string'
      ? event.notification.data.url
      : '/'
  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      })
      // Prefer focusing an open app window and navigating it to the deep
      // link; the shell reads `?c=` on navigation and selects the
      // conversation. Open a new window only when the app is not running.
      for (const client of windowClients) {
        try {
          const url = new URL(client.url)
          if (url.origin !== self.location.origin) continue
          if ('navigate' in client) await client.navigate(target)
          await client.focus()
          return
        } catch {
          /* try the next window */
        }
      }
      await self.clients.openWindow(target)
    })(),
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return

  let url
  try {
    url = new URL(request.url)
  } catch {
    return
  }

  // Never proxy another origin: device browser iframes and Open Terminal views
  // must reach the device directly, and a cached cross-origin reply would be
  // wrong anyway.
  if (url.origin !== self.location.origin) return

  // The worker's own script and anything explicitly uncached stay untouched.
  if (url.pathname === '/sw.js') return

  // API calls (including WebSocket upgrades and SSE) are network-only: data
  // like usage/quota, chat streams and terminal frames must never be cached.
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return

  if (request.mode === 'navigate') {
    event.respondWith(networkFirstNavigation(request))
    return
  }

  if (isStaticAsset(request, url)) {
    event.respondWith(cacheFirst(request))
    return
  }

  event.respondWith(networkFirst(request))
})

function isStaticAsset(request, url) {
  if (STATIC_DESTINATIONS.has(request.destination)) return true
  return STATIC_EXTENSIONS.test(url.pathname)
}

/**
 * Network-first for page loads: always try the live server (so a deploy is
 * picked up immediately), refresh the cached shell on success, and fall back
 * to the cached shell → offline page when the server is unreachable.
 */
async function networkFirstNavigation(request) {
  try {
    const response = await fetch(request)
    if (response && response.ok) {
      const cache = await caches.open(SHELL_CACHE)
      // Key the shell by path, not by URL-with-query, so `/?sso_error=…` still
      // produces a reusable shell entry.
      const copy = response.clone()
      void cache.put('/index.html', copy).catch(() => undefined)
      void cache.put('/', response.clone()).catch(() => undefined)
    }
    return response
  } catch {
    const shell = await caches.open(SHELL_CACHE)
    // An explicit page request (e.g. /offline.html) may itself be precached —
    // serve exactly what was asked for before falling back to the SPA shell.
    const direct = await shell.match(request, { ignoreSearch: true })
    if (direct) return direct
    const cached =
      (await shell.match('/index.html')) ||
      (await shell.match('/')) ||
      (await caches.match('/index.html')) ||
      (await caches.match('/'))
    if (cached) return cached
    const offline = await shell.match(OFFLINE_URL)
    if (offline) return offline
    return new Response(offlinePageFallback(), {
      status: 503,
      statusText: 'Offline',
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })
  }
}

function isHtmlResponse(response) {
  const ct = response && response.headers && typeof response.headers.get === 'function'
    ? response.headers.get('content-type') || ''
    : ''
  return ct.toLowerCase().includes('text/html')
}

/**
 * Cache-first for static assets; only successful non-HTML same-origin replies
 * are kept so an SPA HTML fallback can never poison a JS/CSS asset entry.
 */
async function cacheFirst(request) {
  const cached = await caches.match(request)
  if (cached && !isHtmlResponse(cached)) return cached
  if (cached) {
    // Evict a previously poisoned HTML entry across all MoreHelm caches.
    const keys = await caches.keys()
    await Promise.all(
      keys
        .filter((key) => key.startsWith(SHELL_PREFIX))
        .map(async (key) => {
          const cache = await caches.open(key)
          if (typeof cache.delete === 'function') await cache.delete(request)
        }),
    )
  }
  const response = await fetch(cached ? new Request(request.url, { cache: 'reload' }) : request)
  if (response && response.ok && response.type === 'basic' && !isHtmlResponse(response)) {
    const cache = await caches.open(RUNTIME_CACHE)
    void cache.put(request, response.clone()).catch(() => undefined)
  }
  return response
}

/** Network-first for other same-origin GETs (e.g. robots.txt, plain files). */
async function networkFirst(request) {
  try {
    const response = await fetch(request)
    if (response && response.ok && response.type === 'basic') {
      const cache = await caches.open(RUNTIME_CACHE)
      void cache.put(request, response.clone()).catch(() => undefined)
    }
    return response
  } catch (err) {
    const cached = await caches.match(request)
    if (cached) return cached
    throw err
  }
}

/** Last-resort page if even /offline.html was never cached. */
function offlinePageFallback() {
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '<meta name="theme-color" content="#161616">',
    '<title>MoreHelm — offline</title></head>',
    '<body style="margin:0;min-height:100dvh;display:flex;align-items:center;justify-content:center;',
    'background:#161616;color:#f4f4f4;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;text-align:center;padding:24px">',
    '<main style="width:100%;max-width:400px;background:#212124;border:1px solid #383840;border-top:3px solid #7c5cbf;padding:28px 24px">',
    '<h1 style="margin:0 0 8px;font-size:22px;font-weight:600">MoreHelm is offline</h1>',
    '<p style="margin:0 0 18px;color:#c2c4cc;font-size:14px">Reconnect to the network and reload to continue.</p>',
    '<button onclick="location.reload()" style="padding:9px 18px;border-radius:0;border:1px solid #7c5cbf;',
    'background:#7c5cbf;color:#ffffff;font:inherit;font-weight:600;cursor:pointer">Retry</button></main></body></html>',
  ].join('')
}
