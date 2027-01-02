/**
 * Saved project commands (docs/projects.md). The hub never runs one: it hands
 * the chat's owner the line to type into their own terminal.
 */
import type { ProjectCommand } from '@morehelm/shared'
import { newId } from './db.js'
import { BadRequestError } from './tenancy.js'

const MAX_COMMANDS = 30
const MAX_NAME = 80
const MAX_COMMAND = 2000
// Control, bidi and zero-width characters make shown text differ from run text.
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u

function text(value: unknown, max: number, field: string): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (!trimmed || trimmed.length > max) throw new BadRequestError(`${field} must be 1 to ${max} characters`)
  if (UNSEEN.test(trimmed)) throw new BadRequestError(`${field} must be one line with no hidden characters`)
  return trimmed
}

export function parseCommands(json: string | null): ProjectCommand[] {
  return json ? (JSON.parse(json) as ProjectCommand[]) : []
}

/**
 * The whole list as sent by an editor. `updatedBy` is never taken from the
 * request: it stays with a command's text until someone else changes that text.
 */
export function parseCommandList(value: unknown, previous: ProjectCommand[], userId: string): ProjectCommand[] {
  if (!Array.isArray(value) || value.length > MAX_COMMANDS) {
    throw new BadRequestError(`commands must be a list of at most ${MAX_COMMANDS}`)
  }
  const ids = new Set<string>()
  const list = value.map((item): ProjectCommand => {
    const input = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
    const old = previous.find((c) => c.id === input.id)
    const id = old && !ids.has(old.id) ? old.id : newId()
    ids.add(id)
    const command = text(input.command, MAX_COMMAND, 'command')
    const next: ProjectCommand = {
      id,
      name: text(input.name, MAX_NAME, 'name'),
      command,
      updatedBy: old && old.command === command ? old.updatedBy : userId,
    }
    if (input.previewUrl) {
      const url = URL.parse(text(input.previewUrl, MAX_COMMAND, 'previewUrl'))
      if (!url || !/^https?:$/.test(url.protocol)) throw new BadRequestError('previewUrl must be an http(s) URL')
      next.previewUrl = url.href
    }
    if (input.setup === true) next.setup = true
    return next
  })
  if (list.filter((c) => c.setup).length > 1) {
    throw new BadRequestError('only one command can set up a new worktree')
  }
  return list
}

/**
 * The line to type, built so a failed folder change runs nothing.
 *
 * When `options.isWindows` is true (detected via `detectOpenTerminalIsWindows`),
 * emits PowerShell 5.1-safe chaining (`Set-Location -LiteralPath '...'; if ($?) { ... }`)
 * instead of `&&` (which Windows PowerShell 5.1 rejects). Otherwise keeps `cmd.exe`
 * `pushd` for Windows drive/UNC paths and POSIX `cd` for POSIX paths.
 */
export function terminalInput(
  cwd: string,
  command: string,
  options?: { isWindows?: boolean },
): string {
  if (options?.isWindows) {
    if (/["$`%\r\n\0]/.test(cwd) || UNSEEN.test(cwd)) {
      throw new BadRequestError('the folder path contains characters a command cannot use')
    }
    const folder = `'${cwd.replace(/'/g, "''")}'`
    // A `#` comment would swallow the closing brace.
    return `Set-Location -LiteralPath ${folder}; if ($?) { ${command}${command.includes('#') ? '\r' : ''} }\r`
  }
  if (/^([A-Za-z]:|\\\\)/.test(cwd)) {
    // Double quotes, refusing what a shell still expands inside them.
    if (/["$`%\r\n\0]/.test(cwd) || UNSEEN.test(cwd)) {
      throw new BadRequestError('the folder path contains characters a command cannot use')
    }
    return `pushd "${cwd}" && (${command})\r`
  }
  if (UNSEEN.test(cwd)) throw new BadRequestError('the folder path contains characters a command cannot use')
  const folder = `'${cwd.replace(/'/g, `'\\''`)}'`
  // A `#` comment would swallow the closing bracket.
  return `cd ${folder} && (${command}${command.includes('#') ? '\r' : ''})\r`
}
