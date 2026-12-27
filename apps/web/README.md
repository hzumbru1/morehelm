# apps/web

React 19 + Vite single-page app for MoreHelm: auth (password + OIDC), devices,
conversations, streaming chat, terminal/files/browser/desktop panes, the
owner/admin audit log, usage, and the workspace token quota.

## Scripts

```sh
npm run dev       -w apps/web   # Vite dev server on http://127.0.0.1:5173 (proxies /api -> :8787)
npm run build     -w apps/web   # tsc --noEmit + static bundle in dist/
npm run typecheck -w apps/web   # tsc --noEmit only
```

`npm run dev` from the repo root starts this app together with the API.

## PWA (installable, offline app shell)

- `public/manifest.webmanifest` — name/short_name `MoreHelm`, `standalone`,
  `start_url`/`scope` `/`, dark `theme_color`/`background_color`, 192/512 PNG
  icons plus separate `maskable` variants and a 180px iOS touch icon.
- `public/icons/*.png` — drawn from `public/favicon.svg` by
  `scripts/generate-icons.mjs` in the repo root, which also makes the desktop app's icons. They
  are committed, so a build does not need it. After changing the drawing, run:

  ```sh
  node scripts/generate-icons.mjs
  ```

- `index.html` — `viewport-fit=cover`, `theme-color`, manifest link,
  `apple-touch-icon`, `apple-mobile-web-app-*` meta. Vite copies `public/` into
  `dist/` verbatim, so the manifest, icons, service worker and offline page are
  served from the site root.
- `public/sw.js` — app-shell service worker:
  - precaches the shell (`/`, `/index.html`, manifest, icons, `/offline.html`);
  - **network-first** for navigations, falling back to the cached shell and
    then to `/offline.html`;
  - **cache-first** for static assets (Vite emits content-hashed files);
  - **never touches `/api` or WebSocket upgrades** — usage, quota, chat streams
    and terminals are always live;
  - ignores cross-origin requests (device browser iframes);
  - stale `morehelm-*` caches are dropped on activation.
- `public/offline.html` — branded offline page with a Retry button.
- `src/main.tsx` registers `/sw.js` **only in production builds**
  (`import.meta.env.PROD`); the Vite dev server never sees a service worker, so
  HMR stays clean. The app also shows an offline banner when the shell loads
  from the cache with no network.

Production serving: `npm run build -w apps/web` emits `dist/`, and the API
server (`@fastify/static` in `apps/server/src/app.ts`) serves it at `/` with an
SPA fallback for client routes — `npm start -w apps/server` is a single-process
deployment on `:8787`. A separate static host also works as long as it proxies
`/api` (and the terminal WebSocket) to the API.

## Mobile

The layout is usable down to phone widths (verified at 390×844):

- at `<=760px` the sidebar becomes an off-canvas drawer with a backdrop, opened
  by the topbar menu button (Escape/backdrop/selection closes it);
- the topbar wraps into a compact identity row plus a horizontally scrolling
  pane-action row; pane drawers (terminal/files/browser/desktop/audit) become
  taller, and their pane tabs scroll sideways;
- safe-area insets (`env(safe-area-inset-*)`) keep the topbar, composer,
  drawers and login card clear of notches and the home indicator;
- touch targets are ≥40px on the main controls, form fields use 16px text
  (avoiding iOS focus zoom), and the terminal uses a 12px font.

## Token quota UI

The Usage panel (`src/components/Usage.tsx`) shows the org's monthly token
quota from `GET /api/usage/quota`:

- `{monthlyTokenLimit, usedTokens, remainingTokens, periodStart}` rendered as
  used / limit, remaining, a progress bar (warn ≥80%, red when over) and the
  period start (UTC month);
- owners/admins get a form that `PUT`s `{monthlyTokenLimit}` — a whole number
  sets the cap, **Remove limit** sends `null` (unlimited);
- members see the read-only quota; a 403 (member PUT), 401, 400 and a server
  without the quota routes (404/405/501) each get a specific message;
- the period is a UTC calendar month, so the start date is rendered in UTC to
  avoid showing the previous month in western timezones.

## Layout

```
index.html                 entry HTML (PWA meta)
public/                    manifest, icons, sw.js, offline.html, favicon
src/api.ts                 typed API client (auth, devices, panes, usage, quota, audit)
src/App.tsx                session shell, responsive drawer, pane tabs
src/components/            Login, Devices, ConversationList, Chat, Terminal, Files,
                           Browser, Desktop, Usage (quota), Audit
src/styles.css             dark theme, responsive/mobile layout, safe areas
```
