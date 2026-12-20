/**
 * Local PTY backend for a `local` device (node-pty).
 *
 * SECURITY: this is a shell as the hub's OS account, not a tenant sandbox. It
 * is therefore disabled by default in production and for normal multiuser
 * deployments. A trusted single-user hub may opt in with the process
 * environment `OVERSEEKER_ALLOW_LOCAL_TERMINAL=1`. Prefer registering the
 * machine as a remote Open Terminal device instead of enabling this escape
 * hatch. The route checks this flag before upgrade and this module checks it
 * again before spawning, so hiding a UI control is not the security boundary.
 *
 * An enabled shell receives only a small environment allowlist, never the
 * hub's database/OIDC/instance secrets, and starts in OVERSEEKER_WORKSPACE_ROOT
 * or the OS home directory rather than the source checkout.
 *
 * Cross-platform shell default (docs/cross-platform.md):
 *   - POSIX (macOS/Linux): `$SHELL`, falling back to `/bin/zsh`;
 *   - Windows: `%ComSpec%` (usually `cmd.exe`), falling back to
 *     `powershell.exe`. PowerShell gets `-NoLogo` so the first prompt is clean;
 *     `cmd.exe` needs no arguments. node-pty drives ConPTY on Windows 10+.
 */
import { homedir } from 'node:os'
import { spawn } from 'node-pty'
import type { TerminalHandle } from './open-terminal.js'
import { isLocalTerminalEnabled } from './local-execution.js'

export {
  ALLOW_LOCAL_TERMINAL_ENV,
  LOCAL_EXECUTION_DISABLED,
  TEST_ALLOW_LOCAL_EXECUTION_ENV,
  isLocalExecutionAllowed,
  isLocalTerminalEnabled,
} from './local-execution.js'

export const TERMINAL_NAME = 'xterm-256color'
export const DEFAULT_TERMINAL_COLS = 80
export const DEFAULT_TERMINAL_ROWS = 24
/** POSIX fallback when `$SHELL` is unset (spec default). */
export const DEFAULT_POSIX_SHELL = '/bin/zsh'
/** Windows fallback when `%ComSpec%` is unset. */
export const DEFAULT_WINDOWS_SHELL = 'powershell.exe'
export const WORKSPACE_ROOT_ENV = 'OVERSEEKER_WORKSPACE_ROOT'
export const LOCAL_TERMINAL_DISABLED =
  'local terminal is disabled; set OVERSEEKER_ALLOW_LOCAL_TERMINAL=1 only on a trusted single-user hub, or register an Open Terminal device'

/** Non-secret values a shell needs; all other parent variables are dropped. */
const LOCAL_ENV_KEYS = ['PATH', 'HOME', 'SHELL', 'LANG', 'TERM'] as const
/** OS/shell locations needed by the equivalent Windows environment. */
const WINDOWS_LOCAL_ENV_KEYS = [
  'ComSpec',
  'COMSPEC',
  'SystemRoot',
  'SYSTEMROOT',
  'USERPROFILE',
] as const

export interface LocalTerminalOptions {
  /** Shell binary; defaults to the platform default (see defaultShell). */
  shell?: string
  /** Shell arguments; defaults to the platform default (see defaultShellArgs). */
  shellArgs?: string[]
  /** Working directory; defaults to OVERSEEKER_WORKSPACE_ROOT or the OS home. */
  cwd?: string
  /**
   * Explicit safe overrides for the allowlisted shell variables only. Secret
   * names and arbitrary process environment entries are always ignored.
   */
  env?: NodeJS.ProcessEnv
  cols?: number
  rows?: number
}

/** Configured `OVERSEEKER_WORKSPACE_ROOT` path, or null when unset. */
export function configuredWorkspaceRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[WORKSPACE_ROOT_ENV]?.trim()
  return raw ? raw : null
}

/** Throw the same explicit error used by direct callers and route tests. */
export function assertLocalTerminalEnabled(env: NodeJS.ProcessEnv = process.env): void {
  if (!isLocalTerminalEnabled(env)) throw new Error(LOCAL_TERMINAL_DISABLED)
}

/**
 * Build the complete child environment from an allowlist. `overrides` can
 * change those same safe values but cannot add credentials such as
 * DATABASE_URL, INSTANCE_SECRET_KEY, OIDC secrets, or provider API keys.
 */
export function buildLocalTerminalEnv(
  source: NodeJS.ProcessEnv = process.env,
  overrides: NodeJS.ProcessEnv = {},
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  const keys: readonly string[] =
    platform === 'win32' ? [...LOCAL_ENV_KEYS, ...WINDOWS_LOCAL_ENV_KEYS] : LOCAL_ENV_KEYS
  for (const key of keys) {
    const value = overrides[key] ?? source[key]
    if (typeof value === 'string' && value.length > 0) env[key] = value
  }
  // A valid HOME and TERM make shells and terminal applications useful even
  // when the hub service manager supplied a sparse parent environment.
  if (!env.HOME) env.HOME = homedir()
  if (!env.TERM) env.TERM = TERMINAL_NAME
  return env
}

/** Resolve the safe default cwd without ever falling back to process.cwd(). */
export function localTerminalCwd(env: NodeJS.ProcessEnv = process.env): string {
  return env[WORKSPACE_ROOT_ENV]?.trim() || homedir()
}

/**
 * The shell to spawn when the caller does not pass one.
 *
 * POSIX: `$SHELL` (the login shell) then `/bin/zsh` (spec default).
 * Windows: `%ComSpec%` then `powershell.exe` — a Windows host has no `$SHELL`
 * and no `/bin/zsh`, so the POSIX default would make every local terminal fail.
 */
export function defaultShell(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') return env.ComSpec || env.COMSPEC || DEFAULT_WINDOWS_SHELL
  return env.SHELL || DEFAULT_POSIX_SHELL
}

/**
 * Extra arguments for the platform shell.
 *
 * PowerShell prints its banner/logo and takes a moment before prompting;
 * `-NoLogo` keeps the terminal output clean. `cmd.exe` and POSIX shells are
 * interactive with no arguments.
 */
export function defaultShellArgs(
  shell: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== 'win32') return []
  const name = shell.toLowerCase()
  if (name.endsWith('powershell.exe') || name.endsWith('pwsh.exe')) return ['-NoLogo']
  return []
}

/**
 * Spawn the user's shell in a fresh PTY and adapt it to TerminalHandle.
 * Throws if local execution is disabled or the PTY cannot be created.
 */
export function openLocalTerminal(options: LocalTerminalOptions = {}): TerminalHandle {
  // Defense in depth: direct callers cannot bypass the route's default deny.
  assertLocalTerminalEnabled()
  const shell = options.shell ?? defaultShell({ ...process.env, ...options.env })
  const args = options.shellArgs ?? defaultShellArgs(shell)
  const pty = spawn(shell, args, {
    name: TERMINAL_NAME,
    cols: options.cols ?? DEFAULT_TERMINAL_COLS,
    rows: options.rows ?? DEFAULT_TERMINAL_ROWS,
    cwd: options.cwd ?? localTerminalCwd(),
    env: buildLocalTerminalEnv(process.env, options.env),
  })

  const dataListeners = new Set<(data: string) => void>()
  const exitListeners = new Set<(code: number) => void>()
  let exited = false
  let killed = false

  pty.onData((data) => {
    for (const listener of dataListeners) listener(data)
  })
  pty.onExit(({ exitCode }) => {
    if (exited) return
    exited = true
    for (const listener of exitListeners) listener(exitCode)
  })

  return {
    write(data) {
      if (exited) return
      try {
        pty.write(data)
      } catch {
        // The PTY can disappear between the exit event and this write.
      }
    },
    resize(cols, rows) {
      if (exited || killed || !Number.isFinite(cols) || !Number.isFinite(rows)) return
      if (cols < 1 || rows < 1) return
      try {
        pty.resize(Math.floor(cols), Math.floor(rows))
      } catch {
        // Ignore resize races with shell exit.
      }
    },
    kill() {
      if (exited || killed) return
      killed = true
      try {
        pty.kill()
      } catch {
        // Already gone.
      }
    },
    onData(listener) {
      dataListeners.add(listener)
    },
    onExit(listener) {
      exitListeners.add(listener)
    },
  }
}
