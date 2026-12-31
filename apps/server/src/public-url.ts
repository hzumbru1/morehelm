/**
 * Runtime live `PUBLIC_URL` resolver (leaf module — zero internal imports so
 * `tenancy.ts`, `security.ts`, `settings.ts`, `notifications.ts`, and routes
 * can all import it without circular module dependencies).
 *
 * When a hub-managed HTTPS tunnel (Cloudflare Named/Quick Tunnel or hub-only
 * Tailscale Funnel) is active, it publishes its validated `https://` origin
 * here so CSRF origin checks, cookie `Secure` flags, default OIDC callback
 * URIs, VAPID subjects, SCIM base URLs, and diagnostics immediately reflect
 * the live origin without restarting the hub.
 *
 * Security invariants:
 * - Only canonical `https://` origins are ever accepted as runtime overrides
 *   (no path, query, hash, or embedded credentials).
 * - Loopback (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`), cloud IMDS,
 *   link-local, RFC1918, CGNAT, ULA, multicast, reserved, IPv4-mapped IPv6,
 *   and single-label internal hostnames are strictly rejected.
 * - Clearing the override (`null`) immediately restores `env.PUBLIC_URL`.
 */
import { isIP } from 'node:net'

const MAX_PUBLIC_URL_LENGTH = 512

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
])

/** Valid multi-label DNS hostname (linear, no nested quantifiers). */
const PUBLIC_HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

let runtimePublicUrlOverride: string | null = null

function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 32 || code === 127) return true
  }
  return false
}

function normalizeHost(hostname: string): string {
  let host = hostname.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }
  while (host.endsWith('.')) {
    host = host.slice(0, -1)
  }
  return host
}

function parseIpv4(ip: string): number | null {
  if (isIP(ip) !== 4) return null
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let out = 0
  for (const part of parts) {
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    out = ((out << 8) | n) >>> 0
  }
  return out
}

function inCidr(ip: number, a: number, b: number, c: number, d: number, prefix: number): boolean {
  const base = (((a << 24) | (b << 16) | (c << 8) | d) >>> 0)
  const mask = prefix === 0 ? 0 : ((~0 << (32 - prefix)) >>> 0)
  return ((ip & mask) >>> 0) === ((base & mask) >>> 0)
}

function isNonPublicIpv4(ip: number): boolean {
  return (
    inCidr(ip, 0, 0, 0, 0, 8) ||
    inCidr(ip, 10, 0, 0, 0, 8) ||
    inCidr(ip, 100, 64, 0, 0, 10) ||
    inCidr(ip, 127, 0, 0, 0, 8) ||
    inCidr(ip, 169, 254, 0, 0, 16) ||
    inCidr(ip, 172, 16, 0, 0, 12) ||
    inCidr(ip, 192, 0, 0, 0, 24) ||
    inCidr(ip, 192, 0, 2, 0, 24) ||
    inCidr(ip, 192, 168, 0, 0, 16) ||
    inCidr(ip, 198, 18, 0, 0, 15) ||
    inCidr(ip, 198, 51, 100, 0, 24) ||
    inCidr(ip, 203, 0, 113, 0, 24) ||
    inCidr(ip, 224, 0, 0, 0, 4) ||
    inCidr(ip, 240, 0, 0, 0, 4)
  )
}

function parseIpv6(raw: string): bigint | null {
  const zoneIdx = raw.indexOf('%')
  const ip = zoneIdx >= 0 ? raw.slice(0, zoneIdx) : raw
  if (isIP(ip) !== 6) return null
  let expanded = ip.toLowerCase()
  if (expanded.includes('.')) {
    const lastColon = expanded.lastIndexOf(':')
    if (lastColon < 0) return null
    const v4 = parseIpv4(expanded.slice(lastColon + 1))
    if (v4 === null) return null
    expanded = `${expanded.slice(0, lastColon + 1)}${((v4 >>> 16) & 0xffff).toString(16)}:${(v4 & 0xffff).toString(16)}`
  }
  let groups: string[]
  if (expanded.includes('::')) {
    const halves = expanded.split('::')
    if (halves.length !== 2) return null
    const left = halves[0] ? halves[0].split(':') : []
    const right = halves[1] ? halves[1].split(':') : []
    const missing = 8 - left.length - right.length
    if (missing < 1) return null
    groups = [...left, ...Array<string>(missing).fill('0'), ...right]
  } else {
    groups = expanded.split(':')
  }
  if (groups.length !== 8) return null
  let val = 0n
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null
    val = (val << 16n) | BigInt(Number.parseInt(g, 16))
  }
  return val
}

function isNonPublicIpv6(val: bigint): boolean {
  const upper96 = val >> 32n
  const lower32 = Number(val & 0xffff_ffffn) >>> 0
  if (val === 0n || val === 1n) return true
  // IPv4-mapped (::ffff:0:0/96) or deprecated IPv4-compatible (::/96)
  if (upper96 === 0xffffn || upper96 === 0n) return isNonPublicIpv4(lower32)
  // NAT64 well-known (64:ff9b::/96) & local (64:ff9b:1::/48)
  if (upper96 === 0x0064_ff9b_0000_0000_0000_0000n || (val >> 80n) === 0x0064_ff9b_0001n) return true
  // 6to4 (2002::/16) & Teredo (2001::/32)
  if ((val >> 112n) === 0x2002n || (val >> 96n) === 0x2001_0000n) return true
  // Discard (100::/64)
  if ((val >> 64n) === 0x0100_0000_0000_0000n) return true
  // Unique-local (fc00::/7), Link-local (fe80::/10), Multicast (ff00::/8)
  const topByte = (val >> 120n) & 0xffn
  if ((topByte & 0xfen) === 0xfcn) return true
  if (((val >> 112n) & 0xffc0n) === 0xfe80n) return true
  if (topByte === 0xffn) return true
  return false
}

function isNonPublicIpLiteral(host: string): boolean {
  const kind = isIP(host)
  if (kind === 4) {
    const num = parseIpv4(host)
    return num === null || isNonPublicIpv4(num)
  }
  if (kind === 6) {
    const val = parseIpv6(host)
    return val === null || isNonPublicIpv6(val)
  }
  return false
}

/**
 * Validate and canonicalize a public HTTPS origin for managed remote access
 * (e.g. `https://hub.example.com` or `https://hub.example.com:8443`).
 * Throws an `Error` for HTTP, paths/queries, credentials, loopback,
 * private/link-local/IMDS IPs, or non-FQDN hostnames.
 */
export function validateHttpsPublicOrigin(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : ''
  if (!trimmed) {
    throw new Error('Public URL must be a valid https:// origin.')
  }
  if (trimmed.length > MAX_PUBLIC_URL_LENGTH) {
    throw new Error(`Public URL must be ${MAX_PUBLIC_URL_LENGTH} characters or fewer.`)
  }
  if (hasControlOrSpace(trimmed)) {
    throw new Error('Public URL must not contain whitespace or control characters.')
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Public URL must be a valid https:// origin.')
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Public URL must use https://.')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Public URL must not contain embedded credentials.')
  }
  if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error('Public URL must be an origin without path, query, or hash.')
  }

  const host = normalizeHost(parsed.hostname)
  if (!host) {
    throw new Error('Public URL must include a valid public hostname.')
  }
  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.localhost')) {
    throw new Error('Public URL cannot point to localhost or metadata hosts.')
  }

  if (isIP(host) !== 0) {
    if (isNonPublicIpLiteral(host)) {
      throw new Error('Public URL cannot target a loopback, private, link-local, or reserved IP address.')
    }
  } else if (!PUBLIC_HOSTNAME_RE.test(host)) {
    throw new Error(
      'Public URL must use a valid public domain name (for example https://hub.example.com).',
    )
  }

  return parsed.origin
}

/**
 * Set or clear the in-memory runtime `PUBLIC_URL` override published by an
 * active managed tunnel. Validates strictly before applying.
 */
export function setRuntimePublicUrlOverride(origin: string | null): void {
  if (origin === null) {
    runtimePublicUrlOverride = null
    return
  }
  runtimePublicUrlOverride = validateHttpsPublicOrigin(origin)
}

/** Return the active runtime `PUBLIC_URL` override, or `null` when unset. */
export function getRuntimePublicUrlOverride(): string | null {
  return runtimePublicUrlOverride
}

/**
 * Effective hub public URL: active managed tunnel override when running,
 * otherwise `env.PUBLIC_URL` trimmed, or `undefined` when unset.
 */
export function getEffectivePublicUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (runtimePublicUrlOverride !== null) {
    return runtimePublicUrlOverride
  }
  const fromEnv = env.PUBLIC_URL?.trim()
  return fromEnv ? fromEnv : undefined
}
