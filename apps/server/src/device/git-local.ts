/**
 * Local-device git operations for the Diff / PR pane.
 *
 * Uses `execFile` exclusively (never a shell) and `--` before file paths so
 * filenames starting with `-` can never be interpreted as git flags.
 */
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { lstat, open, realpath, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, normalize, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type {
  GitCommitResult,
  GitDiffResult,
  GitFileStatus,
  GitPrResult,
  GitStatus,
} from '@morehelm/shared'
import { BadRequestError, ForbiddenError, HttpError } from '../tenancy.js'
import { configuredWorkspaceRoot } from './local.js'

const execFileAsync = promisify(execFile)
const GIT_TIMEOUT_MS = 30_000
const MAX_DIFF_BYTES = 512 * 1024

/**
 * Opt-in flag to also pass `SSH_AUTH_SOCK` / `GH_CONFIG_DIR` through
 * to the network commands (`git push`, `gh pr create`).
 *
 * Read this before treating the flag as an isolation boundary: it
 * isn't one, and the old comment here claimed more than the code did
 * (#77). `HOME` stays in the environment on purpose -- commits need
 * the hub user's `user.name`/`user.email` and possibly their signing
 * key -- so `~/.ssh`, `~/.gitconfig`, and `~/.config/gh` are
 * reachable whether the flag is set or not, and a push without it
 * still authenticates with the hub user's default SSH key. What the
 * flag actually controls is narrower: whether the SSH *agent* (keys
 * the user unlocked for their own session) and a custom `gh` config
 * directory join in. The real boundaries are elsewhere -- only an
 * instance admin can use a local device at all, and the hub's own
 * secrets never enter the child environment.
 */
export const GIT_INHERIT_CREDS_ENV = 'MOREHELM_GIT_INHERIT_CREDS'

/**
 * Minimal environment allowlist for local git/gh subprocesses.
 *
 * The hub's secrets never pass through, in either purpose. The split
 * is about git's own credential machinery:
 *
 *   - `local` (status, diff, add, commit, rev-parse): none of these
 *     has any business authenticating to anything, so git's
 *     credential helpers and askpass are switched off through
 *     `GIT_CONFIG_COUNT` -- an empty `credential.helper` resets the
 *     helper list, including one a repository's own config planted --
 *     and the SSH agent stays out even when the opt-in flag is set.
 *   - `network` (push, `gh`): these legitimately act as the hub's
 *     OS user, credentials and all. The opt-in flag adds the agent
 *     and a custom `gh` config directory on top of the `HOME`
 *     credentials that were always reachable.
 *
 * `GIT_CONFIG_NOSYSTEM` is deliberately not set. System config is
 * where a `--system` Git LFS install keeps its filters and where
 * Windows installs keep line-ending defaults, so dropping it would
 * break legitimate repositories to defend against an administrator
 * of the same machine. And none of this sandboxes the repository:
 * hooks and filters run as the hub user on commit and diff, which is
 * inherent to running git on a real checkout.
 */
export function buildGitChildEnv(
  env: NodeJS.ProcessEnv = process.env,
  purpose: 'local' | 'network' | 'read' = 'local',
  extraConfig: ReadonlyArray<readonly [string, string]> = [],
): NodeJS.ProcessEnv {
  const allow = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'TEMP',
    'TMP',
    'XDG_CONFIG_HOME',
    'SystemRoot',
    'COMSPEC',
    'USERPROFILE',
  ]
  if (purpose === 'network' && env[GIT_INHERIT_CREDS_ENV] === '1') {
    allow.push('SSH_AUTH_SOCK', 'GH_CONFIG_DIR')
  }
  const out: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' }
  if (purpose !== 'network') {
    const cfg: Array<readonly [string, string]> = [
      ['credential.helper', ''],
      ['core.askPass', ''],
    ]
    // Reads must not execute planted repo config: fsmonitor/hooks/attributes/filters are code.
    if (purpose === 'read') {
      cfg.push(
        ['core.fsmonitor', 'false'],
        ['core.hooksPath', '/dev/null'],
        ['core.pager', 'cat'],
        ['diff.external', ''],
        ['core.attributesFile', '/dev/null'],
      )
    }
    for (const pair of extraConfig) cfg.push(pair)
    out.GIT_CONFIG_COUNT = String(cfg.length)
    cfg.forEach(([k, v], i) => {
      out[`GIT_CONFIG_KEY_${i}`] = k
      out[`GIT_CONFIG_VALUE_${i}`] = v
    })
  }
  for (const key of allow) {
    if (env[key] !== undefined) out[key] = env[key]
  }
  return out
}

/**
 * Inspect local repo config (including `[include]` / `[includeIf]`) for
 * planted `filter.*.(clean|smudge|process|required)` directives so read-only
 * `git status`/`git diff` commands can neutralize every discovered driver via
 * `GIT_CONFIG_KEY_*`/`GIT_CONFIG_VALUE_*` overrides.
 */
async function discoverLocalGitFilterOverrides(
  cwd: string,
): Promise<Array<readonly [string, string]>> {
  const env: NodeJS.ProcessEnv = {
    ...buildGitChildEnv(process.env, 'read'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
  }
  try {
    const { stdout } = await execFileAsync(
      'git',
      [
        'config',
        '--local',
        '--includes',
        '--null',
        '--name-only',
        '--get-regexp',
        '^filter\\..*\\.(clean|smudge|process|required)$',
      ],
      {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        env,
      },
    )
    const seen = new Set<string>()
    const overrides: Array<readonly [string, string]> = []
    for (const rawKey of stdout.split('\0')) {
      const key = rawKey.trim()
      if (!key || seen.has(key)) continue
      seen.add(key)
      overrides.push([key, key.toLowerCase().endsWith('.required') ? 'false' : ''])
    }
    return overrides
  } catch (err) {
    const e = err as { code?: number | string }
    if (e.code === 'ENOENT') {
      throw new HttpError(502, 'git is not installed on this machine')
    }
    // Exit 1 = no matching filter keys; exit 128 = not inside a git repo.
    return []
  }
}

export async function runBin(
  bin: string,
  args: string[],
  cwd: string,
  purpose: 'local' | 'network' | 'read' = 'local',
  extraConfig?: ReadonlyArray<readonly [string, string]>,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const readOverrides =
    bin === 'git' && purpose === 'read'
      ? (extraConfig ?? (await discoverLocalGitFilterOverrides(cwd)))
      : (extraConfig ?? [])
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      env: buildGitChildEnv(process.env, purpose, readOverrides),
    })
    return { stdout, stderr, exitCode: 0 }
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number | string; message?: string }
    if (e.code === 'ENOENT') {
      throw new HttpError(502, `${bin} is not installed on this machine`)
    }
    return {
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : (e.message ?? ''),
      exitCode: typeof e.code === 'number' ? e.code : 1,
    }
  }
}

/** Run git at the top of the repository holding `rawDir`, with the same environment rules as above. */
export async function runLocalRepoGit(rawDir: string, args: string[], purpose: 'local' | 'network' | 'read') {
  const root = await resolveGitRepoRoot(await assertExistingDir(rawDir))
  if (!root) throw new BadRequestError('directory is not a git repository')
  return runBin('git', args, root, purpose)
}

async function assertPathWithinWorkspaceRoot(targetPath: string): Promise<string> {
  const realTarget = await realpath(targetPath)
  const workspaceRoot = configuredWorkspaceRoot()
  if (!workspaceRoot) return realTarget
  let realRoot: string
  try {
    realRoot = await realpath(workspaceRoot)
  } catch {
    throw new BadRequestError('MOREHELM_WORKSPACE_ROOT does not exist on this host')
  }
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
    throw new ForbiddenError('path is outside MOREHELM_WORKSPACE_ROOT')
  }
  return realTarget
}

async function assertExistingDir(dir: string): Promise<string> {
  if (!dir || !isAbsolute(dir)) {
    throw new BadRequestError('path must be an absolute directory path for a local device')
  }
  const resolved = resolve(dir)
  try {
    const info = await stat(resolved)
    if (!info.isDirectory()) throw new BadRequestError('path is not a directory')
  } catch (err) {
    if (err instanceof HttpError) throw err
    throw new BadRequestError('path does not exist on this device')
  }
  return assertPathWithinWorkspaceRoot(resolved)
}

async function resolveGitRepoRoot(dir: string): Promise<string | null> {
  const top = await runBin('git', ['rev-parse', '--show-toplevel'], dir, 'read')
  if (top.exitCode !== 0 || !top.stdout.trim()) return null
  return assertPathWithinWorkspaceRoot(top.stdout.trim())
}

function validateRelativeFile(file: string): string {
  const trimmed = file.trim()
  if (!trimmed || trimmed.includes('\0') || isAbsolute(trimmed)) {
    throw new BadRequestError('file must be a relative path inside the repository')
  }
  const norm = normalize(trimmed).replace(/\\/g, '/')
  if (norm === '..' || norm.startsWith('../')) {
    throw new BadRequestError('file path must stay inside the repository')
  }
  return norm
}

function hasGitPathSegment(relPath: string): boolean {
  return relPath
    .replace(/\\/g, '/')
    .split('/')
    .some((segment) => segment.toLowerCase() === '.git')
}

function mapPorcelainStatus(x: string, y: string): string {
  if (x === '?' && y === '?') return 'untracked'
  if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) {
    return 'conflict'
  }
  if (x === 'R' || y === 'R') return 'renamed'
  if (x === 'A' || y === 'A') return 'added'
  if (x === 'D' || y === 'D') return 'deleted'
  return 'modified'
}

export async function getLocalGitStatus(rawDir: string): Promise<GitStatus> {
  const dir = await assertExistingDir(rawDir)
  const root = await resolveGitRepoRoot(dir)
  if (!root) {
    return { isRepo: false, branch: '', upstream: '', ahead: 0, behind: 0, files: [] }
  }
  const readOverrides = await discoverLocalGitFilterOverrides(root)
  const statusOut = await runBin(
    'git',
    ['status', '--porcelain=v1', '-b', '-uall'],
    root,
    'read',
    readOverrides,
  )
  if (statusOut.exitCode !== 0) {
    throw new HttpError(502, `git status failed: ${statusOut.stderr.trim() || 'unknown error'}`)
  }

  let branch = ''
  let upstream = ''
  let ahead = 0
  let behind = 0
  const files: GitFileStatus[] = []

  const lines = statusOut.stdout.split(/\r?\n/).filter((l) => l.length > 0)
  for (const line of lines) {
    if (line.startsWith('## ')) {
      const header = line.slice(3).trim()
      const trackMatch = /^(.*?)(?:\.\.\.(\S+))?(?:\s+\[(.+)\])?$/.exec(header)
      if (trackMatch) {
        branch = (trackMatch[1] ?? '').replace(/^No commits yet on /, '').trim()
        upstream = (trackMatch[2] ?? '').trim()
        const meta = trackMatch[3] ?? ''
        const aMatch = /ahead (\d+)/.exec(meta)
        const bMatch = /behind (\d+)/.exec(meta)
        if (aMatch) ahead = Number(aMatch[1])
        if (bMatch) behind = Number(bMatch[1])
      }
      continue
    }
    if (line.length < 4) continue
    const x = line[0]!
    const y = line[1]!
    let pathPart = line.slice(3).trim()
    if (pathPart.includes(' -> ')) {
      pathPart = pathPart.split(' -> ').pop()!.trim()
    }
    if (pathPart.startsWith('"') && pathPart.endsWith('"')) {
      pathPart = pathPart.slice(1, -1)
    }
    files.push({
      path: pathPart,
      status: mapPorcelainStatus(x, y),
      staged: x !== ' ' && x !== '?',
      unstaged: y !== ' ',
      additions: 0,
      deletions: 0,
    })
  }

  // Enrich with numstat counts (best-effort).
  const numstat = await runBin(
    'git',
    ['diff', '--no-ext-diff', '--no-textconv', '--numstat', 'HEAD'],
    root,
    'read',
    readOverrides,
  )
  if (numstat.exitCode === 0) {
    const byPath = new Map<string, { add: number; del: number }>()
    for (const row of numstat.stdout.split(/\r?\n/)) {
      const parts = row.split('\t')
      if (parts.length >= 3) {
        const add = Number.parseInt(parts[0]!, 10)
        const del = Number.parseInt(parts[1]!, 10)
        byPath.set(parts[2]!, {
          add: Number.isFinite(add) ? add : 0,
          del: Number.isFinite(del) ? del : 0,
        })
      }
    }
    for (const f of files) {
      const counts = byPath.get(f.path)
      if (counts) {
        f.additions = counts.add
        f.deletions = counts.del
      }
    }
  }

  return { isRepo: true, branch, upstream, ahead, behind, files, root }
}

export async function getLocalGitDiff(
  rawDir: string,
  opts: { file?: string; staged?: boolean; untracked?: boolean },
): Promise<GitDiffResult> {
  const dir = await assertExistingDir(rawDir)
  const root = await resolveGitRepoRoot(dir)
  if (!root) {
    throw new BadRequestError('directory is not a git repository')
  }
  const staged = opts.staged === true
  const file = opts.file ? validateRelativeFile(opts.file) : ''
  const readOverrides = await discoverLocalGitFilterOverrides(root)

  if (file && opts.untracked) {
    if (file === '.' || hasGitPathSegment(file) || (opts.file && hasGitPathSegment(opts.file))) {
      throw new BadRequestError('cannot diff internal .git paths')
    }
    const untrackedCheck = await runBin(
      'git',
      ['--literal-pathspecs', 'status', '--porcelain=v1', '-z', '-uall', '--', file],
      root,
      'read',
      readOverrides,
    )
    if (untrackedCheck.exitCode !== 0) {
      throw new HttpError(
        502,
        `git status failed: ${untrackedCheck.stderr.trim() || 'unknown error'}`,
      )
    }
    const statusEntries = untrackedCheck.stdout.split('\0').filter((entry) => entry.length > 0)
    if (!statusEntries.includes(`?? ${file}`)) {
      throw new BadRequestError('file is not an untracked file in this repository')
    }

    const realRoot = await realpath(root)
    const full = resolve(realRoot, file)
    if (full !== realRoot && !full.startsWith(realRoot + sep)) {
      throw new BadRequestError('file escapes repository root')
    }
    let info
    try {
      info = await lstat(full)
    } catch {
      throw new BadRequestError('untracked file does not exist')
    }
    if (info.isSymbolicLink()) {
      throw new BadRequestError('cannot diff untracked symlink')
    }
    if (!info.isFile()) {
      throw new BadRequestError('cannot diff non-regular untracked file')
    }
    const realFull = await realpath(full)
    if (realFull !== realRoot && !realFull.startsWith(realRoot + sep)) {
      throw new BadRequestError('file escapes repository root')
    }
    if (hasGitPathSegment(relative(realRoot, realFull))) {
      throw new BadRequestError('cannot diff internal .git paths')
    }
    const openFlags =
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0)
    let fh
    try {
      fh = await open(realFull, openFlags)
    } catch (err) {
      const code = (err as { code?: string }).code
      if (code === 'ELOOP') {
        throw new BadRequestError('cannot diff untracked symlink')
      }
      throw new BadRequestError('cannot open untracked file')
    }
    let raw: Buffer
    try {
      const fdStat = await fh.stat()
      if (!fdStat.isFile()) {
        throw new BadRequestError('cannot diff non-regular untracked file')
      }
      const buf = Buffer.allocUnsafe(MAX_DIFF_BYTES)
      const { bytesRead } = await fh.read(buf, 0, MAX_DIFF_BYTES, 0)
      raw = buf.subarray(0, bytesRead)
    } finally {
      await fh.close()
    }
    if (raw.includes(0)) {
      return { path: file, staged: false, diff: '', binary: true }
    }
    const text = raw.toString('utf8')
    const diffLines = text
      .split(/\r?\n/)
      .map((line) => `+${line}`)
      .join('\n')
    return {
      path: file,
      staged: false,
      diff: `--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${text.split(/\r?\n/).length} @@\n${diffLines}\n`,
    }
  }

  const args = ['diff', '--no-color', '--no-ext-diff', '--no-textconv']
  if (staged) args.push('--cached')
  if (file) args.push('--', file)
  const res = await runBin('git', args, root, 'read', readOverrides)
  if (res.exitCode !== 0) {
    throw new HttpError(502, `git diff failed: ${res.stderr.trim() || 'unknown error'}`)
  }
  const diff = res.stdout.slice(0, MAX_DIFF_BYTES)
  return {
    path: file,
    staged,
    diff,
    ...(diff.includes('Binary files ') ? { binary: true } : {}),
  }
}

export async function commitLocalGit(
  rawDir: string,
  opts: { message: string; files?: string[]; stageAll?: boolean },
): Promise<GitCommitResult> {
  const dir = await assertExistingDir(rawDir)
  const root = await resolveGitRepoRoot(dir)
  if (!root) {
    throw new BadRequestError('directory is not a git repository')
  }

  if (opts.stageAll) {
    const addRes = await runBin('git', ['add', '-A'], root)
    if (addRes.exitCode !== 0) {
      throw new HttpError(502, `git add failed: ${addRes.stderr.trim()}`)
    }
  } else if (opts.files && opts.files.length > 0) {
    const safeFiles = opts.files.map(validateRelativeFile)
    const addRes = await runBin('git', ['add', '--', ...safeFiles], root)
    if (addRes.exitCode !== 0) {
      throw new HttpError(502, `git add failed: ${addRes.stderr.trim()}`)
    }
  }

  const commitRes = await runBin('git', ['commit', '-m', opts.message], root)
  if (commitRes.exitCode !== 0) {
    const msg = (commitRes.stderr || commitRes.stdout).trim()
    throw new BadRequestError(msg || 'git commit failed')
  }
  const sha = await runBin('git', ['rev-parse', '--short', 'HEAD'], root)
  return {
    ok: true,
    commit: sha.exitCode === 0 ? sha.stdout.trim() : undefined,
    output: commitRes.stdout.trim(),
  }
}

export async function createLocalGitPr(
  rawDir: string,
  opts: { title: string; body?: string; base?: string; draft?: boolean; push?: boolean },
): Promise<GitPrResult> {
  const dir = await assertExistingDir(rawDir)
  const root = await resolveGitRepoRoot(dir)
  if (!root) {
    throw new BadRequestError('directory is not a git repository')
  }

  if (opts.push !== false) {
    const pushRes = await runBin('git', ['push', '-u', 'origin', 'HEAD'], root, 'network')
    if (pushRes.exitCode !== 0) {
      throw new HttpError(
        502,
        `git push failed: ${(pushRes.stderr || pushRes.stdout).trim() || 'unknown error'}`,
      )
    }
  }

  const ghArgs = ['pr', 'create', '--title', opts.title, '--body', opts.body ?? '']
  if (opts.base) ghArgs.push('--base', opts.base)
  if (opts.draft) ghArgs.push('--draft')
  const prRes = await runBin('gh', ghArgs, root, 'network')
  if (prRes.exitCode !== 0) {
    throw new HttpError(
      502,
      `gh pr create failed: ${(prRes.stderr || prRes.stdout).trim() || 'unknown error'}`,
    )
  }
  const output = prRes.stdout.trim()
  const urlMatch = /https?:\/\/\S+/.exec(output)
  const numMatch = /\/pull\/(\d+)/.exec(urlMatch?.[0] ?? '')
  return {
    ok: true,
    url: urlMatch?.[0],
    number: numMatch ? Number(numMatch[1]) : undefined,
    output,
  }
}

/** git for chat worktrees on the hub itself (see git-worktree.ts). */
export const localGitHost = {
  async git(dir: string, args: string[]): Promise<{ ok: boolean; output: string }> {
    const res = await runBin('git', ['-c', 'core.quotePath=false', ...args], dir)
    return { ok: res.exitCode === 0, output: res.exitCode === 0 ? res.stdout : res.stderr }
  },
  write: (path: string, content: string) => writeFile(path, content, 'utf8'),
}

/**
 * Resolve a local directory (including symlinks or subdirectories) to its
 * canonical git worktree/repository root, enforcing `MOREHELM_WORKSPACE_ROOT`.
 */
export async function resolveLocalGitCheckoutRoot(rawDir: string): Promise<string> {
  const dir = await assertExistingDir(rawDir)
  const root = await resolveGitRepoRoot(dir)
  return root ?? dir
}
