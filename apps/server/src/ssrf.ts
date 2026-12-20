/**
 * Shared SSRF validation and IP-pinned outbound HTTP(S) fetch.
 *
 * Used by:
 *   - SIEM audit webhooks (`routes/org-governance.ts`, `org-governance.ts`)
 *   - Remote MCP server definitions & runs (`routes/mcp.ts`, `routes/chat.ts`)
 *   - Local provider endpoint probes (`local-providers.ts`, IMDS protection)
 *   - Open Terminal device base URLs (`device/open-terminal.ts`, the
 *     tighter `device` policy below)
 *
 * Defense layers:
 *   1. Strict http(s) URL parsing with optional HTTPS enforcement.
 *   2. Hostname normalization (bracket stripping + trailing-dot stripping) with
 *      always-on cloud IMDS hostname blocking (`metadata.google.internal`,
 *      `metadata.goog`, `instance-data`) and loopback hostname blocking
 *      (`localhost`, `*.localhost`).
 *   3. Exact numeric IPv4 & IPv6 CIDR classification via `node:net` `isIP` —
 *      never prefix-matching hostnames (so `fc.example.com` is allowed while
 *      `[fc00::1]` and `[::ffff:127.0.0.1]` are blocked).
 *   4. DNS resolution checking EVERY returned A/AAAA record. The `public`
 *      and `private` policies reject a name if any record lands in a
 *      blocked CIDR, because some of their callers only validate and then
 *      hand the name to something else to resolve again. The `device`
 *      policy instead drops the blocked records and keeps the rest, which
 *      it can afford only because of layer 5 -- see the policy notes below.
 *   5. IP-pinned transports: `ssrfSafeFetch` via `node:http`/`node:https`
 *      custom `lookup` on a fresh socket per attempt, and
 *      `createPinnedSocket` for the device WebSockets, so neither DNS
 *      rebinding between validation and TCP connect nor a socket pooled
 *      from an earlier call can bypass checks. TLS SNI is preserved and
 *      HTTP redirects are refused.
 */
import { lookup as dnsLookup } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import net, { isIP } from 'node:net'
import tls from 'node:tls'
import { BadRequestError } from './tenancy.js'

export interface ResolvedAddress {
  address: string
  family: 4 | 6
}

export type DnsLookupFn = (hostname: string) => Promise<ResolvedAddress[]>

/**
 * Which addresses a caller may reach.
 *
 * - `public`: the internet only. Every private, loopback and special
 *   range is blocked (webhooks, remote MCP, push endpoints).
 * - `private`: the older, permissive local policy. Anything that isn't
 *   a cloud metadata or link-local IPv4 endpoint passes, including
 *   `0.0.0.0/8`, multicast and reserved space, because the callers
 *   using it (local model probes) were already shipping that way and
 *   tightening them is their own change.
 * - `device`: a machine somebody owns. This is a denylist rather than
 *   an allowlist, so loopback, RFC1918, CGNAT `100.64.0.0/10` (a
 *   tailnet), IPv6 unique-local (a tailnet's `fd7a:115c:a1e0::/48`
 *   included), public unicast, and also unallocated, benchmarking and
 *   documentation space all pass unless they're named here. What
 *   doesn't: metadata and link-local addresses, unspecified and "this
 *   network" space, multicast, reserved/broadcast, discard, Teredo,
 *   and address forms whose embedded IPv4 can't be classified. None of
 *   those is a computer, and a few of them (`0.0.0.0` above all, which
 *   Linux happily connects to localhost) are spellings of somewhere
 *   else. Benchmarking and documentation ranges stay allowed on
 *   purpose: they carry no special local semantics, and fake-IP DNS in
 *   some VPN and proxy setups hands out `198.18.0.0/15` for perfectly
 *   ordinary names.
 *
 *   A name under `device` also gets its blocked addresses dropped
 *   instead of being refused whole, and that difference is load-bearing
 *   rather than lenient. A Mac's own `.local` name answers with fifteen
 *   entries -- `::1`, `fe80::1`, `127.0.0.1`, two LAN addresses twice
 *   each, more link-local, unique-local twice each -- so refusing the name for
 *   the link-local entries nobody was going to dial made an ordinary
 *   LAN device unsaveable and unreachable. Dropping them costs nothing
 *   here because pinning means the socket can only reach addresses this
 *   check approved: the one REST helper and all three WebSockets dial
 *   from the filtered answer and nothing else, so a blocked address in
 *   the answer is never a candidate. Literals keep the hard refusal,
 *   since someone who typed `169.254.169.254` meant it, and a name with
 *   nothing but blocked addresses still fails.
 *
 *   The other two policies deliberately don't get this treatment, even
 *   though their pinned callers could use it. `validateOutboundUrl`
 *   can't tell a caller that pins from one that only validates, and
 *   several of theirs are the second kind: a remote MCP definition is
 *   checked here and then resolved again by OpenCode, on the hub or on
 *   a device, and a local provider's base URL is delivered into a
 *   device's config the same way. Filtering a mixed answer for those
 *   would approve a name whose blocked half somebody else may still
 *   dial. A webhook or push endpoint loses a little availability to
 *   that caution -- a name answering public and private together stays
 *   refused -- but that's a split-horizon oddity rather than a shape
 *   real endpoints have, and local providers don't lose `.local` names
 *   at all, since `private` lets link-local IPv6 through. A future
 *   device-policy caller that doesn't pin would break the assumption
 *   this rests on, so don't add one.
 */
export type OutboundAddressPolicy = 'public' | 'private' | 'device'

export interface ValidateOutboundUrlOptions {
  /** Allow loopback and private/LAN ranges (still ALWAYS blocks cloud IMDS). Default: false. */
  allowPrivate?: boolean
  /** Address policy; wins over `allowPrivate` when both are given. */
  policy?: OutboundAddressPolicy
  /** Require `https:` scheme. Default: false. */
  requireHttps?: boolean
  /** Maximum URL length. Default: 2048. */
  maxLength?: number
  /** Human-readable field label for error messages. Default: 'URL'. */
  label?: string
  /** Resolve hostnames via DNS and check every returned IP. Default: true. */
  resolveDns?: boolean
  /**
   * When true, a DNS lookup error (ENOTFOUND/EAI_AGAIN/etc.) fails validation.
   * Delivery-time calls MUST fail closed (`true`); config-save validation may
   * pass `false` so unreachable or offline hostnames aren't rejected at save
   * time, while a hostname that DOES resolve still gets judged -- refused for
   * a blocked address under `public`/`private`, and under `device` refused
   * only when every address it answered with is blocked.
   * Default: true.
   */
  failOnDnsError?: boolean
  /** Custom DNS resolver (primarily for deterministic tests). */
  lookup?: DnsLookupFn
}

export interface ValidatedOutboundUrl {
  url: URL
  normalizedUrl: string
  /** Lowercased hostname with brackets and trailing dots stripped. */
  host: string
  /** Validated resolved IP addresses (empty only when resolveDns=false or failOnDnsError=false on NXDOMAIN). */
  addresses: ResolvedAddress[]
}

export interface SsrfSafeFetchOptions {
  method?: string
  headers?: Record<string, string>
  body?: string | Buffer
  timeoutMs?: number
  signal?: AbortSignal
  allowPrivate?: boolean
  policy?: OutboundAddressPolicy
  requireHttps?: boolean
  /** Maximum URL length. Default: 2048 (device file paths can need more). */
  maxLength?: number
  label?: string
  lookup?: DnsLookupFn
  /**
   * A validation the caller already ran for this exact URL (the push
   * sender checks port and userinfo rules of its own first). The
   * request pins to these addresses instead of resolving again, so
   * there is no second DNS answer to disagree with the first. A
   * validation for a different URL is refused, never quietly used.
   */
  validated?: ValidatedOutboundUrl
  /**
   * Hard response-body cap. Past it the request is destroyed and the
   * promise rejects with the status code attached, instead of
   * buffering (or even just reading) however much a member-chosen
   * endpoint decides to stream. Without it, bodies keep the older
   * behaviour: buffered to a fixed ceiling, the rest discarded.
   *
   * A function decides once the headers are in, because the honest cap
   * often isn't knowable before them: an error page deserves a far
   * smaller budget than the success it replaced, and a file read
   * allows several times more wire bytes as escaped JSON than as plain
   * text. Returning `'discard'` says the body is unwanted whatever its
   * size -- a binary answer to a text request, a patch nobody may read
   * -- so the socket closes at the headers and the caller gets the
   * status and headers with an empty body, rather than a "too large"
   * verdict about a body it never wanted. Because this fetch buffers,
   * the cap is also the early-cancellation point a streaming reader
   * downstream would have provided; a cap looser than that reader's
   * quietly drains the difference.
   */
  maxResponseBytes?:
    | number
    | ((info: {
        status: number
        headers: Record<string, string | string[] | undefined>
      }) => number | 'discard')
}

/** Raised when an outbound URL fails SSRF validation or attempts a redirect. */
export class SsrfBlockedError extends BadRequestError {
  constructor(
    message: string,
    /** `dns_failure` when the name simply didn't resolve, so a caller can say "unreachable" instead of "blocked". */
    readonly code?: 'dns_failure',
  ) {
    super(message)
    this.name = 'SsrfBlockedError'
  }
}

/**
 * A 3xx the pinned fetch refused to follow, carrying the status and
 * `Location` so a caller can tell the user where the endpoint they
 * entered actually points (local-provider probes do exactly that)
 * instead of reporting a generic block. The body is destroyed, never
 * drained: a redirect page has no business streaming into the hub.
 */
export class SsrfRedirectError extends SsrfBlockedError {
  constructor(
    readonly status: number,
    readonly location: string | null,
  ) {
    super('outbound request redirects are not allowed')
    this.name = 'SsrfRedirectError'
  }
}

/**
 * A response body past the caller's explicit cap. The status rides
 * along because it still says what happened: a caller that prunes on
 * 404/410, or maps a 401 to "your token was rejected", shouldn't lose
 * that answer just because the error page was enormous.
 */
export class SsrfResponseTooLargeError extends Error {
  constructor(
    readonly statusCode: number,
    readonly maxResponseBytes: number,
  ) {
    super(`response body exceeded ${maxResponseBytes} bytes`)
    this.name = 'SsrfResponseTooLargeError'
  }
}

const DEFAULT_MAX_URL_LENGTH = 2048
const DEFAULT_TIMEOUT_MS = 5_000
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024

const ALWAYS_BLOCKED_METADATA_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
])

const AWS_IPV6_IMDS = 0xfd00_0ec2_0000_0000_0000_0000_0000_0254n
const IPV4_MAPPED_PREFIX = 0xffffn
const NAT64_WELL_KNOWN_PREFIX = 0x0064_ff9b_0000_0000_0000_0000n
const NAT64_LOCAL_PREFIX = 0x0064_ff9b_0001n
const DISCARD_PREFIX = 0x0100_0000_0000_0000n

/** Strip zone ID (`%eth0`) from an IP literal if present. */
function stripZoneId(ip: string): string {
  const idx = ip.indexOf('%')
  return idx >= 0 ? ip.slice(0, idx) : ip
}

/** Normalize a URL hostname: lowercase, strip IPv6 brackets and trailing DNS dots. */
export function normalizeHostname(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
}

function parseIpv4ToUint32(ip: string): number | null {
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

function inIpv4Cidr(ip: number, base: number, prefixLen: number): boolean {
  if (prefixLen === 0) return true
  const mask = (~0 << (32 - prefixLen)) >>> 0
  return ((ip & mask) >>> 0) === ((base & mask) >>> 0)
}

function ipv4FromOctets(a: number, b: number, c: number, d: number): number {
  return (((a << 24) | (b << 16) | (c << 8) | d) >>> 0)
}

const IPV4_IMDS_LINK_LOCAL = ipv4FromOctets(169, 254, 0, 0)
const IPV4_ALIBABA_IMDS = ipv4FromOctets(100, 100, 100, 200)

const IPV4_PRIVATE_CIDRS: ReadonlyArray<readonly [number, number, string]> = [
  [ipv4FromOctets(0, 0, 0, 0), 8, 'unspecified network (0.0.0.0/8)'],
  [ipv4FromOctets(10, 0, 0, 0), 8, 'private network (10.0.0.0/8)'],
  [ipv4FromOctets(100, 64, 0, 0), 10, 'carrier-grade NAT network (100.64.0.0/10)'],
  [ipv4FromOctets(127, 0, 0, 0), 8, 'loopback network (127.0.0.0/8)'],
  [ipv4FromOctets(172, 16, 0, 0), 12, 'private network (172.16.0.0/12)'],
  [ipv4FromOctets(192, 0, 0, 0), 24, 'IETF protocol range (192.0.0.0/24)'],
  [ipv4FromOctets(192, 168, 0, 0), 16, 'private network (192.168.0.0/16)'],
  [ipv4FromOctets(198, 18, 0, 0), 15, 'benchmarking network (198.18.0.0/15)'],
  [ipv4FromOctets(224, 0, 0, 0), 4, 'multicast network (224.0.0.0/4)'],
  [ipv4FromOctets(240, 0, 0, 0), 4, 'reserved network (240.0.0.0/4)'],
]

/**
 * IPv4 space no device can live in. `169.254.0.0/16` is handled above
 * and blocked wholesale rather than by known metadata address: the
 * metadata services, ECS task credentials and a long tail of cloud
 * agents all sit in it, new ones appear without asking, and a real
 * device on a link-local address has no DHCP lease and no stable name
 * to register in the first place.
 */
const IPV4_NON_DEVICE_CIDRS: ReadonlyArray<readonly [number, number, string]> = [
  [ipv4FromOctets(0, 0, 0, 0), 8, 'unspecified network (0.0.0.0/8)'],
  [ipv4FromOctets(224, 0, 0, 0), 4, 'multicast network (224.0.0.0/4)'],
  // 240.0.0.0/4 covers the limited broadcast address too.
  [ipv4FromOctets(240, 0, 0, 0), 4, 'reserved network (240.0.0.0/4)'],
]

function classifyIpv4(ip: number, policy: OutboundAddressPolicy): string | null {
  if (inIpv4Cidr(ip, IPV4_IMDS_LINK_LOCAL, 16) || ip === IPV4_ALIBABA_IMDS) {
    return 'cloud metadata / link-local endpoint'
  }
  if (policy === 'private') return null
  const cidrs = policy === 'device' ? IPV4_NON_DEVICE_CIDRS : IPV4_PRIVATE_CIDRS
  for (const [base, prefixLen, label] of cidrs) {
    if (inIpv4Cidr(ip, base, prefixLen)) return label
  }
  return null
}

function parseIpv6ToBigInt(raw: string): bigint | null {
  const ip = stripZoneId(raw)
  if (isIP(ip) !== 6) return null

  let expanded = ip.toLowerCase()
  // Handle mixed IPv6+IPv4 notation (e.g. ::ffff:127.0.0.1)
  if (expanded.includes('.')) {
    const lastColon = expanded.lastIndexOf(':')
    if (lastColon < 0) return null
    const v4 = parseIpv4ToUint32(expanded.slice(lastColon + 1))
    if (v4 === null) return null
    const hi = ((v4 >>> 16) & 0xffff).toString(16)
    const lo = (v4 & 0xffff).toString(16)
    expanded = `${expanded.slice(0, lastColon + 1)}${hi}:${lo}`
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

  let value = 0n
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null
    value = (value << 16n) | BigInt(Number.parseInt(g, 16))
  }
  return value
}

function classifyIpv6(val: bigint, policy: OutboundAddressPolicy): string | null {
  // Always block AWS IPv6 IMDS even when private space is allowed.
  // It sits inside unique-local space, which a tailnet also uses, so
  // this exact-address check has to run before any ULA allowance.
  if (val === AWS_IPV6_IMDS) {
    return 'cloud metadata endpoint (fd00:ec2::254)'
  }

  const upper96 = val >> 32n
  const lower32 = Number(val & 0xffff_ffffn) >>> 0

  // IPv4-mapped IPv6 (::ffff:0:0/96): apply full IPv4 rules to embedded address
  if (upper96 === IPV4_MAPPED_PREFIX) {
    return classifyIpv4(lower32, policy)
  }

  // NAT64 well-known prefix (64:ff9b::/96): check embedded IPv4 for IMDS always, block all for public callers
  if (upper96 === NAT64_WELL_KNOWN_PREFIX) {
    const v4Reason = classifyIpv4(lower32, policy)
    if (v4Reason) return `NAT64 ${v4Reason}`
    return policy === 'public' ? 'NAT64 network (64:ff9b::/96)' : null
  }

  // 6to4 (2002::/16) carries its IPv4 endpoint in the next 32 bits, so
  // 2002:a9fe:a9fe:: is 169.254.169.254 wearing a different hat on any
  // host that still has a 6to4 route. Classify what's embedded.
  if ((val >> 112n) === 0x2002n) {
    const v4Reason = classifyIpv4(Number((val >> 80n) & 0xffff_ffffn) >>> 0, policy)
    if (v4Reason) return `6to4 ${v4Reason}`
    return policy === 'public' ? '6to4 network (2002::/16)' : null
  }

  // Teredo (2001::/32) is the same trick with less to trust: the next
  // 32 bits are a server's IPv4 address, while the client actually
  // being addressed rides in the low bits XOR-obscured, so there's no
  // single embedded address to classify the way 6to4 allows. Nothing
  // real sits behind a Teredo spelling any more -- every machine that
  // had one also has a native address -- so refuse the form under
  // every policy, as with a 6to4 metadata address. The rest of
  // 2001::/23 isn't Teredo and keeps whatever its own range earns.
  if ((val >> 96n) === 0x2001_0000n) {
    return 'Teredo network (2001::/32)'
  }

  // Deprecated IPv4-compatible IPv6 (::/96), including ::/128 and ::1/128
  if (upper96 === 0n) {
    if (val === 1n) return policy === 'public' ? 'IPv6 loopback address (::1/128)' : null
    if (val === 0n) {
      return policy === 'private' ? null : 'unspecified IPv6 address (::/128)'
    }
    const v4Reason = classifyIpv4(lower32, policy)
    if (v4Reason) return `IPv4-compatible IPv6 ${v4Reason}`
    // A device has a modern spelling for every address in here; the
    // deprecated one only ever serves to look like something else.
    return policy === 'private' ? null : 'deprecated IPv4-compatible IPv6 range (::/96)'
  }

  // NAT64 local-use (64:ff9b:1::/48). Its embedded IPv4 doesn't sit in
  // a fixed place the way the well-known prefix's does, so there's
  // nothing trustworthy to classify -- refuse the form outright under
  // every policy, as with Teredo above.
  if ((val >> 80n) === NAT64_LOCAL_PREFIX) {
    return 'NAT64 local-use network (64:ff9b:1::/48)'
  }

  if (policy === 'private') return null
  // Discard prefix (100::/64)
  if ((val >> 64n) === DISCARD_PREFIX) {
    return 'discard-only IPv6 network (100::/64)'
  }
  // Unique Local Addresses (fc00::/7): a tailnet lives here, so only
  // public callers are kept out.
  if (policy === 'public' && ((val >> 120n) & 0xfen) === 0xfcn) {
    return 'unique-local IPv6 network (fc00::/7)'
  }
  // Link-Local Addresses (fe80::/10: fe80:: through febf::). A URL
  // can't carry the zone that would say which interface is meant, so
  // even a genuine neighbour isn't addressable this way.
  if (((val >> 112n) & 0xffc0n) === 0xfe80n) {
    return 'link-local IPv6 network (fe80::/10)'
  }
  // Multicast (ff00::/8)
  if ((val >> 120n) === 0xffn) {
    return 'multicast IPv6 network (ff00::/8)'
  }

  return null
}

/**
 * Check whether an IPv4 or IPv6 address string is blocked.
 * Returns a human-readable reason when blocked, or `null` when allowed.
 */
export function getBlockedIpReason(
  rawIp: string,
  options: { allowPrivate?: boolean; policy?: OutboundAddressPolicy } = {},
): string | null {
  const policy = options.policy ?? (options.allowPrivate === true ? 'private' : 'public')
  const ip = stripZoneId(rawIp.trim())
  const kind = isIP(ip)
  if (kind === 4) {
    const num = parseIpv4ToUint32(ip)
    if (num === null) return 'invalid IPv4 address'
    return classifyIpv4(num, policy)
  }
  if (kind === 6) {
    const val = parseIpv6ToBigInt(ip)
    if (val === null) return 'invalid IPv6 address'
    return classifyIpv6(val, policy)
  }
  return 'invalid IP address'
}

/** True when the IP literal targets a cloud instance metadata endpoint. */
export function isCloudMetadataIp(rawIp: string): boolean {
  return getBlockedIpReason(rawIp, { allowPrivate: true }) !== null
}

/**
 * True when a URL targets loopback or unspecified addresses:
 * `localhost`, `*.localhost`, `127.0.0.0/8`, `0.0.0.0/8`, `::1`, `::`,
 * `::ffff:127.0.0.0/104`, or `::ffff:0.0.0.0/104`.
 */
export function isLoopbackOrUnspecifiedHost(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0) return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  const host = normalizeHostname(parsed.hostname)
  if (!host) return false
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  const bare = stripZoneId(host)
  const kind = isIP(bare)
  if (kind === 4) {
    const num = parseIpv4ToUint32(bare)
    if (num === null) return false
    return (
      inIpv4Cidr(num, ipv4FromOctets(127, 0, 0, 0), 8) ||
      inIpv4Cidr(num, ipv4FromOctets(0, 0, 0, 0), 8)
    )
  }
  if (kind === 6) {
    const val = parseIpv6ToBigInt(bare)
    if (val === null) return false
    if (val === 1n || val === 0n) return true
    const upper96 = val >> 32n
    if (upper96 === IPV4_MAPPED_PREFIX) {
      const lower32 = Number(val & 0xffff_ffffn) >>> 0
      return (
        inIpv4Cidr(lower32, ipv4FromOctets(127, 0, 0, 0), 8) ||
        inIpv4Cidr(lower32, ipv4FromOctets(0, 0, 0, 0), 8)
      )
    }
  }
  return false
}

async function defaultDnsLookup(hostname: string): Promise<ResolvedAddress[]> {
  const results = await dnsLookup(hostname, { all: true, verbatim: true })
  return results
    .filter((entry) => entry.family === 4 || entry.family === 6)
    .map((entry) => ({
      address: entry.address,
      family: entry.family as 4 | 6,
    }))
}

/**
 * One answer, each address once, in the order the resolver gave them.
 *
 * Resolvers repeat themselves -- a `.local` name hands back each LAN
 * address twice -- and a repeat isn't a second chance, it's the same
 * black hole dialled again out of a budget the real alternatives
 * needed. The key is the parsed address rather than the string, so
 * `::ffff:127.0.0.1` and `::ffff:7f00:1` count as one, while a zone
 * stays part of the identity because `fe80::1%en0` and `fe80::1%en1`
 * genuinely are different places. Anything unparseable keeps its raw
 * spelling as its key and gets judged by the classifier as usual.
 */
function deduplicateAddresses(addresses: ResolvedAddress[]): ResolvedAddress[] {
  const seen = new Set<string>()
  const unique: ResolvedAddress[] = []
  for (const entry of addresses) {
    const raw = entry.address.trim()
    const zoneAt = raw.indexOf('%')
    const zone = zoneAt >= 0 ? raw.slice(zoneAt).toLowerCase() : ''
    const bare = stripZoneId(raw)
    const parsed =
      isIP(bare) === 4 ? parseIpv4ToUint32(bare) : isIP(bare) === 6 ? parseIpv6ToBigInt(bare) : null
    const key = parsed === null ? raw.toLowerCase() : `${isIP(bare)}:${parsed.toString()}${zone}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(entry)
  }
  return unique
}

/**
 * Validate an outbound HTTP(S) URL against SSRF rules, resolving DNS and
 * checking every returned A/AAAA record. Under `public` and `private` one
 * blocked record refuses the name; under `device` the blocked records are
 * dropped and only an answer with nothing usable left fails (see
 * {@link OutboundAddressPolicy} for why the policies differ). IP literals
 * are refused outright under all three.
 *
 * Throws {@link SsrfBlockedError} (HTTP 400) when invalid or blocked.
 */
export async function validateOutboundUrl(
  rawUrl: string,
  options: ValidateOutboundUrlOptions = {},
): Promise<ValidatedOutboundUrl> {
  const label = options.label ?? 'URL'
  const maxLength = options.maxLength ?? DEFAULT_MAX_URL_LENGTH
  const policy = options.policy ?? (options.allowPrivate === true ? 'private' : 'public')
  const requireHttps = options.requireHttps === true
  const resolveDns = options.resolveDns !== false
  const failOnDnsError = options.failOnDnsError !== false
  const lookup = options.lookup ?? defaultDnsLookup

  if (typeof rawUrl !== 'string') {
    throw new SsrfBlockedError(`${label} must be an http(s) URL`)
  }
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0 || trimmed.length > maxLength) {
    throw new SsrfBlockedError(`${label} must be 1..${maxLength} characters`)
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new SsrfBlockedError(`${label} must be a valid http(s) URL`)
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SsrfBlockedError(`${label} must use http:// or https://`)
  }
  if (requireHttps && parsed.protocol !== 'https:') {
    throw new SsrfBlockedError(`${label} must use https://`)
  }

  const host = normalizeHostname(parsed.hostname)
  if (!host) {
    throw new SsrfBlockedError(`${label} must include a valid host`)
  }

  // Always block cloud metadata hostnames even when allowPrivate=true
  if (ALWAYS_BLOCKED_METADATA_HOSTNAMES.has(host)) {
    throw new SsrfBlockedError(`${label} cannot target cloud metadata endpoints`)
  }

  // Block localhost / *.localhost when private networks are disallowed
  if (policy === 'public' && (host === 'localhost' || host.endsWith('.localhost'))) {
    throw new SsrfBlockedError(`${label} cannot target loopback or private networks`)
  }

  const literalFamily = isIP(stripZoneId(host))
  if (literalFamily === 4 || literalFamily === 6) {
    const reason = getBlockedIpReason(host, { policy })
    if (reason) {
      throw new SsrfBlockedError(`${label} cannot target ${reason}`)
    }
    return {
      url: parsed,
      normalizedUrl: trimmed,
      host,
      addresses: [{ address: stripZoneId(host), family: literalFamily }],
    }
  }

  if (!resolveDns) {
    return { url: parsed, normalizedUrl: trimmed, host, addresses: [] }
  }

  let addresses: ResolvedAddress[]
  try {
    addresses = await lookup(host)
  } catch {
    if (failOnDnsError) {
      throw new SsrfBlockedError(`${label} hostname could not be resolved`, 'dns_failure')
    }
    return { url: parsed, normalizedUrl: trimmed, host, addresses: [] }
  }

  if (addresses.length === 0) {
    if (failOnDnsError) {
      throw new SsrfBlockedError(`${label} hostname resolved to no IP addresses`, 'dns_failure')
    }
    return { url: parsed, normalizedUrl: trimmed, host, addresses: [] }
  }

  addresses = deduplicateAddresses(addresses)
  if (policy !== 'device') {
    for (const entry of addresses) {
      const reason = getBlockedIpReason(entry.address, { policy })
      if (reason) {
        throw new SsrfBlockedError(`${label} resolves to blocked ${reason}`)
      }
    }
    return { url: parsed, normalizedUrl: trimmed, host, addresses }
  }

  // The pinned transports can only dial what survives this filter, so
  // a blocked entry in a device's answer is dead weight rather than a
  // verdict on the name. The first reason is kept for the case where
  // nothing survives, which still fails here at save time and again at
  // connect time -- `failOnDnsError: false` tolerates a missing answer,
  // never an unusable one.
  const usable: ResolvedAddress[] = []
  let firstReason: string | null = null
  for (const entry of addresses) {
    const reason = getBlockedIpReason(entry.address, { policy })
    if (reason) firstReason ??= reason
    else usable.push(entry)
  }
  if (usable.length === 0) {
    throw new SsrfBlockedError(`${label} resolves to blocked ${firstReason ?? 'IP address'}`)
  }
  return { url: parsed, normalizedUrl: trimmed, host, addresses: usable }
}

const CONNECT_FAILURE_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  // The operating system's own connect timeout, which a route that
  // answers with silence can reach before our timer does.
  'ETIMEDOUT',
  // A reset can arrive before the handshake finishes -- a firewall
  // rejecting the SYN, a full accept queue -- and then no peer ever
  // saw the request. The same code after connecting means the opposite,
  // which is why the callers below pair this check with the phase they
  // observed rather than trusting the code alone.
  'ECONNRESET',
  // A hub in a container with no IPv6 at all answers a tailnet name's
  // other family with one of these rather than a refusal, and the IPv4
  // address behind it is perfectly good.
  'EAFNOSUPPORT',
  'ENETDOWN',
  'EHOSTDOWN',
  'OVERSEEKER_CONNECT_TIMEOUT',
])

/**
 * True when an error's code is one a connection that never happened can
 * produce. That isn't quite the whole question, so callers must also
 * know the socket hadn't connected yet: `ECONNRESET` and `ETIMEDOUT`
 * both occur on established connections too, where a peer was reached
 * and may well have acted on the request. Only the two facts together
 * license trying the next validated address. Anything later -- a TLS
 * refusal, a reset mid-request, an HTTP status -- stands as the answer,
 * because retrying it could deliver a non-idempotent request twice or
 * shop for a friendlier certificate. Certificate errors aren't in the
 * set at all, and a handshake reset arrives after TCP connected, so
 * both stay final.
 */
export function isOutboundConnectFailure(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' && CONNECT_FAILURE_CODES.has(code)
}

/**
 * Longest any one address may spend connecting while alternatives wait
 * behind it. The old 1.5s assumed a warm LAN: a cold tailnet path that
 * falls back to a relay routinely needs longer than that for its first
 * handshake, so the hub was giving up on the address that was about to
 * work. Eight seconds covers that handshake with room to spare, while
 * still stopping a black-holed address from eating thirty seconds of a
 * sixty-second desktop call before a working one gets its turn.
 */
const MAX_CONNECT_ATTEMPT_MS = 8_000

/**
 * How long this attempt may spend connecting, or `null` when the call's
 * own deadline should be the only limit.
 *
 * Both pinned transports budget through here so they can't drift apart
 * again -- they had, and REST was arming a 1.5s timer on the final
 * address too, which turned a ten-second call to a tailnet name
 * answering in both families into 1.5s plus 1.5s and then
 * "unreachable", with seven seconds never offered to anyone.
 *
 * The last address gets everything that's left, since there's nobody to
 * save it for. Earlier ones get an equal share of what's left at the
 * moment they start, capped above. Equal shares are the allocation that
 * doesn't bet on which address works, and because the share is
 * recomputed from the real remaining time, a refusal that came back in
 * five milliseconds returns its whole share to the pool instead of the
 * next address inheriting a budget fixed before anyone dialled. A
 * genuinely long answer still divides thinly -- fifteen distinct
 * black holes don't fit in ten seconds however you slice it -- which is
 * why the filter and the deduplication above matter: the fifteen-entry
 * `.local` answer that left 666ms each is six addresses by the time it
 * gets here, two of which usually refuse at once and hand their shares
 * back.
 */
export function outboundConnectAttemptMs(remainingMs: number, addressesLeft: number): number | null {
  if (addressesLeft <= 1) return null
  return Math.min(MAX_CONNECT_ATTEMPT_MS, Math.max(1, Math.floor(remainingMs / addressesLeft)))
}

/** The connect-phase error both pinned transports raise for a black-holed address. */
export function outboundConnectTimeoutError(): Error {
  const err = new Error('connect timed out') as Error & { code?: string }
  err.code = 'OVERSEEKER_CONNECT_TIMEOUT'
  return err
}

/**
 * Open a TCP (or TLS) socket to one already-validated address of an
 * already-validated URL, for transports `ssrfSafeFetch` doesn't cover
 * -- in practice the device WebSockets, through `ws`'s
 * `createConnection` option.
 *
 * The socket goes to the pinned address and nowhere else, while the
 * name the user entered still does its two jobs: the caller keeps it
 * in the URL, so `ws` sends it as `Host`, and it rides here as the TLS
 * servername, so SNI and certificate checking both see the name rather
 * than the address it happened to resolve to. Certificate verification
 * is never relaxed. A literal IP gets no servername, matching what
 * `ws` and Node's own HTTPS agent do.
 */
export function createPinnedSocket(
  validated: ValidatedOutboundUrl,
  pinned: ResolvedAddress,
): net.Socket {
  const { url, host } = validated
  const isHttps = url.protocol === 'https:'
  const port = url.port ? Number(url.port) : isHttps ? 443 : 80
  if (!isHttps) return net.connect({ host: pinned.address, port, family: pinned.family })
  return tls.connect({
    host: pinned.address,
    port,
    servername: isIP(host) === 0 ? host : '',
  })
}

/**
 * Perform an outbound HTTP(S) request after validating the URL and pinning
 * the TCP socket to the validated IP address (eliminating DNS rebinding TOCTOU).
 * Redirects (3xx) are refused unconditionally.
 */
export async function ssrfSafeFetch(
  rawUrl: string,
  options: SsrfSafeFetchOptions = {},
): Promise<Response> {
  if (options.validated) {
    let parsedRaw: URL
    try {
      parsedRaw = new URL(rawUrl)
    } catch {
      throw new SsrfBlockedError(`${options.label ?? 'URL'} must be a valid http(s) URL`)
    }
    if (parsedRaw.href !== options.validated.url.href) {
      throw new SsrfBlockedError('the supplied validation is for a different URL')
    }
  }
  const validated =
    options.validated ??
    (await validateOutboundUrl(rawUrl, {
      allowPrivate: options.allowPrivate,
      policy: options.policy,
      requireHttps: options.requireHttps,
      maxLength: options.maxLength,
      label: options.label,
      lookup: options.lookup,
      resolveDns: true,
      failOnDnsError: true,
    }))
  if (validated.addresses.length === 0) {
    throw new SsrfBlockedError(`${options.label ?? 'URL'} resolved to no usable IP address`)
  }

  const { url, host } = validated
  const isHttps = url.protocol === 'https:'
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const bodyBuf =
    options.body === undefined
      ? undefined
      : Buffer.isBuffer(options.body)
        ? options.body
        : Buffer.from(options.body, 'utf8')

  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    if (k.toLowerCase() === 'host') continue
    headers[k] = v
  }
  if (bodyBuf !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
    headers['content-length'] = String(bodyBuf.length)
  }

  // Try each validated address in resolver order, but only move on
  // when the connection itself never happened. That distinction
  // matters twice over: `localhost` commonly resolves to ::1 first
  // while the local model server listens on 127.0.0.1 only, so pinning
  // to the first address alone would make a working endpoint look down
  // -- yet retrying after a peer was reached could deliver a
  // non-idempotent POST twice or shop for a friendlier certificate.
  // The socket's own `connect` event draws that line, not the error
  // code, because a reset before the handshake and a reset after the
  // device read your POST arrive wearing the same `ECONNRESET`.
  // Every candidate came from the one validated DNS answer, so
  // fallback never widens what validation approved.
  //
  // One deadline covers the whole call. It used to restart per attempt
  // while the connect timer didn't, so a slow call could overrun its
  // timeout and a cold one still got cut off early; now each attempt
  // inherits what's actually left, and the last address inherits all
  // of it.
  const deadline = Date.now() + timeoutMs
  let lastError: unknown = null
  for (const [index, pinned] of validated.addresses.entries()) {
    const remainingMs = deadline - Date.now()
    if (index > 0 && remainingMs <= 0) break
    const progress = { connected: false, sawResponse: false }
    try {
      return await attemptPinned(pinned, progress, {
        remainingMs: Math.max(1, remainingMs),
        addressesLeft: validated.addresses.length - index,
      })
    } catch (err) {
      lastError = err
      if (
        progress.connected ||
        progress.sawResponse ||
        !isOutboundConnectFailure(err) ||
        Date.now() >= deadline
      ) {
        throw err
      }
    }
  }
  throw lastError ?? new SsrfBlockedError('outbound request could not connect')

  async function attemptPinned(
    pinned: ResolvedAddress,
    progress: { connected: boolean; sawResponse: boolean },
    attempt: { remainingMs: number; addressesLeft: number },
  ): Promise<Response> {
    const pinnedLookup: http.RequestOptions['lookup'] = (_hostname, lookupOpts, callback) => {
      const cb = typeof lookupOpts === 'function' ? lookupOpts : callback
      if (lookupOpts && typeof lookupOpts === 'object' && 'all' in lookupOpts && lookupOpts.all) {
        ;(cb as unknown as (err: null, addrs: ResolvedAddress[]) => void)(null, [pinned])
      } else {
        ;(cb as unknown as (err: null, address: string, family: number) => void)(
          null,
          pinned.address,
          pinned.family,
        )
      }
    }

    return await new Promise<Response>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let connectTimer: ReturnType<typeof setTimeout> | undefined
      const finish = (err: unknown, response?: Response) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        clearTimeout(connectTimer)
        if (options.signal) options.signal.removeEventListener('abort', onAbort)
        if (err) reject(err)
        else resolve(response!)
      }

      const reqOptions: https.RequestOptions = {
        protocol: url.protocol,
        hostname: host,
        port: url.port ? Number(url.port) : isHttps ? 443 : 80,
        path: `${url.pathname}${url.search}`,
        method: options.method ?? 'GET',
        headers: {
          ...headers,
          host: url.host,
        },
        lookup: pinnedLookup,
        // A fresh socket every attempt, and this line is what makes the
        // pinning above true. Node's global agent pools keep-alive
        // sockets by hostname and port, knowing nothing about the
        // lookup that produced them, so without it a call could ride a
        // socket an earlier call opened to a different address -- one
        // approved under another policy, or before the name moved. The
        // pooled socket also never fires `connect` again, which left
        // the connect timer armed against a merely slow response and
        // made a reset on a reused socket look like a connect failure.
        // Pooling these sockets safely would mean keying them by pinned
        // address and policy; until somebody needs that, a handshake
        // per call is the honest price.
        agent: false,
        ...(isHttps && isIP(host) === 0 ? { servername: host } : {}),
      }

      const requester = isHttps ? https.request : http.request
      const req = requester(reqOptions, (res) => {
        res.on('error', (err) => finish(err))
        try {
          progress.sawResponse = true
          const status = res.statusCode ?? 0
          if (status >= 300 && status < 400) {
            const location = typeof res.headers.location === 'string' ? res.headers.location : null
            res.destroy()
            req.destroy()
            finish(new SsrfRedirectError(status, location))
            return
          }
          if (status < 200 || status > 599) {
            res.destroy()
            req.destroy()
            finish(new Error(`outbound request returned invalid HTTP status ${status}`))
            return
          }
          const toHeaders = (): Headers => {
            const out = new Headers()
            for (const [k, v] of Object.entries(res.headers)) {
              if (Array.isArray(v)) {
                for (const item of v) out.append(k, item)
              } else if (typeof v === 'string') {
                out.set(k, v)
              }
            }
            return out
          }
          const cap =
            typeof options.maxResponseBytes === 'function'
              ? options.maxResponseBytes({ status, headers: res.headers })
              : options.maxResponseBytes
          if (cap === 'discard') {
            const resHeaders = toHeaders()
            const response = new Response(null, {
              status,
              statusText: res.statusMessage ?? '',
              headers: resHeaders,
            })
            res.destroy()
            req.destroy()
            finish(null, response)
            return
          }
          const maxBytes = cap
          // A declared length past the cap is already the answer. Waiting
          // for the body instead would turn a peer that promises 20 MiB
          // and then hangs up into a socket error, when what it actually
          // did was offer something too large.
          const declared = Number(res.headers['content-length'])
          if (
            maxBytes !== undefined &&
            Number.isFinite(declared) &&
            declared > maxBytes
          ) {
            const err = new SsrfResponseTooLargeError(status, maxBytes)
            res.destroy()
            req.destroy(err)
            finish(err)
            return
          }
          const chunks: Buffer[] = []
          let bytes = 0
          res.on('data', (chunk: Buffer) => {
            bytes += chunk.length
            if (maxBytes !== undefined && bytes > maxBytes) {
              // Destroying the request is the point: a trickling or
              // endless body must not hold the socket (or a retry slot)
              // until the deadline, and none of it was ever buffered past
              // the cap. The status rides along so callers that prune on
              // 404/410 can still act on an oversized error page.
              const err = new SsrfResponseTooLargeError(status, maxBytes)
              req.destroy(err)
              finish(err)
              return
            }
            // An explicit cap is the caller's whole budget, so buffer
            // everything up to it -- the old code stopped at the fixed
            // 2 MiB ceiling even when the caller had asked for more,
            // which silently truncated any legitimately larger body
            // instead of either delivering or refusing it. Without an
            // explicit cap the fixed ceiling still applies, now as an
            // exact truncation rather than a dropped straddling chunk.
            const bufferCap = maxBytes ?? MAX_RESPONSE_BYTES
            const kept = bytes - chunk.length
            if (kept < bufferCap) chunks.push(chunk.subarray(0, bufferCap - kept))
          })
          res.on('end', () => {
            try {
              const resHeaders = toHeaders()
              const buf = Buffer.concat(chunks)
              const noBodyStatus = status === 204 || status === 205 || status === 304
              finish(
                null,
                new Response(noBodyStatus ? null : buf, {
                  status,
                  statusText: res.statusMessage ?? '',
                  headers: resHeaders,
                }),
              )
            } catch (err) {
              res.destroy()
              req.destroy()
              finish(err)
            }
          })
        } catch (err) {
          res.destroy()
          req.destroy()
          finish(err)
        }
      })

      const onAbort = () => {
        req.destroy(new Error('request aborted'))
      }
      if (options.signal) {
        if (options.signal.aborted) {
          req.destroy(new Error('request aborted'))
          finish(new Error('request aborted'))
          return
        }
        options.signal.addEventListener('abort', onAbort, { once: true })
      }

      // What's left of the call's total deadline, not a fresh one and
      // not a socket-inactivity timeout: it covers connect, headers
      // and the whole body, so an endpoint that trickles a byte at a
      // time still ends here, and so does a call that spent most of its
      // budget discovering an earlier address was a black hole.
      timer = setTimeout(() => {
        req.destroy(new Error(`request timed out after ${timeoutMs}ms`))
      }, attempt.remainingMs)
      timer.unref?.()

      // A black-holed address shouldn't eat the budget while a working
      // one waits behind it, and the last address gets what's left
      // rather than a share of it. TCP connecting disarms this and
      // settles the attempt's fate at the same time: from here a peer
      // has been reached, so a TLS refusal, a reset or a status is the
      // answer, never a reason to try somewhere else.
      const connectMs = outboundConnectAttemptMs(attempt.remainingMs, attempt.addressesLeft)
      if (connectMs !== null) {
        connectTimer = setTimeout(() => {
          req.destroy(outboundConnectTimeoutError())
        }, connectMs)
        connectTimer.unref?.()
      }
      req.on('socket', (sock) => {
        const connected = () => {
          progress.connected = true
          clearTimeout(connectTimer)
        }
        if (!sock.connecting && !sock.destroyed) connected()
        else {
          sock.once('connect', connected)
          // A TLS socket fires `connect` for the TCP half, so this is
          // only a belt to that brace.
          sock.once('secureConnect', connected)
        }
      })
      req.on('error', (err) => finish(err))
      if (bodyBuf !== undefined) req.write(bodyBuf)
      req.end()
    })
  }
}
