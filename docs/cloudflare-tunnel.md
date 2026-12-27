# Cloudflare Tunnel (cloudflared)

A user-managed way to reach the hub over HTTPS from anywhere, as an
alternative to the [Tailscale path](docker.md#remote-access-tailscale-or-cloudflare-tunnel).
MoreHelm does not bundle, install or configure cloudflared and never
creates the tunnel: you run Cloudflare's `cloudflared` daemon yourself,
it dials out to Cloudflare, and Cloudflare terminates the public HTTPS
connection and forwards each request to the hub over loopback. No inbound
port is opened on the hub machine.

Two shapes:

- **Named tunnel** — a persistent tunnel on your own domain
  (`https://hub.example.com`). Stable hostname, survives restarts. This
  is the one to live on.
- **Quick tunnel** — `cloudflared tunnel --url …` hands you a random
  `https://<words>.trycloudflare.com` hostname for as long as the process
  runs. Good for trying the path out; the hostname changes on every
  start, and `PUBLIC_URL` must follow it (below).

## How the hub sees it

cloudflared re-issues each request to the hub's loopback listener,
preserving the public `Host` header and adding `X-Forwarded-Proto:
https`. That is exactly the shape the hub already trusts for
`tailscale serve`, so the configuration mirrors it:

| Setting | Value | Why |
| --- | --- | --- |
| `HOST` | `127.0.0.1` (unchanged) | The hub itself stays loopback-only; cloudflared is the public face. |
| `PUBLIC_URL` | `https://<tunnel hostname>` | The origin browsers use. Session and CSRF cookies become `Secure`, the same-origin guard allows the tunnel origin, and OIDC callbacks/invite links are built on it. |
| `TRUST_PROXY` | `loopback` | Trusts the forwarded headers from the loopback peer (cloudflared) only, so the hub sees the real scheme/host and the visitor's address for rate limits and the audit log. |

With that in place, sign-in, the pairing wizard, device pairing claims,
chat streaming and WebSockets all work over the tunnel hostname exactly
as they do over a tailnet name, and the plain-HTTP exposure warning
(see [`docs/tls-and-csrf.md`](tls-and-csrf.md)) stays silent: the
public leg is HTTPS and the hub leg never leaves loopback.

Do **not** set `TRUST_PROXY` (any value) without a proxy/tunnel actually
in front of the hub — it makes the hub believe forwarded headers from
whoever can reach its socket.

## Per-user install (macOS/Linux/Windows)

1. Install the hub as usual; it binds loopback by default.
2. Install `cloudflared` from Cloudflare and create the tunnel:
   - Named: `cloudflared tunnel login`, `cloudflared tunnel create
     morehelm`, then `cloudflared tunnel route dns morehelm
     hub.example.com`, with an ingress rule in cloudflared's config
     pointing `hub.example.com` at `http://127.0.0.1:8787`. Run it as a
     service (`cloudflared service install`) so it survives reboots.
   - Quick: `cloudflared tunnel --url http://127.0.0.1:8787` and note the
     `*.trycloudflare.com` hostname it prints.
3. Point the hub at the tunnel origin. Re-running the installer with an
   HTTPS `--public-url` on a loopback hub persists both `PUBLIC_URL` and
   `TRUST_PROXY=loopback` for you:
   ```sh
   scripts/install/install.sh --public-url=https://hub.example.com
   ```
   (Windows: `install.ps1 -PublicUrl https://hub.example.com`.) Or edit
   `~/.morehelm/etc/hub.env` directly — set `PUBLIC_URL` and
   `TRUST_PROXY=loopback` — and restart the hub.
4. Open `https://hub.example.com`, sign in, done. For a quick tunnel,
   repeat step 3 with the new hostname every time cloudflared restarts.

## Docker

Run cloudflared on the host (or as a token-based sidecar container) with
its ingress pointed at the app's published loopback port:

```sh
MOREHELM_BIND=127.0.0.1 PUBLIC_URL=https://hub.example.com TRUST_PROXY=1 TRUST_PROXY_ALLOW_ANYWHERE=1 docker compose up -d
cloudflared tunnel --url http://127.0.0.1:8787   # quick tunnel, or your named tunnel
```

`TRUST_PROXY=1` rather than `loopback`: inside the container the app
binds `0.0.0.0`, so the loopback trust mode (which requires a loopback
bind) does not apply. Because full trust honours `X-Forwarded-For` from
any peer, the hub refuses `TRUST_PROXY=1` on a non-loopback bind unless
`TRUST_PROXY_ALLOW_ANYWHERE=1` acknowledges the posture — this shape
sets it deliberately, and it is safe **only** while the published port
stays bound to host loopback (`MOREHELM_BIND=127.0.0.1`), so the only
callers that can reach the app are host-local processes like cloudflared.
If you publish the port on a LAN or public interface, do not set
`TRUST_PROXY` — use built-in TLS or `tailscale serve` for that shape
instead.

## Pairing a computer over the tunnel

Pairing works unchanged: in **Devices → Add device → Create pairing code**,
set **Hub URL** (under **Advanced**) to the tunnel hostname (`https://hub.example.com`). The
wizard's command makes the new machine fetch the installer from the hub
over the tunnel and claim its pairing code the same way — the node needs
no Cloudflare account and no tunnel of its own.

One boundary to keep in mind: the tunnel exposes the *hub*. After
pairing, the hub still talks to the node's Open Terminal at the Base URL
the installer printed (its tailnet address, typically), so that leg still
needs a route from the hub — Tailscale on both machines remains the
simplest answer. See [`docs/add-computers.md`](add-computers.md).

## Security notes

- **TLS terminates at Cloudflare.** Browser → Cloudflare and Cloudflare
  → cloudflared are both encrypted, but Cloudflare's edge can see the
  traffic in between; that is the trade against Tailscale, whose
  WireGuard encryption is end-to-end between your machines. Pick per your
  own threat model.
- **The hub's own auth still applies in full** — accounts, CSRF tokens,
  rate limits and the audit log are unchanged. A tunnel hostname is a
  public address: use a real password, and keep registration closed
  (`ALLOW_REGISTRATION=false`) once your accounts exist.
- **Cloudflare Access is optional.** You can put an Access policy in
  front of the hostname as an extra gate; that is your choice and your
  configuration — MoreHelm neither requires nor detects it, and its
  own sign-in still runs behind it.
- **Quick tunnels are public and unguessable, not private.** Anyone with
  the hostname reaches the hub's sign-in page. Treat the hostname like a
  location, not a credential, and prefer a named tunnel (where you can
  add Access) for anything long-lived.
- **Provisioned containers are not covered.** One-click OpenChamber /
  Open Terminal provisioning still publishes each container with
  `tailscale serve`; the tunnel covers the hub itself (and nodes paired
  through it), not per-container publishing.
