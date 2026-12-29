/** One way to run git in a chat's folder, whether it is on this host or on an Open Terminal device. */
import type { DeviceAccessRow } from '../device-access.js'
import { BadRequestError, ForbiddenError } from '../tenancy.js'
import { runLocalRepoGit } from './git-local.js'
import { isLocalExecutionAllowed, LOCAL_EXECUTION_DISABLED } from './local.js'
import { parseOpenTerminalConfig, runOpenTerminalCommand } from './open-terminal.js'

export interface GitRun {
  stdout: string
  stderr: string
  exitCode: number | null
}

/**
 * `write` lets hooks run, as a commit does; without it planted repo config can't run code.
 * `network` permits git's configured network credentials (e.g. `git pull` / `git push`).
 */
export type DeviceGit = (
  args: string[],
  options?: { write?: boolean; network?: boolean },
) => Promise<GitRun>

const WAIT_SECONDS = 30

export function deviceGit(device: DeviceAccessRow, path: string | undefined, instanceAdmin: boolean): DeviceGit {
  if (device.kind === 'local') {
    if (!isLocalExecutionAllowed({ instanceAdmin })) throw new ForbiddenError(LOCAL_EXECUTION_DISABLED)
    if (!path) throw new BadRequestError('path is required for git on a local device')
    return (args, options) =>
      runLocalRepoGit(path, args, options?.network ? 'network' : options?.write ? 'local' : 'read')
  }
  const config = device.kind === 'open-terminal' ? parseOpenTerminalConfig(device.config_json) : null
  if (!config) throw new BadRequestError('git needs a local or open-terminal device')
  return async (args, options) => {
    // Every value travels as an environment variable, so none of it is part of the command.
    // shortcut: POSIX shell quoting, so a Windows device fails here.
    const env = Object.fromEntries(args.map((arg, i) => [`MH_A${i}`, arg]))
    const quiet = options?.write || options?.network ? '' : ' -c core.fsmonitor=false -c core.hooksPath=/dev/null -c diff.external='
    const command = `git --no-pager -c color.ui=false${quiet} -C "$MH_ROOT" ${args.map((_, i) => `"$MH_A${i}"`).join(' ')}`
    const run = await runOpenTerminalCommand(config, command, { ...env, MH_ROOT: path ?? '.' }, WAIT_SECONDS)
    const output = run.output.replace(/\r\n/g, '\n')
    return { stdout: output, stderr: output, exitCode: run.running ? null : run.exitCode }
  }
}
