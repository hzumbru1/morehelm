/**
 * Strict URL SSRF/scheme guard and CAPTCHA / 2FA human-blocker detection for
 * the built-in controllable Agent Browser.
 *
 * Security invariants:
 * - Only `http:` and `https:` URLs are ever permitted (blocks `file:`, `chrome:`,
 *   `chrome-extension:`, `javascript:`, `data:`, `blob:`, `ftp:`, etc.).
 * - Rejects embedded URL credentials (`user:pass@`), control characters, and
 *   oversized URLs.
 * - Always blocks cloud IMDS endpoints (`169.254.169.254`, `fd00:ec2::254`,
 *   `metadata.google.internal`), RFC1918 private LANs, CGNAT, and DNS rebinding.
 * - Explicit `localhost` / `127.0.0.1` / `[::1]` dev previews are permitted
 *   ONLY when `allowLocalhostPreview` is explicitly enabled; external hostnames
 *   that DNS-rebind to loopback are STILL rejected.
 * - Never attempts to solve or bypass CAPTCHAs or 2FA gates; flags them so the
 *   session pauses in `needs_human` for the user to click "Take over".
 */
import { validateOutboundUrl, type DnsLookupFn, type ResolvedAddress } from '../ssrf.js'
import { BadRequestError } from '../tenancy.js'

const MAX_BROWSER_URL_LENGTH = 2_048

const EXPLICIT_LOCALHOST_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])

const BLOCKED_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'fd00:ec2::254',
])

export interface ValidateAgentBrowserUrlOptions {
  /** Allow explicit `http(s)://localhost`, `127.0.0.1`, or `[::1]` dev previews. Default: false. */
  allowLocalhostPreview?: boolean
  /** Custom DNS resolver for deterministic tests. */
  lookup?: DnsLookupFn
}

export interface HumanBlockerSignal {
  blockerDetected: boolean
  kind: 'captcha' | 'two_factor' | 'login_gate' | null
  reason: string | null
}

function stripBracketsAndTrailingDot(hostname: string): string {
  let h = hostname.trim().toLowerCase()
  if (h.startsWith('[') && h.endsWith(']')) {
    h = h.slice(1, -1)
  }
  while (h.endsWith('.')) {
    h = h.slice(0, -1)
  }
  return h
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

/**
 * Validate a navigation target URL for the Agent Browser.
 */
export async function validateAgentBrowserUrl(
  rawUrl: string,
  options: ValidateAgentBrowserUrlOptions = {},
): Promise<{ url: string; host: string; addresses: ResolvedAddress[] }> {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (!trimmed) {
    throw new BadRequestError('URL is required.')
  }
  if (trimmed.length > MAX_BROWSER_URL_LENGTH) {
    throw new BadRequestError(`URL exceeds maximum length of ${MAX_BROWSER_URL_LENGTH} characters.`)
  }
  if (hasControlChar(trimmed)) {
    throw new BadRequestError('URL contains invalid control characters.')
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new BadRequestError('URL must be a valid http:// or https:// address.')
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BadRequestError(`Blocked URL scheme "${parsed.protocol}" — only http:// and https:// are allowed.`)
  }
  if (parsed.username || parsed.password) {
    throw new BadRequestError('URLs with embedded credentials are not allowed.')
  }

  const host = stripBracketsAndTrailingDot(parsed.hostname)
  if (!host) {
    throw new BadRequestError('URL must include a hostname.')
  }
  if (BLOCKED_METADATA_HOSTS.has(host) || host === '0.0.0.0' || host === '::') {
    throw new BadRequestError('Access to cloud metadata or unspecified addresses is blocked.')
  }

  if (options.allowLocalhostPreview && EXPLICIT_LOCALHOST_HOSTS.has(host)) {
    const addresses: ResolvedAddress[] =
      host === '127.0.0.1'
        ? [{ address: '127.0.0.1', family: 4 }]
        : host === '::1'
          ? [{ address: '::1', family: 6 }]
          : [
              { address: '127.0.0.1', family: 4 },
              { address: '::1', family: 6 },
            ]
    return {
      url: parsed.toString(),
      host,
      addresses,
    }
  }

  const validated = await validateOutboundUrl(parsed.toString(), {
    policy: 'public',
    maxLength: MAX_BROWSER_URL_LENGTH,
    label: 'Agent Browser URL',
    resolveDns: true,
    failOnDnsError: true,
    ...(options.lookup ? { lookup: options.lookup } : {}),
  })

  return {
    url: validated.normalizedUrl,
    host: validated.host,
    addresses: validated.addresses,
  }
}

const CAPTCHA_TEXT_PATTERNS: readonly RegExp[] = [
  /\bverify you are human\b/i,
  /\bverify that you are human\b/i,
  /\bprove you are human\b/i,
  /\bchecking your browser\b/i,
  /\bjust a moment\.\.\./i,
  /\bi am not a robot\b/i,
  /\bi'm not a robot\b/i,
  /\bcomplete the captcha\b/i,
  /\bsecurity check to access\b/i,
  /\bcloudflare turnstile\b/i,
  /\bhcaptcha\b/i,
  /\brecaptcha\b/i,
  /\battention required!?\s*\|\s*cloudflare\b/i,
  /\bchecking if the site connection is secure\b/i,
  /\benable javascript and cookies to continue\b/i,
  /\bddos protection by\b/i,
  /\bplease wait while your request is being verified\b/i,
  /\baccess to this page has been denied\b/i,
  /\bpardon our interruption\b/i,
]

const LOGIN_GATE_TEXT_PATTERNS: readonly RegExp[] = [
  /\bsign in to continue\b/i,
  /\blog in to continue\b/i,
  /\bplease sign in to\b/i,
  /\bplease log in to\b/i,
]

const TWO_FACTOR_TEXT_PATTERNS: readonly RegExp[] = [
  /\btwo-factor authentication\b/i,
  /\b2-step verification\b/i,
  /\benter (?:the )?(?:\d-digit )?(?:verification|security|one-time|authenticator) code\b/i,
  /\bapprove (?:the )?sign-?in (?:request|on your)\b/i,
  /\bpasskey\b[^\n]{0,80}\bverify\b/i,
]

/**
 * Inspect page signals for CAPTCHAs or 2FA/human-verification gates so the
 * agent pauses cleanly and asks the user to take over (never bypassing).
 */
export function detectHumanBlocker(input: {
  url: string
  title: string
  text: string
  hasCaptchaFrame?: boolean
  hasOtpInput?: boolean
  hasPasswordInput?: boolean
}): HumanBlockerSignal {
  const combined = `${input.title}\n${input.text.slice(0, 2_000)}`
  if (input.hasCaptchaFrame || CAPTCHA_TEXT_PATTERNS.some((re) => re.test(combined))) {
    return {
      blockerDetected: true,
      kind: 'captcha',
      reason: 'Human verification / CAPTCHA challenge detected — click Take over to complete it.',
    }
  }
  if (input.hasOtpInput || TWO_FACTOR_TEXT_PATTERNS.some((re) => re.test(combined))) {
    return {
      blockerDetected: true,
      kind: 'two_factor',
      reason: 'Two-factor authentication / verification code required — click Take over to sign in.',
    }
  }
  if (input.hasPasswordInput || LOGIN_GATE_TEXT_PATTERNS.some((re) => re.test(combined))) {
    return {
      blockerDetected: true,
      kind: 'login_gate',
      reason: 'Sign-in page detected — click Take over to sign in with your account.',
    }
  }
  return {
    blockerDetected: false,
    kind: null,
    reason: null,
  }
}
