/**
 * Secret-free Tailscale HTTPS `serve` diagnostics (Wave 5A).
 *
 * Locates the Tailscale CLI across macOS (App Store/standalone app bundle +
 * Homebrew/PATH), Linux, and Windows, runs `tailscale status --json`, and
 * classifies host readiness strictly into secret-safe enums:
 *   `not_installed` | `not_running` | `not_logged_in` | `https_disabled` | `ready`
 *
 * Raw stderr/stdout is NEVER echoed into diagnostics, messages, or hints so
 * auth keys (`tskey-*`) or node credentials can never leak into API responses,
 * CLI output, or advisor prompts.
 */
import { trimEndChars } from '@morehelm/shared'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { promisify } from 'node:util'
import type { DiagnosticCheckItem } from '@morehelm/shared'

const execFileAsync = promisify(execFile)
const TAILSCALE_PROBE_TIMEOUT_MS = 2_500

export type TailscaleHttpsStatus =
  | 'not_installed'
  | 'not_running'
  | 'not_logged_in'
  | 'https_disabled'
  | 'ready'

export interface TailscaleCommandOutcome {
  code: number
  stdout: string
  stderr: string
}

export type TailscaleCommandRunner = (
  command: string,
  args: readonly string[],
) => Promise<TailscaleCommandOutcome>

export interface TailscaleHttpsDiagnostics {
  status: TailscaleHttpsStatus
  /** Cleaned MagicDNS hostname without trailing dot, when available. */
  dnsName: string | null
  /** Full https:// origin on the tailnet when `dnsName` is known. */
  httpsOrigin: string | null
  /** Assigned Tailscale IPs (IPv4 / IPv6), when available. */
  tailscaleIps: string[]
  /** Actionable one-command `tailscale serve` invocation for this hub's local port. */
  serveCommand: string
  /** Secret-free human summary. */
  summary: string
  /** Secret-free next-step guidance. */
  remediation: string
}

export interface ProbeTailscaleOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  existsFn?: (path: string) => boolean
  runner?: TailscaleCommandRunner
}

const SAFE_DNS_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i
const SAFE_IP_RE = /^[0-9a-fA-F:.]{3,45}$/

const defaultRunner: TailscaleCommandRunner = async (command, args) => {
  try {
    const { stdout, stderr } = await execFileAsync(command, [...args], {
      timeout: TAILSCALE_PROBE_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    })
    return { code: 0, stdout, stderr }
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string }
    const missing = e.code === 'ENOENT' || e.code === 127
    return {
      code: missing ? 127 : typeof e.code === 'number' ? e.code : 1,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : '',
    }
  }
}

export function resolveHubLocalPort(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PORT?.trim()
  if (raw && /^\d{1,5}$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10)
    if (parsed >= 1 && parsed <= 65535) return parsed
  }
  return 8787
}

/** Return ordered platform-specific Tailscale CLI binary candidates. */
export function resolveTailscaleBinaryCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const raw: string[] = []
  if (platform === 'darwin') {
    raw.push(
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      '/opt/homebrew/bin/tailscale',
      '/usr/local/bin/tailscale',
      'tailscale',
    )
  } else if (platform === 'win32') {
    const roots = [
      env.ProgramFiles,
      env.ProgramW6432,
      env['ProgramFiles(x86)'],
      env.LOCALAPPDATA,
    ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    for (const root of roots) {
      let end = root.length
      while (end > 0 && (root[end - 1] === '/' || root[end - 1] === '\\')) end -= 1
      const cleaned = root.slice(0, end)
      raw.push(`${cleaned}\\Tailscale\\tailscale.exe`)
    }
    raw.push('tailscale.exe', 'tailscale')
  } else {
    raw.push('/usr/bin/tailscale', '/usr/local/bin/tailscale', 'tailscale')
  }
  return [...new Set(raw)]
}

function isAbsoluteCandidate(candidate: string): boolean {
  return candidate.startsWith('/') || /^[A-Za-z]:[\\/]/.test(candidate)
}

function sanitizeDnsName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = trimEndChars(raw.trim(), '.').toLowerCase()
  if (!cleaned || !SAFE_DNS_NAME_RE.test(cleaned)) return null
  return cleaned
}

function sanitizeIps(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((v): v is string => typeof v === 'string' && SAFE_IP_RE.test(v.trim()))
    .map((v) => v.trim())
}

function hasHttpsCapability(parsed: Record<string, unknown>, selfObj: Record<string, unknown>): boolean {
  const capMap = selfObj.CapMap
  if (capMap && typeof capMap === 'object' && !Array.isArray(capMap)) {
    const map = capMap as Record<string, unknown>
    for (const key of ['https', 'https://tailscale.com/cap/https']) {
      if (Object.prototype.hasOwnProperty.call(map, key)) {
        const val = map[key]
        if (val !== false && val !== null && val !== undefined) return true
      }
    }
  }
  const certDomains = parsed.CertDomains
  if (Array.isArray(certDomains) && certDomains.some((d) => typeof d === 'string' && d.trim().length > 0)) {
    return true
  }
  return false
}

function classifyFailureStderr(stderr: string): 'not_running' | 'not_logged_in' {
  const lower = stderr.toLowerCase()
  if (
    lower.includes('logged out') ||
    lower.includes('needs login') ||
    lower.includes('needslogin') ||
    lower.includes('tailscale login') ||
    lower.includes('tailscale up') ||
    lower.includes('authenticate') ||
    lower.includes('not logged in')
  ) {
    return 'not_logged_in'
  }
  return 'not_running'
}

function buildResult(
  status: TailscaleHttpsStatus,
  port: number,
  dnsName: string | null = null,
  tailscaleIps: string[] = [],
): TailscaleHttpsDiagnostics {
  const serveCommand = `tailscale serve --bg --https=443 http://127.0.0.1:${port}`
  const httpsOrigin = dnsName ? `https://${dnsName}` : null

  switch (status) {
    case 'ready':
      return {
        status,
        dnsName,
        httpsOrigin,
        tailscaleIps,
        serveCommand,
        summary: dnsName
          ? `Tailscale is connected (${dnsName}) and HTTPS certificates are enabled.`
          : 'Tailscale is connected and HTTPS certificates are enabled.',
        remediation: httpsOrigin
          ? `Expose the hub privately over HTTPS with \`${serveCommand}\` and set PUBLIC_URL=${httpsOrigin}.`
          : `Expose the hub privately over HTTPS with \`${serveCommand}\`.`,
      }
    case 'https_disabled':
      return {
        status,
        dnsName,
        httpsOrigin,
        tailscaleIps,
        serveCommand,
        summary: dnsName
          ? `Tailscale is connected (${dnsName}), but HTTPS certificates are disabled on this tailnet.`
          : 'Tailscale is connected, but HTTPS certificates are disabled on this tailnet.',
        remediation:
          `Enable MagicDNS and HTTPS Certificates in the Tailscale Admin Console (DNS tab), then run \`${serveCommand}\`.`,
      }
    case 'not_logged_in':
      return {
        status,
        dnsName: null,
        httpsOrigin: null,
        tailscaleIps: [],
        serveCommand,
        summary: 'Tailscale is installed, but this host is not signed into a tailnet.',
        remediation: `Run \`tailscale up\` to sign in, enable HTTPS Certificates in the Tailscale Admin Console, then run \`${serveCommand}\`.`,
      }
    case 'not_running':
      return {
        status,
        dnsName: null,
        httpsOrigin: null,
        tailscaleIps: [],
        serveCommand,
        summary: 'Tailscale CLI is installed, but the Tailscale daemon is not running.',
        remediation: `Start Tailscale (Tailscale app or \`tailscaled\` service), sign in, then run \`${serveCommand}\`.`,
      }
    case 'not_installed':
      return {
        status,
        dnsName: null,
        httpsOrigin: null,
        tailscaleIps: [],
        serveCommand,
        summary: 'Tailscale CLI is not installed on this host.',
        remediation: `Optional: install Tailscale (https://tailscale.com/download) for zero-config private HTTPS via \`${serveCommand}\`.`,
      }
  }
}

/**
 * Probe local Tailscale CLI readiness for `tailscale serve --https`.
 * Never throws and never echoes raw stderr/stdout credentials.
 */
export async function probeTailscaleHttps(
  opts: ProbeTailscaleOptions = {},
): Promise<TailscaleHttpsDiagnostics> {
  const platform = opts.platform ?? process.platform
  const env = opts.env ?? process.env
  const existsFn = opts.existsFn ?? existsSync
  const runner = opts.runner ?? defaultRunner
  const port = resolveHubLocalPort(env)

  const candidates = resolveTailscaleBinaryCandidates(platform, env)
  // Try existing absolute paths first, then bare PATH commands.
  const ordered: string[] = []
  for (const c of candidates) {
    if (isAbsoluteCandidate(c)) {
      if (existsFn(c)) ordered.push(c)
    } else {
      ordered.push(c)
    }
  }

  let outcome: TailscaleCommandOutcome | null = null
  for (const bin of ordered) {
    const res = await runner(bin, ['status', '--json'])
    if (res.code === 127) continue
    outcome = res
    break
  }

  if (!outcome) {
    return buildResult('not_installed', port)
  }

  if (outcome.code !== 0) {
    return buildResult(classifyFailureStderr(outcome.stderr), port)
  }

  let parsed: Record<string, unknown>
  try {
    const raw = JSON.parse(outcome.stdout) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return buildResult('not_running', port)
    }
    parsed = raw as Record<string, unknown>
  } catch {
    return buildResult('not_running', port)
  }

  const backendState = typeof parsed.BackendState === 'string' ? parsed.BackendState.trim() : ''
  if (
    backendState === 'NeedsLogin' ||
    backendState === 'NeedsMachineAuth' ||
    backendState === 'NoState'
  ) {
    return buildResult('not_logged_in', port)
  }
  if (backendState !== 'Running') {
    return buildResult('not_running', port)
  }

  const selfObj =
    parsed.Self && typeof parsed.Self === 'object' && !Array.isArray(parsed.Self)
      ? (parsed.Self as Record<string, unknown>)
      : {}
  const dnsName = sanitizeDnsName(selfObj.DNSName)
  const tailscaleIps = sanitizeIps(selfObj.TailscaleIPs)

  if (!hasHttpsCapability(parsed, selfObj)) {
    return buildResult('https_disabled', port, dnsName, tailscaleIps)
  }

  return buildResult('ready', port, dnsName, tailscaleIps)
}

/** Convert Tailscale HTTPS probe into a secret-free DiagnosticCheckItem for instance admins. */
export function tailscaleDiagnosticCheckItem(
  diag: TailscaleHttpsDiagnostics,
  publicUrlProtocol: 'https' | 'http-loopback' | 'http-non-loopback' | 'unset',
): DiagnosticCheckItem {
  if (diag.status === 'ready') {
    return {
      id: 'tailscale_https',
      severity: 'ok',
      title: 'Tailscale HTTPS Serve ready',
      detail: diag.summary,
      remediation: diag.remediation,
    }
  }
  if (diag.status === 'https_disabled') {
    return {
      id: 'tailscale_https',
      severity: 'warn',
      title: 'Tailscale HTTPS certificates disabled',
      detail: diag.summary,
      remediation: diag.remediation,
    }
  }
  if (diag.status === 'not_logged_in' || diag.status === 'not_running') {
    return {
      id: 'tailscale_https',
      severity: publicUrlProtocol === 'https' ? 'ok' : 'warn',
      title:
        diag.status === 'not_logged_in'
          ? 'Tailscale not signed in'
          : 'Tailscale daemon not running',
      detail: diag.summary,
      remediation: diag.remediation,
    }
  }
  return {
    id: 'tailscale_https',
    severity: 'ok',
    title: 'Tailscale HTTPS Serve not installed',
    detail: diag.summary,
    remediation: diag.remediation,
  }
}
