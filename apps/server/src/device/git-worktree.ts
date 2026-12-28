/**
 * A git worktree per chat: `<repo>/.worktrees/morehelm-<id>` on branch
 * `morehelm/<id>`. Inside the repository, so the folder rules that allow the
 * repository allow the worktree too. Nothing here forces: a removal that would
 * lose work is refused.
 */
import { BadRequestError, ConflictError, HttpError } from '../tenancy.js'
import {
  runOpenTerminalCommand,
  writeOpenTerminalFile,
  type OpenTerminalConfig,
} from './open-terminal.js'

/** git on the computer that holds the repository. */
export interface GitHost {
  git(dir: string, args: string[]): Promise<{ ok: boolean; output: string }>
  write(path: string, content: string): Promise<unknown>
}

const WORKTREE = /^(.+)\/\.worktrees\/morehelm-[^/]+$/
const WAIT_SECONDS = 30
const slashes = (path: string) => path.replace(/\\/g, '/')

/**
 * git over Open Terminal's `/execute`. One command line has to work in `sh` and
 * in `cmd.exe`, so every argument is double-quoted and the characters either
 * shell would still expand inside quotes are refused.
 */
export function openTerminalGitHost(config: OpenTerminalConfig): GitHost {
  const quote = (arg: string) => {
    if (/["$`%\r\n\0]/.test(arg) || arg.endsWith('\\')) {
      throw new BadRequestError('the folder path contains characters a worktree cannot use')
    }
    return `"${arg}"`
  }
  return {
    async git(dir, args) {
      const command = ['-C', dir, '-c', 'core.quotePath=false', ...args].map(quote).join(' ')
      const result = await runOpenTerminalCommand(config, `git --no-pager ${command}`, {}, WAIT_SECONDS)
      // shortcut: one wait, no polling; poll `/execute` if a large checkout needs longer.
      if (result.running) throw new HttpError(504, 'git is still running on that computer; try again shortly')
      return {
        ok: result.exitCode === 0,
        // A terminal adds colour codes and carriage returns.
        output: result.output.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\r/g, ''),
      }
    },
    write: (path, content) => writeOpenTerminalFile(config, path, content),
  }
}

const lines = (text: string) => text.split('\n').filter(Boolean)

export function listing(entries: string[]): string {
  const shown = entries.slice(0, 10).join(', ')
  return entries.length > 10 ? `${shown} and ${entries.length - 10} more` : shown
}

/** The top of the checkout holding `dir`, and where `dir` sits inside it. */
async function locate(host: GitHost, dir: string): Promise<{ top: string; prefix: string }> {
  const top = await host.git(dir, ['rev-parse', '--show-toplevel'])
  if (!top.ok || !top.output.trim()) throw new BadRequestError('this folder is not a git repository')
  const prefix = await host.git(dir, ['rev-parse', '--show-prefix'])
  return { top: top.output.trim(), prefix: prefix.output.trim().replace(/\/$/, '') }
}

export async function addWorktree(
  host: GitHost,
  cwd: string,
  id: string,
  assertAllowed: (repoRoot: string) => Promise<unknown>,
): Promise<{ path: string; branch: string }> {
  const { top, prefix } = await locate(host, cwd)
  if (WORKTREE.test(slashes(top))) throw new ConflictError('this chat already works in a worktree')
  await assertAllowed(top)
  if (!(await host.git(top, ['rev-parse', '--verify', '-q', 'HEAD'])).ok) {
    throw new BadRequestError('this repository has no commits yet; commit something first')
  }
  const branch = `morehelm/${id}`
  const tree = `${top}/.worktrees/morehelm-${id}`
  const added = await host.git(top, ['worktree', 'add', '-b', branch, tree])
  if (!added.ok) throw new HttpError(502, `git worktree add failed: ${added.output.trim()}`)
  // A self-ignoring folder keeps the worktree out of the main checkout's `git add -A`.
  if (!(await host.git(top, ['check-ignore', '-q', `.worktrees/morehelm-${id}`])).ok) {
    await host.write(`${top}/.worktrees/.gitignore`, '*\n')
  }
  // A subfolder with nothing committed in it does not exist in the new checkout.
  const sub = prefix && (await host.git(tree, ['cat-file', '-e', `HEAD:${prefix}`])).ok
  return { path: sub ? `${tree}/${prefix}` : tree, branch }
}

export async function removeWorktree(
  host: GitHost,
  cwd: string,
  opts: {
    discardIgnored: boolean
    /** Throws when something else still needs the worktree at `tree`. */
    assertUnused: (tree: string) => Promise<void>
    /**
     * Moves the chat to `path` before anything is deleted, so a failed save
     * never leaves it pointing at a missing folder. Returns the way back.
     */
    leave: (path: string) => Promise<() => Promise<unknown>>
  },
): Promise<{ path: string; keptBranch?: string } | { ignored: string[] }> {
  const { top, prefix } = await locate(host, cwd)
  const repo = WORKTREE.exec(slashes(top))?.[1]
  if (!repo) throw new BadRequestError('this chat is not working in a worktree made for it')
  await opts.assertUnused(top)

  const status = await host.git(top, ['status', '--porcelain', '-uall', '--ignore-submodules=none'])
  if (!status.ok) throw new HttpError(502, `git status failed: ${status.output.trim()}`)
  if (status.output.trim()) {
    const files = lines(status.output).map((line) => line.slice(3))
    throw new ConflictError(
      `not removed: these changes are not committed and would be lost: ${listing(files)}. Commit or discard them first.`,
    )
  }
  const head = await host.git(top, ['symbolic-ref', '-q', '--short', 'HEAD'])
  const branch = head.ok ? head.output.trim() : ''
  if (!branch) {
    const held = await host.git(top, ['for-each-ref', '--contains', 'HEAD', '--count=1', 'refs/heads', 'refs/remotes'])
    if (!held.ok || !held.output.trim()) {
      throw new ConflictError(
        'not removed: the checked-out commit is not on any branch and would be lost. Create a branch for it first.',
      )
    }
  }
  if (!opts.discardIgnored) {
    // git removes ignored files (a .env, a local database) without asking.
    const ignored = await host.git(top, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory'])
    if (!ignored.ok) throw new HttpError(502, `git ls-files failed: ${ignored.output.trim()}`)
    if (ignored.output.trim()) return { ignored: lines(ignored.output) }
  }
  const back = prefix && (await host.git(repo, ['cat-file', '-e', `HEAD:${prefix}`])).ok
  const path = back ? `${repo}/${prefix}` : repo
  const restore = await opts.leave(path)
  const removed = await host.git(repo, ['worktree', 'remove', top])
  if (!removed.ok) {
    await restore()
    throw new ConflictError(`git would not remove the worktree: ${removed.output.trim()}`)
  }
  // `-d` refuses an unmerged branch, which then stays. A branch we did not make is left alone.
  const keptBranch =
    branch.startsWith('morehelm/') && !(await host.git(repo, ['branch', '-d', branch])).ok
      ? branch
      : undefined
  return { path, ...(keptBranch ? { keptBranch } : {}) }
}
