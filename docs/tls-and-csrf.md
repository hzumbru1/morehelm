# Built-in TLS + CSRF tokens

Two hardening features for the hub that share one goal: keeping the hub safe
to reach from a browser on a local network or tailnet without trusting the
network itself.

- **CSRF tokens** protect every state-changing browser request. On by
  default, no configuration.
- **Built-in TLS** lets the hub serve HTTPS directly with a local
  certificate. Opt-in, off by default; plain HTTP keeps working exactly as
  before when it is off.

## CSRF tokens

### How it works

Double-submit cookie, the standard approach for cookie-authenticated SPAs:

1. The browser fetches `GET /api/auth/csrf` (public, unauthenticated). The
   hub generates a random 256-bit token, returns `{ csrfToken }`, and sets
   it as the readable `overseeker_csrf` cookie (`Path=/`, `SameSite=Lax`,
   `Secure` exactly when the session cookie is, 30-day `Max-Age`).
2. The web SPA (and the desktop-shell webview, which runs the same SPA)
   sends the token back as the `x-csrf-token` header on every unsafe
   request (`POST`/`PUT`/`PATCH`/`DELETE`). WebSocket handshakes cannot
   carry headers, so the terminal and live-desktop sockets send it as the
   `csrfToken` query parameter instead.
3. The hub accepts the request only when the submitted token equals the
   cookie, compared in constant time. A missing, malformed, or mismatched
   token is rejected with `403 { error: 'csrf token missing or invalid' }`
   before any handler runs.

The token is bound to the cookie, not to the session, so it also protects
login and registration (login CSRF) before any session exists. It is the
primary defence; the pre-existing same-origin guard
(`Origin`/`Referer`/`Sec-Fetch-Site` checks in `apps/server/src/security.ts`)
stays as defence in depth — a cross-origin request is rejected even with a
valid token.

### Which requests need a token

Only requests with **browser provenance** — an `Origin`, `Referer`, or
`Sec-Fetch-Site` header. Browsers always attach `Origin` to unsafe requests
and `Sec-Fetch-Site` to all requests, and a malicious site cannot suppress
them from a victim's browser. A request with none of these headers is a
non-browser API client and is exempt:

| Client | Token needed? | Why |
| --- | --- | --- |
| Web SPA / PWA (browser) | Yes — sent automatically by `apps/web/src/api.ts` | Browser, cookie auth |
| Desktop shell webview | Yes — same SPA code | Browser, cookie auth |
| Desktop shell Rust login (`POST /api/auth/login` via reqwest) | No | No browser headers; manages its own credentials |
| `curl` / scripts / API clients | No | No browser headers; send the session cookie explicitly |
| Mobile app (future, cookie auth) | Yes if it sends `Origin`/`Sec-Fetch-Site`; otherwise no | Same rule — fetch `GET /api/auth/csrf` first if it sends browser headers |

Non-browser clients keep working exactly as before. A script that *does*
send an `Origin` header can fetch a token first from `GET /api/auth/csrf`
and send it as `x-csrf-token` — the endpoint is public and the cookie it
sets is the other half of the check.

The web client (`apps/web/src/api.ts`) fetches the token lazily before its
first unsafe request, caches it in memory, and retries once with a fresh
token after a `403 csrf token missing or invalid` (the first attempt was
rejected before any handler ran, so repeating it is safe). If the token
endpoint is unreachable — an older hub without the endpoint — the request
is still sent and the hub's same-origin guard applies.

### The `open` hand-off token

`GET /api/workspaces/:id/open` performs an OpenChamber login as a side
effect of a top-level navigation, so the double-submit check cannot cover
it (navigations carry no header, and `SameSite=Lax` deliberately allows
cross-site top-level GETs). It therefore requires a dedicated credential
(`src/handoff-tokens.ts`):

1. The Workspaces panel's Open button calls
   `POST /api/workspaces/:id/open-token` — an ordinary unsafe request, so
   the CSRF token and same-origin guard above apply; a cross-site page
   cannot make a victim's browser call it.
2. The hub replies `{ token, openUrl, expiresAt }`. The token is
   HMAC-SHA256-signed (key derived from `INSTANCE_SECRET_KEY`), bound to
   the workspace, the user and the session, and expires after 60 s.
3. The panel navigates to `openUrl`
   (`GET /api/workspaces/:id/open?hand-off=<token>`). The hub verifies the
   signature, expiry and binding and consumes the token — single-use: the
   redemption insert into `workspace_handoff_tokens` is the decision
   point — *before* the workspace password is decrypted or OpenChamber is
   contacted. A missing, invalid, expired or replayed token is a `403`
   (browsers are redirected to `/?open_error=workspace_handoff_invalid`)
   and no login is attempted.

Both hand-off endpoints are rate-limited per session (10 attempts per
5 minutes each; a `429`, with browsers redirected to
`/?open_error=workspace_rate_limited`), which also caps repeated
credential use against OpenChamber. A tokenless `GET /api/workspaces/:id/open`
never performs a login, preventing cross-site forced hand-offs even when a
browser sends a `SameSite=Lax` session cookie on top-level navigation. The
token is never logged or audited.

### What the token does not cover

- **Safe methods.** `GET`/`HEAD`/`OPTIONS` never need a CSRF token. The
  one state-changing GET, `GET /api/workspaces/:id/open` (a login hand-off
  as a side effect of a navigation), is gated by its own credential
  instead: a signed, single-use hand-off token the SPA mints through
  `POST /api/workspaces/:id/open-token` (a normal CSRF-protected request)
  and appends as `?hand-off=<token>`. See "The `open` hand-off token"
  above.
- **Cross-site scripting.** Any XSS that can run JavaScript in the hub's
  origin can read the token (the cookie is readable by design — that is
  what double-submit means) and forge requests. The token defends against
  cross-site request forgery, not against script injection.

## Built-in TLS

### When to use it

| Setup | TLS | How |
| --- | --- | --- |
| `tailscale serve` in front (recommended) | Terminated by Tailscale | Leave built-in TLS **off**; `tailscale serve` proxies plain HTTP on `127.0.0.1:8787` |
| Reverse proxy in front (Caddy/nginx/…) | Terminated by the proxy | Leave built-in TLS **off** |
| Cloudflare Tunnel in front | Terminated by Cloudflare | Leave built-in TLS **off**; `PUBLIC_URL` = the tunnel's `https://` origin and `TRUST_PROXY=loopback` on a per-user install — see [`docs/cloudflare-tunnel.md`](cloudflare-tunnel.md) |
| Direct access: LAN IP, tailnet IP, or a host with no proxy | Built-in | Enable as below |
| Loopback only (`127.0.0.1`) | None needed | Plain HTTP; the browser treats loopback as trustworthy |

Do **not** enable built-in TLS and `tailscale serve` at the same time:
`tailscale serve --bg 8787` expects a plain-HTTP upstream on `127.0.0.1:8787`
and will fail to proxy a hub that serves HTTPS there. Pick one terminator.

### Setup — direct access with a self-signed certificate

1. Generate a certificate for the names the hub is reached at (repeat
   `--host` for each; include the Tailscale hostname and tailnet IP when
   the hub is reached that way):

   ```sh
   scripts/generate-local-cert.sh --out ~/.overseeker/tls \
       --host hub.example.ts.net --host 100.64.0.1
   ```

   This writes `~/.overseeker/tls/fullchain.pem` (certificate) and
   `~/.overseeker/tls/privkey.pem` (private key, mode `0600`), valid for
   825 days, and prints the certificate's SHA-256 fingerprint. The script
   refuses to overwrite existing files unless `--force` is given, and the
   key is never printed or logged. (It needs only `openssl`.)

   The same files work with `mkcert` or any other local CA if you prefer
   one; the hub only requires PEM files, leaf certificate first.

2. Point the hub at the files and set `PUBLIC_URL` to the `https://`
   origin (this also makes the session cookie `Secure`):

   ```sh
   TLS_ENABLED=1
   TLS_CERT_FILE=/path/to/tls/fullchain.pem
   TLS_KEY_FILE=/path/to/tls/privkey.pem
   PUBLIC_URL=https://hub.example.ts.net:8787
   ```

   Where the variables go depends on the install:
   - **Per-user installer:** add them to `~/.overseeker/etc/hub.env`,
     then restart the hub (`launchctl kickstart -k gui/$UID/dev.overseeker.server`
     on macOS, or `systemctl --user restart overseeker-server.service` on Linux).
   - **Docker Compose:** mount the directory read-only into the app
     container and set the in-container paths (see the commented block in
     `docker-compose.yml`):
     ```yaml
     volumes:
       - ~/.overseeker/tls:/tls:ro
     environment:
       TLS_ENABLED: "1"
       TLS_CERT_FILE: /tls/fullchain.pem
       TLS_KEY_FILE: /tls/privkey.pem
       PUBLIC_URL: https://hub.example.ts.net:8787
     ```
     Then `docker compose up -d`. The certificate lives on the host; the
     container only reads it. Rotating the certificate is replacing the
     host files and recreating the app container.

3. Restart the hub. It logs the scheme and the certificate fingerprint —
   never the certificate or key:

   ```text
   overseeker server listening on https://0.0.0.0:8787
   {"tlsFingerprintSha256": "AA:BB:CC:…"}
   ```

   **Compare the logged fingerprint with the one the generator printed
   before trusting anything.** They must match character for character;
   if they do not, the hub is serving a different certificate than the one
   you generated — stop and investigate. (`openssl x509 -in
   fullchain.pem -noout -fingerprint -sha256` prints it in the same
   format.)

4. Trust the certificate on each client (below). Until then browsers and
   the desktop shell will refuse the connection — that is the point.

A misconfigured setup fails fast at startup with a named error
(`TLS_ENABLED=1 requires TLS_CERT_FILE …`, `cannot read TLS private key
file …`, `… is not a valid PEM certificate`) instead of starting
half-configured. Setting both files without `TLS_ENABLED` also enables
TLS; setting only one file is an error.

### How clients handle the self-signed certificate

**The desktop shell and the web client never silently accept a
certificate.** There is no fingerprint pinning or validation bypass in the
app: the shell loads the hub URL in a system webview (WKWebView on macOS,
WebView2 on Windows, WebKitGTK on Linux), and the webview applies the
operating system's trust store exactly like a browser. A self-signed
certificate is rejected until the operator explicitly trusts it:

- **macOS:** open the certificate in Keychain Access (double-click
  `fullchain.pem`, or `security add-trusted-cert -d -r trustRoot -k
  ~/Library/Keychains/login.keychain-db fullchain.pem`), set it to
  *Always Trust* for SSL, and compare its SHA-256 fingerprint with the
  one from step 3 first. The desktop shell's WKWebView and Safari then
  accept the hub; the fingerprint the hub logs at startup is the value to
  compare.
- **Windows:** install `fullchain.pem` into *Trusted Root Certification
  Authorities* for the current user (`certmgr.msc` → import), after
  comparing the fingerprint.
- **Linux:** copy `fullchain.pem` to the system trust store (e.g.
  `/usr/local/share/ca-certificates/overseeker.crt` + `update-ca-certificates`
  on Debian/Ubuntu) after comparing the fingerprint.
- **Browsers:** the same OS trust store applies (Chrome/Edge/Safari use
  it; Firefox uses its own — import the certificate into Firefox's
  Authorities tab instead).

If the fingerprint does not match, **do not trust the certificate** and do
not click through the browser warning: either the hub is serving a
different certificate than you generated, or something is intercepting
the connection. Fix the hub side first.

The alternative that avoids all of this is `tailscale serve`, which serves
a publicly trusted Tailscale certificate for the `<host>.<tailnet>.ts.net`
name — that stays the recommended path whenever Tailscale is available.

### What changes for the hub

- The hub serves HTTPS on the same port (`PORT`, default `8787`); there
  is no separate TLS port.
- `PUBLIC_URL` must be the `https://` origin for the session cookie to get
  the `Secure` attribute. If TLS is on but `PUBLIC_URL` is still `http://`,
  the hub starts and warns once in the log — the cookie still works over
  HTTPS, it is just not marked `Secure`.
- The healthchecks in `docker-compose.yml` and the `Dockerfile` are
  protocol-aware: with built-in TLS on (TLS_ENABLED truthy, or both TLS
  files set) the Node probe speaks HTTPS to `127.0.0.1:8787` with
  verification disabled for that loopback liveness check only, so the
  container reports healthy with TLS on or off. (Before this fix the probe
  spoke plain HTTP and a TLS hub reported unhealthy; if you run an older
  image, override the healthcheck in a `docker-compose.override.yml` or
  check `/health` from the host with `curl -k https://…` instead.) There
  is no separate plain-HTTP listener when TLS is on, and
  `scripts/docker-update.sh` likewise polls the HTTPS health URL when TLS
  is configured in `.env`.
- The per-user installer, `tailscale serve`, and Docker Compose all work
  exactly as before when TLS is off (the default).

### Rotation and expiry

The certificate is valid for 825 days. Before it expires, generate a new
one into the same directory (the script refuses to overwrite without
`--force`), restart the hub, compare the new fingerprint in the log, and
re-trust it on each client. There is no automatic renewal: a local
self-signed certificate has no ACME issuer. If that becomes a burden,
switch to `tailscale serve`.

## Configuration reference

| Variable | Default | Notes |
| --- | --- | --- |
| `TLS_ENABLED` | *(unset = off)* | `1`/`true` to serve HTTPS directly. Both files still required. |
| `TLS_CERT_FILE` | *(unset)* | PEM certificate file (leaf, or leaf + chain). Setting both files enables TLS without `TLS_ENABLED`. |
| `TLS_KEY_FILE` | *(unset)* | PEM private key file, unencrypted. Never commit it; mode `0600`. |
| `PUBLIC_URL` | `http://127.0.0.1:8787` | Set to the `https://` hub origin when TLS is on, so session cookies get `Secure`. |

CSRF has no configuration: it is always on for browser requests (see above).

## Plain HTTP without TLS: the exposure warning

With TLS off (the default), whether plain HTTP is a problem depends on
where the hub socket is reachable from:

- **No warning** — built-in TLS is on; a trusted proxy is declared
  (`TRUST_PROXY`), meaning a TLS-terminating proxy or tunnel (e.g.
  `tailscale serve` or a Cloudflare Tunnel) is the public face and its
  forwarded-proto signal is honoured; or the hub binds loopback only, or a Tailscale address
  (`100.64.0.0/10`) / `*.ts.net` name — tailnet traffic is already
  WireGuard-encrypted, so HTTP there does not cross the network in the
  clear.
- **Warning** — anything else: a LAN address, a wildcard bind
  (`0.0.0.0`), or a public hostname served over plain HTTP. Sign-in
  credentials and session cookies then cross the network unencrypted,
  and the hub says so twice: a `plain-HTTP exposure` warning in the
  startup log, and the same warning in **Settings → Instance**
  (`plainHttpWarning` on `GET /api/admin/system`).

The warning never blocks startup: development and trusted-LAN setups
are legitimate. The one shape that must never serve — production
(`NODE_ENV=production`) with a non-loopback `PUBLIC_URL` over HTTP —
already fails fast in `assertProductionDeployment`; the warning covers
every other way of ending up exposed. To clear it, serve HTTPS
(built-in TLS, `tailscale serve`, or a reverse proxy with
`TRUST_PROXY` set) or bind the hub to loopback/a tailnet address only.
