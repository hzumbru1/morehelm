/**
 * Cross-platform localhost dev-server port discovery and safe stop helpers (Wave 5A).
 *
 * Surfaces listening localhost dev servers (e.g. Vite 5173, Next/React 3000,
 * FastAPI/uvicorn 8000) associated with workspace sessions on local and
 * Open Terminal devices, and provides a safe-stop helper that strictly verifies
 * PID, process name, listening port, optional workspace root, and process group
 * so it NEVER terminates the hub, its supervisor, a shell, or an AI agent/runtime.
 */
import { trimEndChars } from '@morehelm/shared'
import { execFile } from 'node:child_process'
import { readlink } from 'node:fs/promises'
import { basename, posix, win32 } from 'node:path'
import { promisify } from 'node:util'
import { runOpenTerminalCommand, type OpenTerminalConfig } from '../device/open-terminal.js'
import { BadRequestError, ForbiddenError, NotFoundError } from '../tenancy.js'

const execFileAsync = promisify(execFile)
const SCAN_TIMEOUT_MS = 4_000
const MIN_DEV_PORT = 1024
const MAX_DEV_PORT = 65535

export interface PortCommandResult {
  code: number
  stdout: string
  stderr: string
}

export type PortCommandRunner = (
  command: string,
  args: readonly string[],
) => Promise<PortCommandResult>

export type ProcessKillFn = (pid: number, signal: NodeJS.Signals) => void

export type OpenTerminalCommandFn = (
  config: OpenTerminalConfig,
  command: string,
  env: Record<string, string>,
  waitSeconds: number,
) => Promise<{ output: string; exitCode: number | null; running: boolean }>

export interface DiscoveredDevPort {
  port: number
  pid: number
  command: string
  address: string
  url: string
  cwd: string | null
  stoppable: boolean
}

export interface StopDevServerResult {
  ok: true
  pid: number
  port: number
  command: string
  signaledProcessGroup: boolean
}

export interface PortScannerOptions {
  platform?: NodeJS.Platform
  currentPid?: number
  parentPid?: number
  runner?: PortCommandRunner
  killFn?: ProcessKillFn
  readLinuxCwd?: (pid: number) => Promise<string | null>
}

/**
 * Processes that must NEVER be terminated by the preview safe-stop endpoint.
 * Includes interactive shells, terminal multiplexers, AI coding agents,
 * MoreHelm/Open Terminal infrastructure, SSH/Tailscale, containers, and DBs.
 */
const PROTECTED_PROCESS_NAMES = new Set([
  // Shells & multiplexers
  'sh',
  'bash',
  'zsh',
  'fish',
  'dash',
  'ash',
  'csh',
  'tcsh',
  'ksh',
  'nu',
  'elvish',
  'cmd',
  'powershell',
  'pwsh',
  'conhost',
  'windowsterminal',
  'tmux',
  'screen',
  'login',
  // AI agents & MoreHelm / Open Terminal runtimes
  'opencode',
  'claude',
  'codex',
  'gemini',
  'aider',
  'cursor-agent',
  'open-terminal',
  'open_terminal',
  'open-terminal-server',
  'openchamber',
  'morehelm',
  'tauri',
  // System / networking / container / DB daemons
  'init',
  'systemd',
  'launchd',
  'sshd',
  'tailscaled',
  'tailscale',
  'dockerd',
  'containerd',
  'podman',
  'postgres',
  'postmaster',
  'mysqld',
  'mariadbd',
  'mongod',
  'redis-server',
  'valkey-server',
  'caddy',
  'nginx',
  'haproxy',
  'envoy',
  'cloudflared',
])

const LOOPBACK_AND_WILDCARD_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
  '0.0.0.0',
  '::',
  '[::]',
  '*',
])

const defaultRunner: PortCommandRunner = async (command, args) => {
  try {
    const { stdout, stderr } = await execFileAsync(command, [...args], {
      timeout: SCAN_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    })
    return { code: 0, stdout, stderr }
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string }
    return {
      code: typeof e.code === 'number' ? e.code : 127,
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : '',
    }
  }
}

const defaultKillFn: ProcessKillFn = (pid, signal) => {
  process.kill(pid, signal)
}

const defaultReadLinuxCwd = async (pid: number): Promise<string | null> => {
  try {
    return await readlink(`/proc/${pid}/cwd`)
  } catch {
    return null
  }
}

/** Normalize a process command string to its lowercase executable stem without `.exe`. */
export function normalizeProcessName(rawCommand: string): string {
  const firstToken = rawCommand.trim().split(/\s+/)[0] ?? ''
  const base = basename(firstToken.replace(/\\/g, '/')).toLowerCase()
  return base.endsWith('.exe') ? base.slice(0, -4) : base
}

/** Returns true when `(pid, command)` is eligible to be stopped safely. */
export function isSafeProcessToStop(
  pid: number,
  command: string,
  opts: { currentPid?: number; parentPid?: number } = {},
): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false
  const currentPid = opts.currentPid ?? process.pid
  const parentPid = opts.parentPid ?? process.ppid
  if (pid === currentPid || (parentPid > 1 && pid === parentPid)) return false
  const stem = normalizeProcessName(command)
  if (!stem) return false
  if (PROTECTED_PROCESS_NAMES.has(stem)) return false
  return true
}

/** Throws `BadRequestError` or `ForbiddenError` if `(pid, command)` must not be stopped. */
export function assertSafeProcessToStop(
  pid: number,
  command: string,
  opts: { currentPid?: number; parentPid?: number } = {},
): void {
  if (!Number.isInteger(pid) || pid <= 1) {
    throw new BadRequestError('pid must be a positive integer greater than 1')
  }
  const currentPid = opts.currentPid ?? process.pid
  const parentPid = opts.parentPid ?? process.ppid
  if (pid === currentPid || (parentPid > 1 && pid === parentPid)) {
    throw new ForbiddenError('refusing to stop the hub or its parent supervisor process')
  }
  const stem = normalizeProcessName(command)
  if (!stem || PROTECTED_PROCESS_NAMES.has(stem)) {
    throw new ForbiddenError(`refusing to stop protected process "${command || 'unknown'}"`)
  }
}

function parseHostPort(endpoint: string): { host: string; port: number } | null {
  const trimmed = endpoint.trim()
  if (!trimmed) return null
  let host: string
  let portRaw: string
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']:')
    if (close < 0) return null
    host = trimmed.slice(0, close + 1).toLowerCase()
    portRaw = trimmed.slice(close + 2)
  } else {
    const lastColon = trimmed.lastIndexOf(':')
    if (lastColon < 0) return null
    host = trimmed.slice(0, lastColon).toLowerCase()
    portRaw = trimmed.slice(lastColon + 1)
  }
  const port = Number.parseInt(portRaw, 10)
  if (!Number.isInteger(port) || port < MIN_DEV_PORT || port > MAX_DEV_PORT) return null
  if (!LOOPBACK_AND_WILDCARD_HOSTS.has(host)) return null
  return { host, port }
}

function trimTrailingSeparators(value: string, minLength: number): string {
  let end = value.length
  while (end > minLength) {
    const ch = value[end - 1]
    if (ch === '/' || ch === '\\') end -= 1
    else break
  }
  return end === value.length ? value : value.slice(0, end)
}

function normalizeDisplayPath(p: string): string {
  const trimmed = p.trim()
  if (!trimmed) return ''
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    return trimTrailingSeparators(win32.normalize(trimmed), 3).toLowerCase()
  }
  const norm = posix.normalize(trimmed.replace(/\\/g, '/'))
  return norm.length > 1 ? trimEndChars(norm, '/') || '/' : norm
}

function isPathInsideWorkspace(candidateCwd: string, workspacePath: string): boolean {
  const cand = normalizeDisplayPath(candidateCwd)
  const root = normalizeDisplayPath(workspacePath)
  if (!cand || !root) return false
  if (cand === root) return true
  const sep = /^[a-z]:\\/i.test(root) ? '\\' : '/'
  return cand.startsWith(root.endsWith(sep) ? root : root + sep)
}

function finalizePorts(
  entries: Array<{ port: number; pid: number; command: string }>,
  opts: { currentPid?: number; parentPid?: number },
): DiscoveredDevPort[] {
  const currentPid = opts.currentPid ?? process.pid
  const seen = new Map<string, DiscoveredDevPort>()
  for (const entry of entries) {
    if (!Number.isInteger(entry.pid) || entry.pid <= 1) continue
    if (entry.pid === currentPid) continue
    const key = `${entry.pid}:${entry.port}`
    if (seen.has(key)) continue
    seen.set(key, {
      port: entry.port,
      pid: entry.pid,
      command: entry.command,
      address: '127.0.0.1',
      url: `http://127.0.0.1:${entry.port}`,
      cwd: null,
      stoppable: isSafeProcessToStop(entry.pid, entry.command, opts),
    })
  }
  return [...seen.values()].sort((a, b) => a.port - b.port || a.pid - b.pid)
}

/** Parse `lsof -nP -iTCP -sTCP:LISTEN -F pcn` output (macOS & Linux). */
export function parseLsofListeningPorts(
  stdout: string,
  opts: { currentPid?: number; parentPid?: number } = {},
): DiscoveredDevPort[] {
  const raw: Array<{ port: number; pid: number; command: string }> = []
  let currentPid = 0
  let currentCmd = ''

  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue
    const tag = line[0]
    const value = line.slice(1).trim()
    if (tag === 'p') {
      currentPid = Number.parseInt(value, 10)
      currentCmd = ''
    } else if (tag === 'c') {
      currentCmd = value
    } else if (tag === 'n' && currentPid > 0) {
      const parsed = parseHostPort(value)
      if (parsed) {
        raw.push({ port: parsed.port, pid: currentPid, command: currentCmd || 'unknown' })
      }
    }
  }
  return finalizePorts(raw, opts)
}

/** Parse `lsof -a -d cwd -Fn -p <pids>` output into a `pid -> cwd` map. */
export function parseLsofCwds(stdout: string): Map<number, string> {
  const map = new Map<number, string>()
  let pid = 0
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue
    const tag = line[0]
    const value = line.slice(1).trim()
    if (tag === 'p') {
      pid = Number.parseInt(value, 10)
    } else if (tag === 'n' && pid > 0 && value) {
      map.set(pid, value)
    }
  }
  return map
}

/** Parse Linux `ss -tlnpH` output. */
export function parseSsListeningPorts(
  stdout: string,
  opts: { currentPid?: number; parentPid?: number } = {},
): DiscoveredDevPort[] {
  const raw: Array<{ port: number; pid: number; command: string }> = []
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const cols = trimmed.split(/\s+/)
    // Typical ss -tlnpH columns: State Recv-Q Send-Q LocalAddress:Port PeerAddress:Port Process
    if (cols.length < 5) continue
    const state = cols[0]!.toUpperCase()
    if (state !== 'LISTEN') continue
    const localAddr = cols[3]!
    const parsed = parseHostPort(localAddr)
    if (!parsed) continue
    const procCol = cols.slice(5).join(' ')
    const match = /\("([^"]+)",pid=(\d+)/.exec(procCol)
    if (!match) continue
    const command = match[1]!
    const pid = Number.parseInt(match[2]!, 10)
    raw.push({ port: parsed.port, pid, command })
  }
  return finalizePorts(raw, opts)
}

/** Parse Windows `netstat -ano -p TCP` + `tasklist /FO CSV /NH` output. */
export function parseWindowsNetstatPorts(
  netstatOut: string,
  tasklistOut: string,
  opts: { currentPid?: number; parentPid?: number } = {},
): DiscoveredDevPort[] {
  const pidToImage = new Map<number, string>()
  for (const line of tasklistOut.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const match = /^"([^"]+)","(\d+)"/.exec(trimmed)
    if (match) {
      pidToImage.set(Number.parseInt(match[2]!, 10), match[1]!)
    }
  }

  const raw: Array<{ port: number; pid: number; command: string }> = []
  for (const line of netstatOut.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('TCP')) continue
    const cols = trimmed.split(/\s+/)
    if (cols.length < 5) continue
    if (cols[3]!.toUpperCase() !== 'LISTENING') continue
    const parsed = parseHostPort(cols[1]!)
    if (!parsed) continue
    const pid = Number.parseInt(cols[4]!, 10)
    if (!Number.isInteger(pid) || pid <= 1) continue
    raw.push({
      port: parsed.port,
      pid,
      command: pidToImage.get(pid) ?? 'unknown',
    })
  }
  return finalizePorts(raw, opts)
}

async function attachLocalCwds(
  ports: DiscoveredDevPort[],
  platform: NodeJS.Platform,
  runner: PortCommandRunner,
  readLinuxCwd: (pid: number) => Promise<string | null>,
): Promise<void> {
  if (ports.length === 0 || platform === 'win32') return
  const uniquePids = [...new Set(ports.map((p) => p.pid))]

  if (platform === 'linux') {
    await Promise.all(
      uniquePids.map(async (pid) => {
        const cwd = await readLinuxCwd(pid)
        if (!cwd) return
        for (const item of ports) {
          if (item.pid === pid) item.cwd = cwd
        }
      }),
    )
    return
  }

  // macOS: single batched `lsof` lookup for all discovered PIDs
  const cwdRes = await runner('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', uniquePids.join(',')])
  if (cwdRes.code === 0 && cwdRes.stdout) {
    const cwds = parseLsofCwds(cwdRes.stdout)
    for (const item of ports) {
      const cwd = cwds.get(item.pid)
      if (cwd) item.cwd = cwd
    }
  }
}

/** Discover listening localhost dev-server ports on the hub host. */
export async function discoverLocalDevPorts(
  input: PortScannerOptions & { workspacePath?: string | null } = {},
): Promise<DiscoveredDevPort[]> {
  const platform = input.platform ?? process.platform
  const runner = input.runner ?? defaultRunner
  const readLinuxCwd = input.readLinuxCwd ?? defaultReadLinuxCwd
  const pidOpts = {
    currentPid: input.currentPid ?? process.pid,
    parentPid: input.parentPid ?? process.ppid,
  }

  let ports: DiscoveredDevPort[] = []

  if (platform === 'win32') {
    const [netstatRes, tasklistRes] = await Promise.all([
      runner('netstat', ['-ano', '-p', 'TCP']),
      runner('tasklist', ['/FO', 'CSV', '/NH']),
    ])
    if (netstatRes.code === 0) {
      ports = parseWindowsNetstatPorts(netstatRes.stdout, tasklistRes.stdout, pidOpts)
    }
  } else if (platform === 'linux') {
    const ssRes = await runner('ss', ['-tlnpH'])
    if (ssRes.code === 0 && ssRes.stdout.trim()) {
      ports = parseSsListeningPorts(ssRes.stdout, pidOpts)
    } else {
      const lsofRes = await runner('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'])
      if (lsofRes.code === 0) {
        ports = parseLsofListeningPorts(lsofRes.stdout, pidOpts)
      }
    }
  } else {
    const lsofRes = await runner('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'])
    if (lsofRes.code === 0) {
      ports = parseLsofListeningPorts(lsofRes.stdout, pidOpts)
    }
  }

  await attachLocalCwds(ports, platform, runner, readLinuxCwd)

  const workspacePath = input.workspacePath?.trim()
  if (workspacePath) {
    // Keep processes associated with the requested workspace (or whose cwd could
    // not be determined on platforms without cwd inspection, e.g. Windows).
    const hasAnyCwd = ports.some((p) => p.cwd !== null)
    if (hasAnyCwd) {
      ports = ports.filter((p) => p.cwd !== null && isPathInsideWorkspace(p.cwd, workspacePath))
    }
  }

  return ports
}

async function readPosixPgid(pid: number, runner: PortCommandRunner): Promise<number | null> {
  const res = await runner('ps', ['-o', 'pgid=', '-p', String(pid)])
  if (res.code !== 0) return null
  const parsed = Number.parseInt(res.stdout.trim(), 10)
  return Number.isInteger(parsed) && parsed > 1 ? parsed : null
}

/**
 * Safely stop a discovered local dev server after re-verifying its listening
 * port, process name, workspace containment, and process group.
 */
export async function stopLocalDevServer(
  input: PortScannerOptions & {
    pid: number
    port: number
    workspacePath?: string | null
  },
): Promise<StopDevServerResult> {
  const platform = input.platform ?? process.platform
  const runner = input.runner ?? defaultRunner
  const killFn = input.killFn ?? defaultKillFn
  const currentPid = input.currentPid ?? process.pid
  const parentPid = input.parentPid ?? process.ppid

  if (!Number.isInteger(input.pid) || input.pid <= 1) {
    throw new BadRequestError('pid must be a positive integer greater than 1')
  }
  if (!Number.isInteger(input.port) || input.port < MIN_DEV_PORT || input.port > MAX_DEV_PORT) {
    throw new BadRequestError(`port must be between ${MIN_DEV_PORT} and ${MAX_DEV_PORT}`)
  }

  // Re-discover all active listeners first so we verify the live process and port.
  const allListeners = await discoverLocalDevPorts({
    platform,
    currentPid,
    parentPid,
    runner,
    readLinuxCwd: input.readLinuxCwd,
  })
  const match = allListeners.find((entry) => entry.pid === input.pid && entry.port === input.port)
  if (!match) {
    throw new NotFoundError(`no active localhost dev server found for pid ${input.pid} on port ${input.port}`)
  }

  assertSafeProcessToStop(match.pid, match.command, { currentPid, parentPid })

  const workspacePath = input.workspacePath?.trim()
  if (workspacePath && match.cwd && !isPathInsideWorkspace(match.cwd, workspacePath)) {
    throw new ForbiddenError('refusing to stop a process outside the requested workspace directory')
  }

  if (platform === 'win32') {
    killFn(match.pid, 'SIGTERM')
    return {
      ok: true,
      pid: match.pid,
      port: match.port,
      command: match.command,
      signaledProcessGroup: false,
    }
  }

  // On POSIX, only signal the process group (`-pgid`) when the target process is
  // its own process group leader AND does NOT share the hub's process group.
  const [hubPgid, targetPgid] = await Promise.all([
    readPosixPgid(currentPid, runner),
    readPosixPgid(match.pid, runner),
  ])
  const safeProcessGroup =
    targetPgid !== null &&
    targetPgid === match.pid &&
    targetPgid !== hubPgid &&
    targetPgid !== parentPid

  if (safeProcessGroup) {
    killFn(-targetPgid, 'SIGTERM')
  } else {
    killFn(match.pid, 'SIGTERM')
  }

  return {
    ok: true,
    pid: match.pid,
    port: match.port,
    command: match.command,
    signaledProcessGroup: safeProcessGroup,
  }
}

async function lookupOpenTerminalCwds(
  config: OpenTerminalConfig,
  pids: number[],
  runCommand: OpenTerminalCommandFn,
): Promise<Map<number, string>> {
  const uniquePids = [...new Set(pids)].filter((p) => Number.isInteger(p) && p > 1)
  if (uniquePids.length === 0) return new Map()

  const pidList = uniquePids.join(',')
  const cwdScript =
    'if command -v lsof >/dev/null 2>&1; then lsof -a -d cwd -Fn -p "$MH_PIDS" 2>/dev/null || true; ' +
    'else for p in $(printf "%s" "$MH_PIDS" | tr "," " "); do ' +
    'd=$(readlink -f "/proc/$p/cwd" 2>/dev/null || true); ' +
    'if [ -n "$d" ]; then printf "p%s\\nn%s\\n" "$p" "$d"; fi; done; fi'
  const cwdRes = await runCommand(config, cwdScript, { MH_PIDS: pidList }, 5)
  return parseLsofCwds(cwdRes.output.replace(/\r?\n/g, '\n'))
}

/** Discover listening localhost dev-server ports on an Open Terminal device. */
export async function discoverOpenTerminalDevPorts(
  config: OpenTerminalConfig,
  opts: { workspacePath?: string | null; runCommand?: OpenTerminalCommandFn } = {},
): Promise<DiscoveredDevPort[]> {
  const runCommand = opts.runCommand ?? runOpenTerminalCommand
  // Single read-only command: prefer lsof -F pcn, fall back to ss -tlnpH.
  const script =
    'if command -v lsof >/dev/null 2>&1; then printf "__LSOF__\\n"; lsof -nP -iTCP -sTCP:LISTEN -F pcn 2>/dev/null || true; ' +
    'elif command -v ss >/dev/null 2>&1; then printf "__SS__\\n"; ss -tlnpH 2>/dev/null || true; fi'
  const res = await runCommand(config, script, {}, 10)
  const out = res.output.replace(/\r\n/g, '\n')

  let ports: DiscoveredDevPort[] = []
  if (out.includes('__LSOF__\n')) {
    const body = out.slice(out.indexOf('__LSOF__\n') + '__LSOF__\n'.length)
    ports = parseLsofListeningPorts(body, { currentPid: -1, parentPid: -1 })
  } else if (out.includes('__SS__\n')) {
    const body = out.slice(out.indexOf('__SS__\n') + '__SS__\n'.length)
    ports = parseSsListeningPorts(body, { currentPid: -1, parentPid: -1 })
  }

  const workspacePath = opts.workspacePath?.trim()
  if (workspacePath && ports.length > 0) {
    const cwds = await lookupOpenTerminalCwds(
      config,
      ports.map((p) => p.pid),
      runCommand,
    )
    for (const item of ports) {
      const cwd = cwds.get(item.pid)
      if (cwd) item.cwd = cwd
    }
    if (ports.some((p) => p.cwd !== null)) {
      ports = ports.filter((p) => p.cwd !== null && isPathInsideWorkspace(p.cwd, workspacePath))
    }
  }

  return ports
}

/** Safely stop a discovered dev server on an Open Terminal device. */
export async function stopOpenTerminalDevServer(
  config: OpenTerminalConfig,
  input: {
    pid: number
    port: number
    workspacePath?: string | null
    runCommand?: OpenTerminalCommandFn
  },
): Promise<StopDevServerResult> {
  const runCommand = input.runCommand ?? runOpenTerminalCommand
  if (!Number.isInteger(input.pid) || input.pid <= 1) {
    throw new BadRequestError('pid must be a positive integer greater than 1')
  }
  if (!Number.isInteger(input.port) || input.port < MIN_DEV_PORT || input.port > MAX_DEV_PORT) {
    throw new BadRequestError(`port must be between ${MIN_DEV_PORT} and ${MAX_DEV_PORT}`)
  }

  const allListeners = await discoverOpenTerminalDevPorts(config, { runCommand })
  const match = allListeners.find((entry) => entry.pid === input.pid && entry.port === input.port)
  if (!match) {
    throw new NotFoundError(`no active localhost dev server found for pid ${input.pid} on port ${input.port}`)
  }

  assertSafeProcessToStop(match.pid, match.command, { currentPid: -1, parentPid: -1 })

  const workspacePath = input.workspacePath?.trim()
  if (workspacePath) {
    const cwds = await lookupOpenTerminalCwds(config, [match.pid], runCommand)
    const remoteCwd = cwds.get(match.pid) ?? match.cwd
    if (remoteCwd && !isPathInsideWorkspace(remoteCwd, workspacePath)) {
      throw new ForbiddenError('refusing to stop a process outside the requested workspace directory')
    }
  }

  const pidStr = String(match.pid)
  if (!/^[1-9]\d{0,9}$/.test(pidStr)) {
    throw new BadRequestError('invalid pid')
  }

  // Refuse on the remote device too if the PID somehow matches the shell or its parent (Open Terminal).
  const killScript =
    'if [ "$MH_PID" = "$$" ] || [ "$MH_PID" = "$PPID" ]; then exit 43; fi; ' +
    'kill -TERM "$MH_PID"'
  const run = await runCommand(config, killScript, { MH_PID: pidStr }, 10)
  if (run.exitCode === 43) {
    throw new ForbiddenError('refusing to stop the remote terminal or shell process')
  }
  if (run.exitCode !== 0) {
    throw new BadRequestError(run.output.trim() || `could not stop pid ${match.pid}`)
  }

  return {
    ok: true,
    pid: match.pid,
    port: match.port,
    command: match.command,
    signaledProcessGroup: false,
  }
}
