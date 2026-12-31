export type NodePairTransport = 'tunnel' | 'direct'
export type NodeInstallOs = 'unix' | 'windows'

const LOOPBACK_URL_RE = /^(https?:\/\/)?(localhost|[^/:]+\.localhost|127(\.\d+){3}|\[::1\])(:\d+)?(\/|$)/i

function isLoopbackUrl(url: string): boolean {
  return LOOPBACK_URL_RE.test(url.trim())
}

function stripLineBreaks(value: string): string {
  return value.trim().replace(/[\r\n]+/g, '')
}

function normalizeHubUrl(hubUrl: string): string {
  return stripLineBreaks(hubUrl).replace(/\/+$/, '')
}

function quotePosixSingle(value: string): string {
  return `'${stripLineBreaks(value).replace(/'/g, `'\\''`)}'`
}

function quotePowerShellSingle(value: string): string {
  return `'${stripLineBreaks(value).replace(/'/g, `''`)}'`
}

/**
 * Default pairing transport for a hub URL: Outbound Tunnel when the hub uses a
 * non-loopback HTTPS URL (such as Cloudflare Tunnel), Direct for local HTTP/LAN.
 */
export function defaultPairTransport(hubUrl: string): NodePairTransport {
  const normalized = normalizeHubUrl(hubUrl)
  if (!/^https:\/\//i.test(normalized)) return 'direct'
  if (isLoopbackUrl(normalized)) return 'direct'
  return 'tunnel'
}

/**
 * True when `hubUrl` is eligible for Outbound Tunnel (`https://` or loopback
 * `http://` for local development).
 */
export function isHttpsTunnelHubUrl(hubUrl: string): boolean {
  const normalized = normalizeHubUrl(hubUrl)
  try {
    const parsed = new URL(normalized)
    if (parsed.protocol === 'https:') return true
    if (parsed.protocol === 'http:' && isLoopbackUrl(normalized)) return true
    return false
  } catch {
    return false
  }
}

export interface BuildPairNodeCommandOptions {
  os: NodeInstallOs
  hubUrl: string
  pairCode: string
  transport: NodePairTransport
  sandboxChoice: 'workspace' | 'none'
  sandboxRoot?: string
  sandboxNetwork?: 'none' | 'full'
  includeCfAccessPlaceholders?: boolean
}

export function buildPairNodeCommand(opts: BuildPairNodeCommandOptions): string {
  const hub = normalizeHubUrl(opts.hubUrl)
  const code = stripLineBreaks(opts.pairCode)
  const root = stripLineBreaks(opts.sandboxRoot ?? '')
  if (!hub || !code) return ''
  if (opts.sandboxChoice === 'workspace' && !root) return ''

  if (opts.os === 'unix') {
    const sandboxArgs =
      opts.sandboxChoice === 'workspace'
        ? ` --sandbox workspace --sandbox-network ${opts.sandboxNetwork ?? 'full'} --sandbox-root ${quotePosixSingle(root)}`
        : ' --sandbox none'
    const base =
      `curl -fsSL ${quotePosixSingle(`${hub}/install.sh`)} | bash -s -- ` +
      `--mode node --hub ${quotePosixSingle(hub)} --pair-code ${quotePosixSingle(code)} ` +
      `--transport ${opts.transport}${sandboxArgs}`
    if (!opts.includeCfAccessPlaceholders) return base
    return (
      `(export CF_ACCESS_CLIENT_ID='<client-id>' CF_ACCESS_CLIENT_SECRET='<client-secret>'; ` +
      `printf 'header = "CF-Access-Client-Id: %s"\\nheader = "CF-Access-Client-Secret: %s"\\n' "$CF_ACCESS_CLIENT_ID" "$CF_ACCESS_CLIENT_SECRET" | ` +
      `curl -fsSL -K - ${quotePosixSingle(`${hub}/install.sh`)} | bash -s -- ` +
      `--mode node --hub ${quotePosixSingle(hub)} --pair-code ${quotePosixSingle(code)} ` +
      `--transport ${opts.transport}${sandboxArgs})`
    )
  }

  const winSandboxArgs =
    opts.sandboxChoice === 'workspace'
      ? ` -Sandbox workspace -SandboxNetwork full -SandboxRoot ${quotePowerShellSingle(root)}`
      : ' -Sandbox none'
  const runInstaller =
    `powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\\morehelm-install.ps1" ` +
    `-Mode node -Hub ${quotePowerShellSingle(hub)} -PairCode ${quotePowerShellSingle(code)} ` +
    `-Transport ${opts.transport}${winSandboxArgs}`
  if (!opts.includeCfAccessPlaceholders) {
    return `irm ${quotePowerShellSingle(`${hub}/install.ps1`)} -OutFile "$env:TEMP\\morehelm-install.ps1"; ${runInstaller}`
  }
  return (
    `try { $env:CF_ACCESS_CLIENT_ID = '<client-id>'; $env:CF_ACCESS_CLIENT_SECRET = '<client-secret>'; ` +
    `irm ${quotePowerShellSingle(`${hub}/install.ps1`)} ` +
    `-Headers @{ 'CF-Access-Client-Id' = $env:CF_ACCESS_CLIENT_ID; 'CF-Access-Client-Secret' = $env:CF_ACCESS_CLIENT_SECRET } ` +
    `-OutFile "$env:TEMP\\morehelm-install.ps1"; ${runInstaller} ` +
    `} finally { Remove-Item Env:CF_ACCESS_CLIENT_ID, Env:CF_ACCESS_CLIENT_SECRET -ErrorAction SilentlyContinue }`
  )
}

export interface BuildTunnelCredentialsCommandOptions {
  os: NodeInstallOs
  hubUrl: string
  deviceId: string
  tunnelToken: string
  includeCfAccessPlaceholders?: boolean
}

export function buildTunnelCredentialsCommand(opts: BuildTunnelCredentialsCommandOptions): string {
  const hub = normalizeHubUrl(opts.hubUrl)
  const deviceId = stripLineBreaks(opts.deviceId)
  const token = stripLineBreaks(opts.tunnelToken)
  if (!hub || !deviceId || !token) return ''

  if (opts.os === 'unix') {
    const args =
      `--mode node --hub ${quotePosixSingle(hub)} --transport tunnel ` +
      `--device-id ${quotePosixSingle(deviceId)}`
    if (!opts.includeCfAccessPlaceholders) {
      return (
        `(export MOREHELM_TUNNEL_TOKEN=${quotePosixSingle(token)}; ` +
        `curl -fsSL ${quotePosixSingle(`${hub}/install.sh`)} | bash -s -- ${args})`
      )
    }
    return (
      `(export MOREHELM_TUNNEL_TOKEN=${quotePosixSingle(token)} CF_ACCESS_CLIENT_ID='<client-id>' CF_ACCESS_CLIENT_SECRET='<client-secret>'; ` +
      `printf 'header = "CF-Access-Client-Id: %s"\\nheader = "CF-Access-Client-Secret: %s"\\n' "$CF_ACCESS_CLIENT_ID" "$CF_ACCESS_CLIENT_SECRET" | ` +
      `curl -fsSL -K - ${quotePosixSingle(`${hub}/install.sh`)} | bash -s -- ${args})`
    )
  }

  const runInstaller =
    `powershell -NoProfile -ExecutionPolicy Bypass -File "$env:TEMP\\morehelm-install.ps1" ` +
    `-Mode node -Hub ${quotePowerShellSingle(hub)} -Transport tunnel ` +
    `-DeviceId ${quotePowerShellSingle(deviceId)}`
  if (!opts.includeCfAccessPlaceholders) {
    return (
      `try { $env:MOREHELM_TUNNEL_TOKEN = ${quotePowerShellSingle(token)}; ` +
      `irm ${quotePowerShellSingle(`${hub}/install.ps1`)} -OutFile "$env:TEMP\\morehelm-install.ps1"; ${runInstaller} ` +
      `} finally { Remove-Item Env:MOREHELM_TUNNEL_TOKEN -ErrorAction SilentlyContinue }`
    )
  }
  return (
    `try { $env:MOREHELM_TUNNEL_TOKEN = ${quotePowerShellSingle(token)}; ` +
    `$env:CF_ACCESS_CLIENT_ID = '<client-id>'; $env:CF_ACCESS_CLIENT_SECRET = '<client-secret>'; ` +
    `irm ${quotePowerShellSingle(`${hub}/install.ps1`)} ` +
    `-Headers @{ 'CF-Access-Client-Id' = $env:CF_ACCESS_CLIENT_ID; 'CF-Access-Client-Secret' = $env:CF_ACCESS_CLIENT_SECRET } ` +
    `-OutFile "$env:TEMP\\morehelm-install.ps1"; ${runInstaller} ` +
    `} finally { Remove-Item Env:MOREHELM_TUNNEL_TOKEN, Env:CF_ACCESS_CLIENT_ID, Env:CF_ACCESS_CLIENT_SECRET -ErrorAction SilentlyContinue }`
  )
}
