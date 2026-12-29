#!/usr/bin/env node
/**
 * MoreHelm deployment diagnostics CLI (`npm run doctor`).
 *
 * Designed for both operators and AI coding agents: inspects environment /
 * `.env` configuration, secret key format, database persistence, TLS/proxy
 * posture, OIDC completeness, desktop updates feed, legal files, and an
 * optional live hub health probe (`--url http://127.0.0.1:8787`).
 *
 * Usage:
 *   node scripts/doctor.mjs [--env /path/to/.env] [--url http://127.0.0.1:8787] [--json]
 *
 * Exit codes:
 *   0 — all required checks passed (warnings allowed)
 *   1 — one or more error checks failed
 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const APP_ROOT = fileURLToPath(new URL('..', import.meta.url))
const SAFE_DNS_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i

function trimTrailingChars(value, chars) {
  let end = value.length
  while (end > 0 && chars.includes(value[end - 1])) end -= 1
  return end === value.length ? value : value.slice(0, end)
}

function resolveTailscaleCandidates(platform, env) {
  const raw = []
  if (platform === 'darwin') {
    raw.push(
      '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
      '/opt/homebrew/bin/tailscale',
      '/usr/local/bin/tailscale',
      'tailscale',
    )
  } else if (platform === 'win32') {
    for (const root of [env.ProgramFiles, env.ProgramW6432, env['ProgramFiles(x86)'], env.LOCALAPPDATA]) {
      if (typeof root === 'string' && root.trim()) {
        raw.push(`${trimTrailingChars(root, '/\\')}\\Tailscale\\tailscale.exe`)
      }
    }
    raw.push('tailscale.exe', 'tailscale')
  } else {
    raw.push('/usr/bin/tailscale', '/usr/local/bin/tailscale', 'tailscale')
  }
  return [...new Set(raw)]
}

async function defaultTailscaleRunner(bin, args) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: 2500,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    })
    return { code: 0, stdout, stderr }
  } catch (err) {
    const missing = err?.code === 'ENOENT' || err?.code === 127
    return {
      code: missing ? 127 : typeof err?.code === 'number' ? err.code : 1,
      stdout: typeof err?.stdout === 'string' ? err.stdout : '',
      stderr: typeof err?.stderr === 'string' ? err.stderr : '',
    }
  }
}

async function inspectTailscaleHttps(env, deps = {}) {
  const platform = deps.platform ?? process.platform
  const runner = deps.tailscaleRunner ?? defaultTailscaleRunner
  const exists = deps.existsFn ?? existsSync
  const portRaw = env.PORT?.trim()
  const port = portRaw && /^\d{1,5}$/.test(portRaw) && Number(portRaw) >= 1 && Number(portRaw) <= 65535
    ? Number(portRaw)
    : 8787
  const serveCmd = `tailscale serve --bg --https=443 http://127.0.0.1:${port}`

  const candidates = resolveTailscaleCandidates(platform, env)
  const ordered = candidates.filter((c) => {
    const isAbs = c.startsWith('/') || /^[A-Za-z]:[\\/]/.test(c)
    return !isAbs || exists(c)
  })

  let outcome = null
  for (const bin of ordered) {
    const res = await runner(bin, ['status', '--json'])
    if (res.code === 127) continue
    outcome = res
    break
  }

  if (!outcome) {
    return {
      state: 'not_installed',
      serveCmd,
      dnsName: null,
      message: 'Tailscale CLI is not installed (status: not_installed)',
      hint: `Optional: install Tailscale for zero-config private HTTPS via \`${serveCmd}\`.`,
    }
  }
  if (outcome.code !== 0) {
    const lower = (outcome.stderr || '').toLowerCase()
    const loggedOut =
      lower.includes('logged out') ||
      lower.includes('needs login') ||
      lower.includes('tailscale login') ||
      lower.includes('tailscale up') ||
      lower.includes('authenticate')
    return loggedOut
      ? {
          state: 'not_logged_in',
          serveCmd,
          dnsName: null,
          message: 'Tailscale is installed but not signed in (status: not_logged_in)',
          hint: `Run \`tailscale up\`, enable HTTPS Certificates in the Tailscale Admin Console, then run \`${serveCmd}\`.`,
        }
      : {
          state: 'not_running',
          serveCmd,
          dnsName: null,
          message: 'Tailscale daemon is not running (status: not_running)',
          hint: `Start Tailscale, then run \`${serveCmd}\`.`,
        }
  }

  let parsed = null
  try {
    parsed = JSON.parse(outcome.stdout)
  } catch {
    return {
      state: 'not_running',
      serveCmd,
      dnsName: null,
      message: 'Tailscale status could not be read (status: not_running)',
      hint: `Ensure the Tailscale daemon is running, then run \`${serveCmd}\`.`,
    }
  }

  const backendState = typeof parsed?.BackendState === 'string' ? parsed.BackendState.trim() : ''
  if (backendState === 'NeedsLogin' || backendState === 'NeedsMachineAuth' || backendState === 'NoState') {
    return {
      state: 'not_logged_in',
      serveCmd,
      dnsName: null,
      message: 'Tailscale is installed but not signed in (status: not_logged_in)',
      hint: `Run \`tailscale up\`, enable HTTPS Certificates in the Tailscale Admin Console, then run \`${serveCmd}\`.`,
    }
  }
  if (backendState !== 'Running') {
    return {
      state: 'not_running',
      serveCmd,
      dnsName: null,
      message: 'Tailscale daemon is not running (status: not_running)',
      hint: `Start Tailscale, then run \`${serveCmd}\`.`,
    }
  }

  const selfObj = parsed?.Self && typeof parsed.Self === 'object' ? parsed.Self : {}
  const rawDns = typeof selfObj.DNSName === 'string' ? trimTrailingChars(selfObj.DNSName.trim(), '.').toLowerCase() : ''
  const dnsName = rawDns && SAFE_DNS_NAME_RE.test(rawDns) ? rawDns : null
  const capMap = selfObj.CapMap && typeof selfObj.CapMap === 'object' ? selfObj.CapMap : {}
  const hasCap =
    (Object.prototype.hasOwnProperty.call(capMap, 'https') && capMap.https !== false && capMap.https !== null) ||
    (Object.prototype.hasOwnProperty.call(capMap, 'https://tailscale.com/cap/https') &&
      capMap['https://tailscale.com/cap/https'] !== false &&
      capMap['https://tailscale.com/cap/https'] !== null) ||
    (Array.isArray(parsed?.CertDomains) && parsed.CertDomains.some((d) => typeof d === 'string' && d.trim()))

  if (!hasCap) {
    return {
      state: 'https_disabled',
      serveCmd,
      dnsName,
      message: dnsName
        ? `Tailscale connected (${dnsName}), but HTTPS certificates are disabled (status: https_disabled)`
        : 'Tailscale connected, but HTTPS certificates are disabled (status: https_disabled)',
      hint: `Enable MagicDNS and HTTPS Certificates in the Tailscale Admin Console (DNS tab), then run \`${serveCmd}\`.`,
    }
  }

  return {
    state: 'ready',
    serveCmd,
    dnsName,
    message: dnsName
      ? `Tailscale HTTPS Serve ready (${dnsName})`
      : 'Tailscale HTTPS Serve ready',
    hint: dnsName
      ? `Run \`${serveCmd}\` and set PUBLIC_URL=https://${dnsName}.`
      : `Run \`${serveCmd}\`.`,
  }
}

function parseArgs(argv) {
  const opts = { envFile: null, url: null, json: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json') opts.json = true
    else if (arg === '--env' && argv[i + 1]) opts.envFile = argv[++i]
    else if (arg === '--url' && argv[i + 1]) opts.url = argv[++i]
  }
  return opts
}

function parseDotEnv(content) {
  const out = {}
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let val = line.slice(eq + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1)
    }
    out[key] = val
  }
  return out
}

function isValid32ByteKey(raw) {
  if (!raw || typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) return true
  if (!/^[A-Za-z0-9+/]+=*$/.test(trimmed)) return false
  try {
    const buf = Buffer.from(trimmed, 'base64')
    if (buf.length !== 32) return false
    const canonical = buf.toString('base64')
    return trimmed === canonical || trimmed === canonical.replace(/=+$/, '')
  } catch {
    return false
  }
}

export async function runDoctor(argv = process.argv.slice(2), baseEnv = process.env, deps = {}) {
  const opts = parseArgs(argv)
  const checks = []
  const add = (id, status, message, hint) => {
    checks.push({ id, status, message, ...(hint ? { hint } : {}) })
  }

  // Merge optional .env file beneath explicit process env
  let env = { ...baseEnv }
  const envPath = opts.envFile
    ? resolve(opts.envFile)
    : existsSync(resolve(APP_ROOT, '.env'))
      ? resolve(APP_ROOT, '.env')
      : null
  if (envPath) {
    if (!existsSync(envPath)) {
      add('env_file', 'error', `Specified env file not found: ${envPath}`)
    } else {
      const parsed = parseDotEnv(readFileSync(envPath, 'utf8'))
      env = { ...parsed, ...baseEnv }
      add('env_file', 'ok', `Loaded env file ${envPath}`)
    }
  } else {
    add('env_file', 'info', 'No .env file found; inspecting current process environment only')
  }

  // 1. Node runtime version
  const nodeMajor = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10)
  if (nodeMajor >= 20) {
    add('node_version', 'ok', `Node.js v${process.versions.node} supported`)
  } else {
    add('node_version', 'error', `Node.js v${process.versions.node} is too old (>= 20 required)`)
  }

  // 2. INSTANCE_SECRET_KEY (32-byte hex or base64)
  const secretKey = env.INSTANCE_SECRET_KEY?.trim() ?? ''
  if (!secretKey) {
    add(
      'instance_secret_key',
      'error',
      'INSTANCE_SECRET_KEY is not set',
      'Generate one with `openssl rand -hex 32` so provider keys, MCP secrets, OIDC client secrets, and SIEM secrets can be sealed.',
    )
  } else if (!isValid32ByteKey(secretKey)) {
    add(
      'instance_secret_key',
      'error',
      'INSTANCE_SECRET_KEY is not a valid 32-byte hex (64 chars) or base64 key',
      'Generate a fresh key with `openssl rand -hex 32`.',
    )
  } else {
    add('instance_secret_key', 'ok', 'INSTANCE_SECRET_KEY is set and valid (32 bytes)')
  }

  // 3. DATABASE_URL
  const dbUrl = env.DATABASE_URL?.trim() ?? ''
  if (!dbUrl || dbUrl === ':memory:') {
    add(
      'database_url',
      'warn',
      'DATABASE_URL is unset or :memory: (data will be lost on restart)',
      'Use postgres://... (recommended) or pglite:///abs/path/db for persistent storage.',
    )
  } else if (dbUrl.startsWith('postgres://') || dbUrl.startsWith('postgresql://')) {
    add('database_url', 'ok', 'DATABASE_URL configured for PostgreSQL')
  } else if (dbUrl.startsWith('pglite://') || dbUrl.startsWith('pglite:')) {
    add('database_url', 'ok', 'DATABASE_URL configured for persistent embedded PGlite')
  } else {
    add('database_url', 'error', 'DATABASE_URL has an unrecognized scheme (expected postgres:// or pglite://)')
  }

  // 4. PUBLIC_URL & TLS/Proxy posture
  const publicUrl = env.PUBLIC_URL?.trim() ?? ''
  if (!publicUrl) {
    add('public_url', 'warn', 'PUBLIC_URL is not set (defaults to http://127.0.0.1:8787)')
  } else {
    try {
      const parsed = new URL(publicUrl)
      if (parsed.pathname !== '' && parsed.pathname !== '/') {
        add(
          'public_url',
          'error',
          `PUBLIC_URL must not include a path prefix (${parsed.pathname})`,
          'Remove the path so PUBLIC_URL is an origin like https://hub.example.com.',
        )
      } else if (parsed.protocol === 'https:') {
        add('public_url', 'ok', `PUBLIC_URL uses HTTPS (${parsed.origin})`)
      } else if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '::1') {
        add('public_url', 'ok', `PUBLIC_URL uses local HTTP (${parsed.origin})`)
      } else if ((env.NODE_ENV ?? '').trim() === 'production') {
        add(
          'public_url',
          'error',
          `PUBLIC_URL uses plain HTTP on non-loopback host (${parsed.origin}) with NODE_ENV=production`,
          'MoreHelm refuses to boot in production with a non-loopback http:// PUBLIC_URL. Use https:// via HexOS Anywhere, Tailscale Serve, Cloudflare Tunnel, or built-in TLS.',
        )
      } else {
        add(
          'public_url',
          'warn',
          `PUBLIC_URL uses plain HTTP on non-loopback host (${parsed.origin})`,
          'Put Tailscale Serve, Cloudflare Tunnel, HexOS Anywhere, or built-in TLS in front so session cookies are Secure.',
        )
      }
    } catch {
      add('public_url', 'error', `PUBLIC_URL is not a valid URL: ${publicUrl}`)
    }
  }

  // Validate TRUST_PROXY posture (matches apps/server/src/deployment.ts resolveTrustProxy)
  const host = (env.HOST ?? '127.0.0.1').trim().replace(/^\[|\]$/g, '').toLowerCase()
  const isLoopbackHost = host === '127.0.0.1' || host === 'localhost' || host === '::1'
  const trustProxy = (env.TRUST_PROXY ?? '').trim().toLowerCase()
  if ((trustProxy === '1' || trustProxy === 'true') && !isLoopbackHost && (env.TRUST_PROXY_ALLOW_ANYWHERE ?? '').trim() !== '1') {
    add(
      'trust_proxy',
      'error',
      `TRUST_PROXY=${trustProxy} on non-loopback HOST=${host} requires TRUST_PROXY_ALLOW_ANYWHERE=1`,
      'Set TRUST_PROXY_ALLOW_ANYWHERE=1 only when a reverse proxy / tunnel is the sole ingress.',
    )
  } else if (trustProxy === 'loopback' && !isLoopbackHost) {
    add('trust_proxy', 'error', `TRUST_PROXY=loopback requires HOST to be loopback (got ${host})`)
  }

  if (env.TLS_ENABLED === '1' || env.TLS_ENABLED === 'true') {
    const cert = env.TLS_CERT_FILE?.trim()
    const key = env.TLS_KEY_FILE?.trim()
    if (!cert || !key) {
      add('tls', 'error', 'TLS_ENABLED is on but TLS_CERT_FILE or TLS_KEY_FILE is missing')
    } else if (!existsSync(cert) || !existsSync(key)) {
      add('tls', 'error', 'TLS_CERT_FILE or TLS_KEY_FILE does not exist on disk')
    } else {
      add('tls', 'ok', 'Built-in TLS certificate and key files exist')
    }
  }

  // 5. Control plane shell safety
  if (env.MOREHELM_ALLOW_LOCAL_TERMINAL === '1') {
    add(
      'local_terminal',
      'warn',
      'MOREHELM_ALLOW_LOCAL_TERMINAL=1 exposes the hub container/host shell to org members',
      'Set MOREHELM_ALLOW_LOCAL_TERMINAL=0 in multiuser/production deployments.',
    )
  } else {
    add('local_terminal', 'ok', 'Control-plane local terminal is disabled (safe default)')
  }

  // 6. Partial OIDC check
  const oidcIssuer = env.OIDC_ISSUER?.trim() ?? ''
  const oidcClientId = env.OIDC_CLIENT_ID?.trim() ?? ''
  if ((oidcIssuer && !oidcClientId) || (!oidcIssuer && oidcClientId)) {
    add('oidc', 'error', 'Partial OIDC config: both OIDC_ISSUER and OIDC_CLIENT_ID must be set together')
  } else if (oidcIssuer && oidcClientId) {
    add('oidc', 'ok', 'OIDC SSO environment configuration is complete')
  }

  // 7. Desktop updates directory check (when enabled)
  const updatesDir = env.MOREHELM_UPDATES_DIR?.trim() ?? ''
  if (updatesDir) {
    if (!existsSync(updatesDir)) {
      add('updates_dir', 'error', `MOREHELM_UPDATES_DIR does not exist: ${updatesDir}`)
    } else {
      const latestPath = resolve(updatesDir, 'latest.json')
      if (!existsSync(latestPath)) {
        add('updates_dir', 'warn', `MOREHELM_UPDATES_DIR exists but has no latest.json yet (${updatesDir})`)
      } else {
        try {
          const manifest = JSON.parse(readFileSync(latestPath, 'utf8'))
          if (typeof manifest?.version === 'string' && manifest?.platforms) {
            add('updates_dir', 'ok', `Desktop update feed valid (version ${manifest.version})`)
          } else {
            add('updates_dir', 'error', 'latest.json is missing required `version` or `platforms` fields')
          }
        } catch {
          add('updates_dir', 'error', 'latest.json is not valid JSON')
        }
      }
    }
  }

  // 8. Legal files check
  const legalFiles = ['LICENSE', 'TERMS.md', 'DISCLAIMER.md']
  const missingLegal = legalFiles.filter((f) => !existsSync(resolve(APP_ROOT, f)))
  if (missingLegal.length === 0) {
    add('legal_files', 'ok', 'LICENSE, TERMS.md, and DISCLAIMER.md are present')
  } else {
    add('legal_files', 'warn', `Missing legal file(s): ${missingLegal.join(', ')}`)
  }

  // 8b. Tailscale HTTPS `serve` diagnostics (secret-safe, non-fatal when not installed)
  const ts = await inspectTailscaleHttps(env, deps)
  const publicUsesHttps = publicUrl.toLowerCase().startsWith('https://')
  const tsStatus =
    ts.state === 'ready'
      ? 'ok'
      : ts.state === 'https_disabled'
        ? 'warn'
        : ts.state === 'not_installed'
          ? 'info'
          : publicUsesHttps
            ? 'info'
            : 'warn'
  add('tailscale_https', tsStatus, ts.message, ts.hint)

  // 9. Optional live hub probe
  if (opts.url) {
    const base = opts.url.replace(/\/+$/, '')
    try {
      const health = await fetch(`${base}/health`)
      if (health.ok) {
        add('live_health', 'ok', `Live hub /health responded HTTP ${health.status}`)
      } else {
        add('live_health', 'error', `Live hub /health responded HTTP ${health.status}`)
      }
      const legal = await fetch(`${base}/api/legal/documents`)
      if (legal.ok) {
        const body = await legal.json()
        add('live_legal', 'ok', `Legal endpoint serving ${body.licenseName} (terms ${body.termsVersion})`)
      } else {
        add('live_legal', 'warn', `/api/legal/documents responded HTTP ${legal.status}`)
      }
    } catch (err) {
      add('live_health', 'error', `Could not reach ${base}/health: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const errors = checks.filter((c) => c.status === 'error').length
  const warnings = checks.filter((c) => c.status === 'warn').length
  return { ok: errors === 0, errors, warnings, checks }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const opts = parseArgs(process.argv.slice(2))
  const report = await runDoctor(process.argv.slice(2), process.env)
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    for (const c of report.checks) {
      const icon = c.status === 'ok' ? 'PASS' : c.status === 'warn' ? 'WARN' : c.status === 'info' ? 'INFO' : 'FAIL'
      console.log(`[${icon}] ${c.id}: ${c.message}`)
      if (c.hint) console.log(`       -> ${c.hint}`)
    }
    console.log(
      `\nSummary: ${report.ok ? 'READY' : 'NOT READY'} (${report.errors} error(s), ${report.warnings} warning(s))`,
    )
  }
  process.exit(report.ok ? 0 : 1)
}
