/** Production deployment invariants shared by the server entry point. */

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

/**
 * Resolve explicit trusted-proxy configuration. No forwarded header is trusted
 * by default. `TRUST_PROXY=1`/`true` trusts forwarded headers from EVERY peer
 * that can reach the hub, so it is only safe when a proxy on this host is the
 * sole ingress: on a non-loopback bind it is refused unless the operator
 * acknowledges the posture with `TRUST_PROXY_ALLOW_ANYWHERE=1` (the Docker
 * deployment is the legitimate case — the app binds 0.0.0.0 inside the
 * container while the published port stays on host loopback, so only the
 * host's own proxy/tunnel can reach it). Without that guard, any client that
 * can reach the hub directly can rotate X-Forwarded-For and defeat the
 * per-address rate limits (C15). `loopback` is allowed only when the socket
 * itself is loopback, so direct remote clients cannot spoof X-Forwarded-For
 * through it.
 */
export function resolveTrustProxy(env: NodeJS.ProcessEnv, host: string): boolean {
  const flag = (env.TRUST_PROXY ?? '').trim().toLowerCase()
  if (flag === '1' || flag === 'true') {
    if (
      !LOOPBACK_HOSTS.has(host.replace(/^\[|\]$/g, '').toLowerCase()) &&
      (env.TRUST_PROXY_ALLOW_ANYWHERE ?? '').trim() !== '1'
    ) {
      throw new Error(
        'TRUST_PROXY=1 trusts X-Forwarded-For from every peer, but HOST is ' +
          `${host} (not loopback): any client that can reach the hub directly could ` +
          'spoof its address and defeat the per-address rate limits. Bind HOST to ' +
          'loopback (or use TRUST_PROXY=loopback) when a proxy on this host fronts ' +
          'the hub; if a proxy on this host is genuinely the only way in — e.g. the ' +
          'Docker deployment, whose published port stays on host loopback — set ' +
          'TRUST_PROXY_ALLOW_ANYWHERE=1 to acknowledge the posture.',
      )
    }
    return true
  }
  if (flag === 'loopback') {
    if (!LOOPBACK_HOSTS.has(host.replace(/^\[|\]$/g, '').toLowerCase())) {
      throw new Error('TRUST_PROXY=loopback requires HOST to be a loopback address')
    }
    return true
  }
  return false
}

/**
 * The loud warning for an acknowledged `TRUST_PROXY=1` deployment on a
 * non-loopback bind (see {@link resolveTrustProxy}): the posture is the
 * operator's explicit choice, but it must never be silent — per-address
 * rate limits and audit IPs rest entirely on forwarded headers there.
 * Returns null when the posture does not apply.
 */
export function trustProxyExposureWarning(env: NodeJS.ProcessEnv, host: string): string | null {
  const flag = (env.TRUST_PROXY ?? '').trim().toLowerCase()
  if (flag !== '1' && flag !== 'true') return null
  if (LOOPBACK_HOSTS.has(host.replace(/^\[|\]$/g, '').toLowerCase())) return null
  return (
    `TRUST_PROXY=1 with HOST=${host}: forwarded headers are trusted from any peer ` +
    'that can reach the hub (acknowledged via TRUST_PROXY_ALLOW_ANYWHERE=1). ' +
    'Per-address rate limits and audit-log IPs rely on X-Forwarded-For, so keep ' +
    'a proxy on this host as the only ingress (e.g. the published port bound to ' +
    'host loopback); if anything else can reach this port directly, bind HOST ' +
    'to loopback instead.'
  )
}

/**
 * Production must not accidentally expose cookie auth over plain HTTP. Local
 * loopback HTTP remains supported; every non-loopback public origin needs HTTPS.
 */
export function assertProductionDeployment(env: NodeJS.ProcessEnv): void {
  if (env.NODE_ENV !== 'production') return
  const raw = env.PUBLIC_URL?.trim() || 'http://127.0.0.1:8787'
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('PUBLIC_URL must be an absolute HTTP(S) origin')
  }
  if (url.pathname !== '' && url.pathname !== '/') {
    throw new Error(
      `PUBLIC_URL must be an origin without a path (got "${url.pathname}"): the hub ` +
        'serves its API and the OIDC callback from the origin root, so a path prefix ' +
        'cannot be routed — remove the path from PUBLIC_URL',
    )
  }
  if (url.protocol === 'https:') return
  if (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname.toLowerCase())) return
  throw new Error('PUBLIC_URL must use HTTPS for a non-loopback production deployment')
}

/* ------------------------------------------------------------------------ */
/* Plain-HTTP exposure warning (D-9b)                                        */
/* ------------------------------------------------------------------------ */

/**
 * Hosts that never need the plain-HTTP warning: loopback, and the tailnet —
 * a Tailscale address (CGNAT range 100.64.0.0/10) or a `*.ts.net` name.
 * Traffic to a tailnet address is WireGuard-encrypted by Tailscale itself,
 * so plain HTTP there does not cross the network in the clear.
 */
export function isLoopbackOrTailnetHost(host: string): boolean {
  const normalized = host.replace(/^\[|\]$/g, '').toLowerCase()
  if (LOOPBACK_HOSTS.has(normalized)) return true
  if (normalized.endsWith('.ts.net')) return true
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(normalized)
  if (ipv4) {
    const first = Number(ipv4[1])
    const second = Number(ipv4[2])
    // 100.64.0.0/10 — the Tailscale/CGNAT range.
    if (first === 100 && second >= 64 && second <= 127) return true
  }
  return false
}

export interface PlainHttpExposure {
  /** True when the hub serves plain HTTP on a non-exempt interface. */
  exposed: boolean
  /** Operator-facing warning when {@link PlainHttpExposure.exposed}, else null. */
  warning: string | null
}

/**
 * Decide whether this hub's plain-HTTP serving needs the D-9b warning.
 *
 * No warning when any of these holds:
 * - built-in TLS is on (the hub itself serves HTTPS);
 * - a trusted proxy is configured (`TRUST_PROXY`): the operator has declared
 *   a TLS-terminating proxy/tunnel in front (`tailscale serve`, a Cloudflare
 *   Tunnel, a reverse proxy), and Fastify honours its forwarded-proto
 *   signal, so the public face is HTTPS;
 * - the bind host is loopback or a tailnet address/name (see
 *   {@link isLoopbackOrTailnetHost}).
 *
 * Everything else — a LAN address, a wildcard bind, a public hostname — is
 * plain HTTP on an interface where credentials and session cookies cross
 * the network unencrypted, and the operator is told so at startup and in
 * Settings → Instance. This is a warning, never a refusal: the production
 * invariant above already hard-fails the one configuration (non-loopback
 * `PUBLIC_URL` over HTTP in production) that must never serve.
 */
export function assessPlainHttpExposure(input: {
  host: string
  tlsEnabled: boolean
  trustProxy: boolean
}): PlainHttpExposure {
  if (input.tlsEnabled) return { exposed: false, warning: null }
  if (input.trustProxy) return { exposed: false, warning: null }
  if (isLoopbackOrTailnetHost(input.host)) return { exposed: false, warning: null }
  return {
    exposed: true,
    warning:
      `the hub is serving plain HTTP on ${input.host}, which is not loopback or a ` +
      'Tailscale address: sign-in credentials and session cookies cross the network ' +
      'unencrypted. Serve it over HTTPS instead — built-in TLS (TLS_CERT_FILE/' +
      'TLS_KEY_FILE), `tailscale serve`, a Cloudflare Tunnel, or another ' +
      'TLS-terminating reverse proxy/tunnel (with TRUST_PROXY set) — or bind it ' +
      'to loopback/a tailnet address only.',
  }
}
