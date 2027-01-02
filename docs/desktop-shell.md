# Desktop shell (Tauri v2)

An installable native desktop app wrapping the MoreHelm React SPA across
macOS, Windows, and Linux — with OS keychain session storage, a system tray
and quick-entry window, a hub-served signed update feed, and cross-platform
packaging.

## Architecture: the shell loads the hub, it does not bundle the UI

```
┌──────────────────────────────┐      https://hub:8787 (or http://127.0.0.1:8787)
│ MoreHelm.app (Tauri v2)    │ ─────────────────────────────────────────────►
│  main window = WKWebView     │      the hub serves apps/web/dist (the same
│  Rust backend:               │      bundle the web/PWA client uses) + /api
│   · keychain session store   │      + /updates (the desktop update feed)
│   · tray icon + menu         │  dev: the window points at the Vite dev
│   · updater hooks            │  server on :5173 instead
│   · first-run setup page     │
└──────────────────────────────┘
```

The main window loads the **hub URL directly**. That is a deliberate choice:

- The SPA, its relative `/api` calls and its `wb_session` cookie behave
  exactly as in a browser — browser/PWA users are unaffected (the desktop
  shell adds only the optional `?quick=1` Quick Entry view, the
  `/api/account/pending-screenshot` handoff endpoint, and the public
  `/updates/*` updater feed).
- The shell never bundles its own copy of the UI, so there is nothing to
  fork and nothing to drift: the desktop app always shows the hub's current
  `apps/web/dist`.
- The alternative (bundling `dist` as the Tauri frontend and proxying API
  calls from Rust) was rejected: the SPA's WebSocket panes (terminal, live
  desktop stream) cannot go through a Tauri URI-scheme handler, and a
  `tauri://` origin cannot receive the hub's `SameSite=Lax` cookie without
  hub changes (CORS + credentialed cross-origin auth).

Consequence: the desktop app is useless without a reachable hub — same as
the PWA. That matches the product goal (everything syncs to the hub).

## First launch on macOS

With no hub configured, a Mac shows two choices. Windows and Linux skip this
and show the address and sign-in form described below.

**Connect to a MoreHelm I already have** asks for the address and checks that
`GET /health` there answers as MoreHelm. If the check fails you can still
choose *Use this address anyway*: the check trusts only public certificate
authorities and cannot pass a proxy sign-in page, while the app window can.

**Set up MoreHelm on this computer** says what will be installed and waits for
*Install MoreHelm*. It then runs `scripts/install/install.sh` (hub mode,
default options, the copy built into the app) and shows its output. The
installer clones the `main` branch, so the hub can be newer than the app. When
the hub answers on `http://127.0.0.1:8787`, the screen shows the first-run
setup token and *Open MoreHelm*.

It changes nothing and says why when:

- MoreHelm, or only its device side (Open Terminal), is already set up here and
  this app did not leave that setup unfinished (a re-run would reset the
  address and sandbox settings),
- port 8787 or 18080 is in use,
- the Xcode Command Line Tools are missing (`xcode-select --install`).

Quitting the app during an install can leave it half done. Open the app and
choose setup again; the installer is safe to re-run.

Only the app's own local page can use these two commands
(`src-tauri/capabilities/local-setup.json`, macOS only). The page cannot pass
anything into the installer's command line.

## Hub-URL configuration

First run shows a setup page (`apps/desktop/src/setup.html`, a local Tauri
asset — not part of the SPA) asking for the hub URL, e.g. the Tailscale URL
`https://<host>.<tailnet>.ts.net` or `http://127.0.0.1:8787` when the hub
runs on the same machine. Precedence:

1. `MOREHELM_HUB_URL` environment variable (dev convenience),
2. stored config `~/Library/Application Support/dev.morehelm.desktop/hub.json`
   (plain JSON — the URL is not a secret),
3. debug builds only: `http://127.0.0.1:5173` (Vite dev server), unless
   `MOREHELM_DESKTOP_FORCE_SETUP=1` is set.

The URL is validated on save: `http(s)` only, no embedded credentials, any
path/query/fragment is dropped. Changing the hub URL deletes the stored
session for the old hub, so a token can never be presented to a new hub.

A hub with **built-in TLS and a self-signed certificate** (see
[`docs/tls-and-csrf.md`](tls-and-csrf.md)) is rejected by the webview until
the certificate is trusted in the operating system's trust store — the
shell never silently accepts a certificate and has no fingerprint-pinning
bypass. Compare the SHA-256 fingerprint the hub logs at startup with the
one from `scripts/generate-local-cert.sh` first, then trust the
certificate on the machine running the shell (macOS: Keychain Access,
*Always Trust* for SSL). `tailscale serve` avoids this entirely by serving
a trusted Tailscale certificate.

## Session + OS keychain design

The hub authenticates with the HttpOnly `wb_session` cookie
(`apps/server/src/tenancy.ts`, 30-day TTL). JavaScript can never read it,
so the shell obtains the token itself:

1. **Login** — the setup page collects email + password and calls the Rust
   command `desktop_login`. Rust POSTs the credentials to the hub's existing
   `/api/auth/login` (reqwest, rustls) and reads the `wb_session` value from
   the `Set-Cookie` response header. The login response body never contains
   the token.
2. **Store** — the token goes into the OS keychain via the `keyring` crate
   (macOS Keychain Services, Windows Credential Manager, Linux Secret
   Service), service `dev.morehelm.desktop`, account = hub origin
   (`https://host:8787`). It is never written to a plaintext file or a log.
   The creating app can read its own item without a macOS prompt.
3. **Present** — Rust injects the token into the webview with Tauri's
   `set_cookie`, mirroring the hub's own cookie attributes (HttpOnly,
   SameSite=Lax, 30-day Max-Age, Secure only over https; a Domain attribute
   only for DNS names — an IP literal cannot be a domain cookie). On macOS
   this blocks until WKWebView confirms, so the navigation right after it
   sees the cookie. The SPA then loads authenticated, unchanged.
4. **Restore** — on launch, Rust reads the keychain token, validates it with
   `GET /api/auth/me`, and injects it before the SPA loads. A token the hub
   rejects (expired/revoked) is deleted so the user signs in again; a token
   that cannot be checked because the hub is unreachable is injected anyway
   and the webview sorts it out when the hub comes back.
5. **Logout** — tray *Sign Out* (or the command `desktop_logout`) calls
   `POST /api/auth/logout` best-effort, deletes the keychain entry, deletes
   the webview cookie, and shows the hub login page.
6. **Fallback** — the webview's own cookie store also persists the session
   across restarts, so the keychain token is the restore path when that
   store is cleared or the cookie expires.

**OIDC/SSO users** log in through the hub page inside the webview instead
(*Continue without signing in* on the setup page): the shell cannot perform
the OIDC flow from Rust, and their session lives only in the webview cookie
store (also persistent across restarts). No keychain entry is created for
them.

## System tray / menu-bar presence

Closing the window hides the app to the tray instead of quitting (macOS
convention for a menu-bar app); Quit lives in the tray menu. The menu is:

- **Show MoreHelm** — show + focus the window (also on double-clicking
  the tray icon),
- **Quick Entry** — summon the quick-entry window (see *Quick entry*
  below; the menu shows its shortcut),
- **Open Hub in Browser** — opens the configured hub URL in the default
  browser (opener plugin),
- **Check for Updates…** — see below,
- **Sign Out** — hub logout + keychain/webview session removal,
- **Quit MoreHelm**.

The tray icon is a 44px template image (`src-tauri/icons/tray-icon@2x.png`,
the mark without its tile) rendered monochrome so it follows light/dark
menu-bar appearance.

## Quick entry

A global shortcut summons a small prompt window from anywhere, including
while the app is resident in the tray with its main window hidden:

- **Shortcut** — Cmd+Shift+O on macOS, Ctrl+Shift+O elsewhere
  (`quick_entry::QUICK_ENTRY_SHORTCUT_LABEL` / `quick_entry_shortcut()` in
  `src-tauri/src/quick_entry.rs`). Registration is best-effort: if another
  app owns the combination, the shell logs the failure and still starts;
  the tray menu's *Quick Entry* item is the fallback summon. Pressing the
  shortcut while the window is visible dismisses it.
- **The window is the hub, not a native form.** It is a second webview
  loaded with the hub URL plus `?quick=1`; the SPA bundle renders a
  minimal prompt UI for that flag (`apps/web/src/components/QuickEntry.tsx`,
  contract in `apps/web/src/quick-entry.ts`). A submission therefore runs
  through the hub's normal API — `POST /api/conversations` then
  `POST /api/conversations/:id/prompt`, CSRF and all — with the webview's
  existing session cookie: the same session the main window uses, for
  every sign-in type (native, OIDC, continue-without-sign-in), with no
  second login and no shell-side credential. The device picker starts on
  the most recently used device (the full app records it in localStorage
  on conversation selection; both windows share the origin's store) and
  falls back to the first device.
- **The page talks back by navigating.** The shell's `on_navigation`
  handler intercepts three targets before they load and cancels them:
  the `?c=<conversationId>` deep link (hide quick entry, open the
  conversation in the main window — the notification click-through path),
  `/__quick_entry_close__` (Esc: hide), and `/__quick_entry_signin__`
  (hide, focus the main window). Only the hub's own origin can trigger a
  shell action. No Tauri IPC is exposed to the remote page, matching the
  capability design; the sentinel paths exist only as signals and are
  never meant to be served.
- **Dismissal** — Esc, the shortcut again, losing focus, or the window's
  close button all hide the window (close is intercepted, not destroyed);
  the next summon reloads the page, so no stale prompt, device list or
  session state is presented.
- **Failure honesty** — an unreachable hub and an expired session are
  stated in plain words in the window, with Retry / *Open MoreHelm*
  offered; a failed submit keeps the typed prompt in the field, and a
  retry after a half-completed submit reuses the created conversation
  instead of duplicating it. With no hub configured, the shortcut simply
  shows the main window (first-run setup).

The page-contract helpers (`apps/server/test/quick-entry.test.ts`), navigation
classification, and shortcut construction (`quick_entry.rs`) are covered by
unit tests; verify global shortcut registration, window focus behavior, and
submit hand-off in a GUI desktop session.

## Updater — hub-served feed, signed artifacts

`tauri-plugin-updater` is wired end to end: the *Check for Updates…*
items — in the menu bar, immediately after *About* (in the app menu on
macOS, in *Help* on Windows/Linux; see `apps/desktop/src-tauri/src/menu.rs`)
and in the tray menu — check, show a native dialog with the result, and —
only after an explicit OK in the confirmation dialog — download,
signature-verify and install the update, then restart into it. A failed
check is explained in plain words (the raw error goes to the log): a hub
that has published nothing yet is reported as exactly that.

The feed is served **by the hub the app is signed into** — no third-party
host, and no rebuild to change where updates come from:

- **Feed endpoint, built at runtime** (`apps/desktop/src-tauri/src/updater.rs`):
  the shell takes its configured hub URL and checks
  `{hub}/updates/latest.json`. The static endpoint in `tauri.conf.json`
  (`http://127.0.0.1:8787/updates/latest.json`, the default local hub) is
  only the fallback for the pre-setup state, when no hub is configured yet.
  In a debug build pointed at the Vite dev server (`:5173`) there is no
  feed, so the check reports *NotConfigured* instead of failing on Vite's
  SPA fallback.
- **Hub side** (`apps/server/src/routes/updates.ts`): `GET /updates/latest.json`
  and `GET /updates/:file` serve the files the operator placed in the
  directory named by `MOREHELM_UPDATES_DIR`. Unset (or no release
  published yet) → both routes answer 404 and the desktop app reports
  updates as not set up. The routes are public, like `GET /health`: the
  feed is identical for every org and carries no org/user data. Only
  operator-placed files under a safe basename are served (no traversal, no
  dotfiles, allowlisted artifact extensions).
- **Publishing a release** (`scripts/make-update-feed.mjs`): scan the signed
  bundler output, read each `.sig`, and write `latest.json` (Tauri static
  JSON: `version`, `notes`, `pub_date`, `platforms`) plus copies of the
  artifacts into an output dir (default `./updates/`, git-ignored). Then
  point the hub at that dir (`MOREHELM_UPDATES_DIR`, or the read-only
  volume in `docker-compose.yml` for a Docker hub) and recreate the hub.
  An artifact without a matching `.sig` aborts the script — unsigned
  artifacts are never published. Artifact mapping (Tauri v2,
  `createUpdaterArtifacts: true`):
  - macOS `bundle/macos/*.app.tar.gz` (+ `.sig`) → `darwin-<arch>`
  - Windows `bundle/nsis/*-setup.exe` (+ `.sig`) → `windows-<arch>`,
    `bundle/msi/*.msi` (+ `.sig`) → `windows-<arch>-msi`
  - Linux `bundle/appimage/*.AppImage` (+ `.sig`) → `linux-<arch>`
  (`.dmg` / `.deb` are installers, not updater artifacts, and are not
  published to the feed.)
- **Signing keypair**: generate a minisign/Ed25519 keypair outside the
  repository using the Tauri CLI
  (`npx @tauri-apps/cli signer generate -w <path-outside-repo>`). The
  matching public key is stored in `apps/desktop/src-tauri/tauri.conf.json`
  (`plugins.updater.pubkey`); never commit the private key. Protect
  production signing keys with a passphrase and store them in an encrypted
  secret manager or CI repository secrets (`TAURI_SIGNING_PRIVATE_KEY` and
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` — see *Signing* below). **If the
  private key is lost, no future signed update can be produced for existing
  installs** — back it up off the build host, separate from the repository.
- **Trust model**: the minisign signature on each artifact, verified by the
  plugin against the baked-in public key, is the trust anchor — not the
  transport. That is why the feed may be served over plain HTTP from a
  local hub (`dangerousInsecureTransportProtocol: true` in
  `tauri.conf.json`) and why `requireSignedVersion: true` is on: the
  signature's trusted comment must carry the version the feed announces, so
  a tampered feed cannot pair an inflated version with an older signed
  artifact and force a downgrade. Without a private key at build time
  `tauri build` still produces the `.app`/`.dmg`/installers but **no**
  signed updater artifact (no `.app.tar.gz` / `.sig`); the feed script
  refuses to publish such a build.
- **GitHub Releases as an alternative**: if an operator prefers it, the only
  changes are the feed source — point `tauri.conf.json`'s
  `plugins.updater.endpoints` at the release's `latest.json` URL (or keep
  the hub feed and mirror the artifacts there) and publish
  `make-update-feed.mjs`'s output as release assets. The signing key, the
  `latest.json` format and the desktop code are identical; the hub feed
  stays the default because the app already trusts the hub.

## Signing

Two different signatures, two different keys — do not confuse them:

**1. Updater signing.** The Ed25519/minisign keypair above signs updater
artifacts, and `apps/desktop/src-tauri/tauri.conf.json` (`plugins.updater.pubkey`)
holds the matching public key. Store the private key outside the repository
(for example `~/.secrets/morehelm-signing/tauri-updater.key`, mode `600`),
protect production signing keys with a strong passphrase, and pass both
`TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` everywhere
signed release artifacts are built (including CI). Operator checklist:

- **Back up the private key and its passphrase** off the build host (an
  encrypted password manager, KMS/Vault, or offline backup). Losing the key
  strands every installed desktop app on its current version until users
  reinstall — there is no recovery.
- **Configure CI secrets** named `TAURI_SIGNING_PRIVATE_KEY` (the *contents*
  of the key file) and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (if passphrase-protected)
  in repository Actions secrets. Without `TAURI_SIGNING_PRIVATE_KEY`, the
  `desktop-bundle` CI job disables updater artifact signing via
  `--config '{"bundle":{"createUpdaterArtifacts":false}}'` so native installers
  still build end-to-end, and skips the signed feed validation step.

**2. macOS code signing + notarization.** By default the
bundle is signed **ad-hoc** (`signingIdentity: "-"`), with no certificate. It runs
on the build machine. On other Macs Gatekeeper blocks the first launch, and the
person can allow it under System Settings > Privacy & Security. For **zero-cost
internal corporate signing** (internal PKI CA + MDM), follow
[`docs/AGENT-INTERNAL-SIGNING.md`](AGENT-INTERNAL-SIGNING.md). For public
distribution outside managed devices, you need:

- An **Apple Developer Program membership** ($99/yr) and a **Developer ID
  Application certificate** (created in Xcode or the Developer portal, on
  the Mac that builds releases). Then either set
  `bundle.macOS.signingIdentity` in `tauri.conf.json` to the certificate's
  name, or pass `APPLE_SIGNING_IDENTITY` at build time — Tauri reads the
  env var, so no config change is needed.
- **Notarization credentials**: an Apple ID (`APPLE_ID`), an **app-specific
  password** for that Apple ID (`APPLE_PASSWORD`, created at
  appleid.apple.com — never the real Apple ID password), and the Team ID
  (`APPLE_TEAM_ID`). Tauri notarizes automatically when all three are set
  at build time. Notarization also needs `bundle.macOS.hardenedRuntime` set to
  `true`, with an entitlement for the microphone, which dictation uses. Without
  notarization Gatekeeper still blocks the app on
  other Macs even when it is Developer ID signed.
- Nothing here is needed for the updater to work: the updater verifies its
  own minisign signature, not the macOS code signature.

**Windows code signing (not done).** The NSIS/MSI installers are unsigned
today; Windows SmartScreen will warn on first install on another machine.
What it needs: a code-signing certificate (an EV certificate, or Azure
Trusted Signing, which is the current practical route for an individual),
then the certificate thumbprint in `bundle.windows` (`certificateThumbprint`,
`digestAlgorithm`, `timestampUrl`) or the equivalent env vars at build
time. Not wired yet — record the decision when a certificate exists.

**Linux signing (nothing to do).** AppImage/`.deb` are distributed unsigned
by convention; no Linux code-signing step is planned.

## Build / run

Prerequisites (macOS): Xcode Command Line Tools, Node 24+, and Rust —
installed in user scope with rustup (`~/.cargo`, no sudo). The repo's
`apps/desktop/package.json` is part of the npm workspace
(`@tauri-apps/cli` + `@tauri-apps/api`).

From the repository root:

```sh
npm run dev -w apps/desktop     # shell + Vite dev server (:5173) + hub (:8787)
npm run build -w apps/desktop   # .app + .dmg in
                                # apps/desktop/src-tauri/target/release/bundle/
```

`tauri build` runs `npm run build -w apps/web` first (the SPA the hub
serves), then the Rust release build (LTO on). `cargo check` / `cargo test`
run in `apps/desktop/src-tauri`. First-run setup is the local `setup.html`
page; the main window is created in Rust (`src/main.rs`), not from
`tauri.conf.json`'s `app.windows`.

Signed release build (produces the updater artifacts):

```sh
export TAURI_SIGNING_PRIVATE_KEY="$(cat /path/to/tauri-updater.key)"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD="<key-passphrase>"   # required when key is passphrase-protected
npm run build -w apps/desktop   # + .app.tar.gz / .app.tar.gz.sig in bundle/macos/
node scripts/make-update-feed.mjs --base-url https://<hub-host>:8787/updates
```

Headless / SSH build (plain `.dmg`, no GUI session):

```sh
npm run build:dmg-headless -w apps/desktop   # CI=true tauri build --bundles dmg
```

Over SSH there is no GUI session, so the DMG bundler's Finder styling step
(`bundle_dmg.sh` driving Finder through AppleScript) times out
(`AppleEvent -1712` / `-10810`) and the `.dmg` step fails — the `.app`
itself builds fine. With `CI=true` the bundler skips the Finder styling and
produces a plain DMG containing `MoreHelm.app` and the `Applications`
symlink (drag-to-install still works, without an arranged icon layout or
background image). The styled-DMG path used by interactive GUI builds is
unchanged — `npm run build -w apps/desktop` without `CI=true` still applies
Finder styling when a GUI session exists.

Notes:

- `--bundles dmg` builds only the DMG: it consumes the standalone
  `bundle/macos/MoreHelm.app` (the bundler cleans it after packing), so
  run the full `npm run build -w apps/desktop` when the standalone `.app`
  (or the updater `.app.tar.gz`) is also wanted.
- An unsigned full build exits 1 at the updater-signing step ("A public key
  has been found, but no private key") after producing the `.app` and
  `.dmg` — that is pre-existing behaviour when `TAURI_SIGNING_PRIVATE_KEY`
  is unset, not a headless failure. The `build:dmg-headless` command exits
  0 because it builds no updater artifacts.

## Windows / Linux

Packaging is wired, not yet run on those OSes:

- `tauri.conf.json` now lists all bundle targets —
  `["app", "dmg", "nsis", "msi", "appimage", "deb"]` — and the Windows
  bundler's `icons/icon.ico` exists (generated with
  `scripts/generate-icons.mjs`). The
  bundler only emits the targets for the OS it runs on, so one
  `tauri build` per runner covers each platform.
- The keychain code already abstracts the store (`keyring` → Credential
  Manager on Windows, Secret Service on Linux); the cookie injection uses
  Tauri's cross-platform `set_cookie`, so the session flow should carry
  over unmodified. It has not been run on either OS.
- CI desktop release builds run natively per target OS (Linux, macOS, Windows):
  Node 24, Rust stable, the Linux WebKitGTK/AppIndicator deps,
  `npm ci`, `tauri build` (with `TAURI_SIGNING_PRIVATE_KEY` from the repo
  secret when present), a feed-generation validation step
  (`make-update-feed.mjs` against that runner's artifacts — it must find
  every signed artifact and emit a well-formed `latest.json`), then uploads
  the bundles as `morehelm-desktop-<os>` artifacts. Cross-compiling across
  host operating systems is not used: each target platform requires its
  native bundler toolchain (WiX/NSIS on Windows, WebKitGTK on Linux), so CI
  builds natively on each target OS runner. On Windows the CLI downloads the
  WiX toolset and NSIS automatically on first use (network required on the
  runner); on Linux the job installs the WebKitGTK/AppIndicator system
  packages first.

## Testing & verification

Automated tests:

- `cd apps/desktop/src-tauri && cargo test` — unit tests for hub-URL
  normalization, `Set-Cookie` parsing, login/restore/logout flows,
  update-feed URL resolution, quick-entry navigation/shortcuts, notification
  polling, and screenshot-to-chat helpers.
- `apps/server/test/updates.test.ts` — hub update feed routes (disabled → 404,
  `latest.json` and artifact serving, path-traversal/dotfile/extension
  rejection, malformed feed handling).

Manual GUI session checklist (macOS keychain writes, system tray menus,
global shortcuts, and in-app update restarts require a logged-in GUI desktop
session):

1. First-run setup page → sign in with a password account → confirm the
   keychain entry is stored and the SPA loads authenticated.
2. Quit and relaunch → confirm the saved session restores from the OS
   keychain without showing the login page.
3. Tray menu actions (*Show MoreHelm*, *Quick Entry*, *Open Hub in Browser*,
   *Sign Out*, *Quit MoreHelm*) and global Quick Entry shortcut
   (`Cmd+Shift+O` / `Ctrl+Shift+O`).
4. OIDC login inside the webview (*Continue without signing in*).
5. *Check for Updates…* against a hub serving a signed feed in
   `MOREHELM_UPDATES_DIR` (download → signature verify → install → restart).

## Known limitations

- Paid commercial Apple Developer notarization and Windows EV/OV code-signing
  certificates are optional for public distribution. For **zero-cost internal
  company signing** using an internal PKI/CA + MDM/GPO and free Tauri Ed25519
  updater keys, see [`docs/AGENT-INTERNAL-SIGNING.md`](AGENT-INTERNAL-SIGNING.md).
- Native screenshot-to-chat (`screenshot.rs`, `Cmd/Ctrl+Shift+S` →
  `/api/account/pending-screenshot`) requires macOS Screen Recording
  permission on macOS hosts.
- Windows and Linux desktop bundles require native OS runners with
  `TAURI_SIGNING_PRIVATE_KEY` configured in CI secrets to produce signed
  updater artifacts.
- Update checks are manual (*Check for Updates…*); there is no background
  scheduled update poll.
- Automated UI/E2E harnesses for `setup.js`, tray interactions, and full
  in-app updater installation are not yet automated and rely on the GUI
  session checklist above.

## Files

- `apps/desktop/package.json` — workspace package (`tauri dev` / `tauri build`)
- `apps/desktop/src-tauri/src/local_setup.rs` — first launch on macOS: address
  check and the bundled installer
- `apps/desktop/src/setup.html`, `apps/desktop/src/setup.js` — first-run page
- `apps/desktop/src-tauri/tauri.conf.json` — app/bundle/updater config
  (real pubkey, hub feed endpoint, all bundle targets)
- `apps/desktop/src-tauri/Cargo.toml` — Rust deps (tauri 2.13, updater,
  opener, dialog plugins, keyring, reqwest/rustls, cookie)
- `apps/desktop/src-tauri/src/main.rs` — window creation, hide-on-close, tray
- `apps/desktop/src-tauri/src/config.rs` — hub-URL config + validation
- `apps/desktop/src-tauri/src/menu.rs` — native macOS/desktop application menu
- `apps/desktop/src-tauri/src/notify.rs` — desktop notification polling & deep links
- `apps/desktop/src-tauri/src/quick_entry.rs` — global shortcut & Quick Entry window (`?quick=1`)
- `apps/desktop/src-tauri/src/screenshot.rs` — native region capture & screenshot handoff
- `apps/desktop/src-tauri/src/session.rs` — keychain session, login, cookie
  injection/restore, logout (+ small test module)
- `apps/desktop/src-tauri/src/tray.rs` — tray icon + menu
- `apps/desktop/src-tauri/src/updater.rs` — runtime feed endpoint, update
  check/install + dialogs (+ feed-URL tests)
- `apps/desktop/src-tauri/icons/` — `icon.png`/`icon.icns`/`icon.ico` (from
  the PWA icon) + tray icons
- `apps/web/src/components/QuickEntry.tsx`, `apps/web/src/quick-entry.ts` —
  lightweight `?quick=1` Quick Entry SPA view
- `apps/server/src/routes/screenshot-handoff.ts` — authenticated pending
  screenshot handoff (`POST/GET /api/account/pending-screenshot`)
- `apps/server/src/routes/updates.ts` — hub-served update feed
  (`GET /updates/latest.json`, `GET /updates/:file`)
- `apps/server/test/updates.test.ts` — feed tests (5)
- `scripts/make-update-feed.mjs` — feed generator (bundler output →
  `latest.json` + signed artifacts)
- `.github/workflows/ci.yml` — `desktop-bundle` job (macOS/Windows/Linux)

Standard browser and PWA flows remain unaffected; the hub and SPA additions
are strictly scoped to `?quick=1` Quick Entry, `/api/account/pending-screenshot`,
and the optional public update feed (`GET /updates/*`).

## Sign in with your browser

The app's sign-in screen has **Sign in with your browser**. It opens your normal
browser at the hub, so existing sessions, passkeys from your identity provider
and password managers work. After you confirm there (check that both show the
same short code), a `morehelm://auth` link returns to the app.

The link carries a one-time code that lasts 2 minutes and only works with a
secret the app keeps in memory, so a copied link is useless. If the app was
closed in between, start again. Signing in inside the app window still works.

