/**
 * Keep the hub, and the paired computer a run is on, from sleeping while an
 * agent works. Every hold expires after {@link HOLD_SECONDS} and is renewed
 * while the run is live, so a hub that dies releases it without doing
 * anything. `MOREHELM_KEEP_AWAKE=0` turns it off.
 */
import { spawn } from 'node:child_process'
import {
  killOpenTerminalCommand,
  runOpenTerminalCommand,
  type OpenTerminalConfig,
} from './device/open-terminal.js'

const HOLD_SECONDS = 120
const RENEW_MS = 60_000

type Stop = () => void
/** Start one expiring hold: on the hub (`null`) or on a device. */
export type StartHold = (device: OpenTerminalConfig | null) => Stop
/** Returns the release. `device` is null for a run on the hub. */
export type KeepAwake = (device: OpenTerminalConfig | null) => Stop

// Blocking `sleep` needs a polkit right a service user may not have; `idle` alone does not.
const inhibit = (what: string) =>
  `systemd-inhibit --what=${what} --who=MoreHelm --why='An agent is working' sleep ${HOLD_SECONDS}`
const LINUX = `${inhibit('idle:sleep')} || ${inhibit('idle')}`

// 0x80000001 = ES_CONTINUOUS | ES_SYSTEM_REQUIRED, held for as long as the process lives.
const WINDOWS_ARGS = [
  '-NoProfile',
  '-NonInteractive',
  '-EncodedCommand',
  Buffer.from(
    `$k = Add-Type -PassThru -Namespace MoreHelm -Name Power -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'
$null = $k::SetThreadExecutionState([uint32]'0x80000001')
Start-Sleep ${HOLD_SECONDS}`,
    'utf16le',
  ).toString('base64'),
]

export function localHoldCommand(platform: NodeJS.Platform): [string, string[]] | null {
  if (platform === 'darwin') return ['caffeinate', ['-i', '-t', String(HOLD_SECONDS)]]
  if (platform === 'linux') return ['sh', ['-c', LINUX]]
  if (platform === 'win32') return ['powershell.exe', WINDOWS_ARGS]
  return null
}

/** The hub does not know a device's OS: the POSIX form first, then Windows. */
export function deviceHoldCommands(): string[] {
  return [
    `case "$(uname)" in Darwin) exec caffeinate -i -t ${HOLD_SECONDS} ;; *) ${LINUX} ;; esac`,
    `powershell.exe ${WINDOWS_ARGS.join(' ')}`,
  ]
}

function holdLocal(): Stop {
  const command = localHoldCommand(process.platform)
  if (!command) return () => undefined
  const grouped = process.platform !== 'win32'
  const child = spawn(command[0], command[1], { stdio: 'ignore', detached: grouped })
  child.on('error', () => undefined) // no such tool (a container): nothing to hold
  child.unref()
  return () => {
    if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
    try {
      if (grouped) process.kill(-child.pid)
      else child.kill()
    } catch {
      /* already gone */
    }
  }
}

function holdDevice(config: OpenTerminalConfig): Stop {
  let stopped = false
  let id: string | null = null
  const kill = () => {
    if (id) void killOpenTerminalCommand(config, id).catch(() => undefined)
    id = null
  }
  void (async () => {
    for (const command of deviceHoldCommands()) {
      if (stopped) return
      const state = await runOpenTerminalCommand(config, command, {}, 1)
      if (!state.running) continue
      id = state.id
      if (stopped) kill()
      return
    }
  })().catch(() => undefined) // best effort; a run never fails over this
  return () => {
    stopped = true
    kill()
  }
}

const defaultStart: StartHold = (device) => (device ? holdDevice(device) : holdLocal())

/** One hold per computer however many runs are on it. */
export function createKeepAwake(start: StartHold = defaultStart): KeepAwake {
  const held = new Map<string, { runs: number; stops: Stop[]; timer: NodeJS.Timeout }>()

  function acquire(key: string, device: OpenTerminalConfig | null): Stop {
    let entry = held.get(key)
    if (!entry) {
      const stops = [start(device)]
      const timer = setInterval(() => {
        stops.push(start(device))
        // The one before last has expired by now.
        if (stops.length > 2) stops.shift()
      }, RENEW_MS)
      timer.unref?.()
      entry = { runs: 0, stops, timer }
      held.set(key, entry)
    }
    entry.runs += 1
    let released = false
    return () => {
      if (released) return
      released = true
      if ((entry.runs -= 1) > 0) return
      clearInterval(entry.timer)
      held.delete(key)
      for (const stop of entry.stops) stop()
    }
  }

  return (device) => {
    const releases = [acquire('hub', null)]
    if (device) releases.push(acquire(device.baseUrl, device))
    return () => releases.forEach((release) => release())
  }
}

export const keepAwake: KeepAwake =
  process.env.MOREHELM_KEEP_AWAKE === '0' || process.env.NODE_ENV === 'test'
    ? () => () => undefined
    : createKeepAwake()
