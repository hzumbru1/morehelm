/** Routes behind the code tools: saving files, and looking at and switching branches. */
import { posix, win32 } from 'node:path'
import type { GitCompare, GitRefs } from '@morehelm/shared'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { AUDIT_ACTIONS } from '../audit.js'
import type { Db } from '../db.js'
import { loadDeviceForUse, writeCoalescedDeviceReadAudit, writeDeviceUseAudit } from '../device-access.js'
import { deviceGit, type DeviceGit } from '../device/git-exec.js'
import {
  MAX_FILE_CONTENT_BYTES,
  parseOpenTerminalConfig,
  readOpenTerminalFile,
  runOpenTerminalCommand,
  writeOpenTerminalFile,
  type OpenTerminalConfig,
} from '../device/open-terminal.js'
import { powerShellCommandLine } from '../device/powershell.js'
import { detectOpenTerminalIsWindows } from '../device/remote-scan.js'
import { fileVersion } from '../file-version.js'
import {
  assertCheckoutIdle,
  createGitCheckoutLock,
  type GitCheckoutLock,
} from '../git/shared-checkout-guard.js'
import type { RunRegistry } from '../runs.js'
import { effectiveDeviceSandboxMode } from '../sandbox-policy.js'
import { BadRequestError, ConflictError, ForbiddenError, requireSession } from '../tenancy.js'
import { sendDeviceProxyError } from './devices.js'

/** JSON escaping can grow a control character sixfold. */
const SAVE_BODY_LIMIT = MAX_FILE_CONTENT_BYTES * 6 + 64 * 1024
const MAX_DIFF_CHARS = 512 * 1024
const MAX_COMMITS = 100

export interface CodeToolRouteDeps {
  runs?: RunRegistry
  gitLock?: GitCheckoutLock
}

export function registerCodeToolRoutes(
  app: FastifyInstance,
  db: Db,
  deps: CodeToolRouteDeps = {},
): void {
  const gitLock = deps.gitLock ?? createGitCheckoutLock()

  app.post('/api/devices/:id/git/branch', async (request, reply) => {
    try {
      const { session, device } = await requireWritableDevice(db, request)
      const body = (request.body ?? {}) as {
        path?: unknown
        name?: unknown
        create?: unknown
        conversationId?: unknown
      }
      const path = typeof body.path === 'string' && body.path.trim() ? body.path.trim() : undefined
      const name = typeof body.name === 'string' ? body.name.trim() : ''
      const create = body.create === true
      const excludeConversationId =
        typeof body.conversationId === 'string' && body.conversationId.trim()
          ? body.conversationId.trim()
          : undefined
      const git = deviceGit(device, path, session.instanceAdmin)
      // `check-ref-format` turns away names git can't hold; a leading dash would be read as an option.
      const valid = name && !name.startsWith('-') && (await git(['check-ref-format', `refs/heads/${name}`])).exitCode === 0
      if (!valid) throw new BadRequestError('that is not a usable branch name')

      const checkoutKind = device.kind === 'local' ? 'local' : 'open-terminal'
      const { canonicalRoot } = await assertCheckoutIdle({
        runs: deps.runs,
        orgId: session.org.id,
        actorUserId: session.user.id,
        deviceId: device.id,
        kind: checkoutKind,
        path: path ?? '.',
        git,
        gitForPath: (runPath) => deviceGit(device, runPath, session.instanceAdmin),
        excludeConversationId,
        operation: 'switch branches',
      })

      // Plain `switch` keeps uncommitted work or refuses. Never add --force, --discard-changes or --merge.
      await gitLock.run(device.id, canonicalRoot ?? path, async () => {
        // Re-check inside the lock so a run starting between pre-check and lock acquisition is still caught.
        await assertCheckoutIdle({
          runs: deps.runs,
          orgId: session.org.id,
          actorUserId: session.user.id,
          deviceId: device.id,
          kind: checkoutKind,
          path: path ?? '.',
          git,
          gitForPath: (runPath) => deviceGit(device, runPath, session.instanceAdmin),
          excludeConversationId,
          operation: 'switch branches',
        })
        const run = await git(['switch', '--no-overwrite-ignore', ...(create ? ['-c'] : []), name], { write: true })
        if (run.exitCode !== 0) throw new BadRequestError(run.stderr.trim() || 'git could not switch branches')
      })

      await writeDeviceUseAudit(db, {
        orgId: device.org_id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.deviceGitBranch,
        deviceId: device.id,
        ownerUserId: device.owner_user_id,
        request,
        metadata: { path: path ?? null, branch: name, create },
      })
      return reply.send({ ok: true })
    } catch (err) {
      return sendDeviceProxyError(reply, err, 'branch switch')
    }
  })

  app.get('/api/devices/:id/git/refs', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      return reply.send(await gitRead(db, session, request, readRefs))
    } catch (err) {
      return sendDeviceProxyError(reply, err, 'git')
    }
  })

  app.get('/api/devices/:id/git/compare', async (request, reply) => {
    try {
      const session = await requireSession(db, request)
      return reply.send(await gitRead(db, session, request, readCompare))
    } catch (err) {
      return sendDeviceProxyError(reply, err, 'git')
    }
  })

  app.put<{ Params: { id: string } }>(
    '/api/devices/:id/files/content',
    { bodyLimit: SAVE_BODY_LIMIT },
    async (request, reply) => {
      try {
        const { session, device } = await requireWritableDevice(db, request)
        const config = device.kind === 'open-terminal' ? parseOpenTerminalConfig(device.config_json) : null
        if (!config) throw new BadRequestError('only open-terminal devices have editable files')
        const body = (request.body ?? {}) as { path?: unknown; content?: unknown; version?: unknown }
        const { path, content, version } = body
        if (typeof path !== 'string' || typeof content !== 'string' || typeof version !== 'string') {
          throw new BadRequestError('path, content and version are required')
        }
        const paths = /^[A-Za-z]:[\\/]/.test(path) ? win32 : posix
        if (!paths.isAbsolute(path) || /[\x00-\x1f]/.test(path)) throw new BadRequestError('path must be absolute')
        if (Buffer.byteLength(content) > MAX_FILE_CONTENT_BYTES) throw new BadRequestError('file is too large to save')
        let target = paths.normalize(path)
        if (effectiveDeviceSandboxMode(device) === 'workspace') {
          target = await insideWorkspace(db, config, device, target)
        }
        if (target.split(/[\\/]/).some((part) => part.toLowerCase() === '.git')) {
          throw new ForbiddenError("files inside .git can't be edited here")
        }

        const current = await readOpenTerminalFile(config, target)
        // Saving part of a file, or one that didn't decode, would destroy the rest.
        if (current.truncated || current.content.includes('\uFFFD')) {
          throw new BadRequestError("this file can't be edited here without losing part of it")
        }
        // shortcut: a write landing between this read and ours is lost; needs a compare-and-swap on the device.
        if (fileVersion(current.content) !== version) {
          throw new ConflictError('the file changed since you opened it')
        }
        await writeOpenTerminalFile(config, target, content)
        await writeDeviceUseAudit(db, {
          orgId: device.org_id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.deviceFileWrite,
          deviceId: device.id,
          ownerUserId: device.owner_user_id,
          request,
          metadata: { path: target, bytes: Buffer.byteLength(content) },
        })
        return reply.send({ version: fileVersion(content) })
      } catch (err) {
        return sendDeviceProxyError(reply, err, 'file save')
      }
    },
  )
}

/** A read of the repository in `?path=`, gated and audited like the diff it sits beside. */
async function gitRead<T>(
  db: Db,
  session: Awaited<ReturnType<typeof requireSession>>,
  request: FastifyRequest,
  read: (git: DeviceGit, query: Record<string, string>) => Promise<T>,
): Promise<T> {
  const { id } = request.params as { id: string }
  const device = await loadDeviceForUse(db, session.org.id, session.user.id, id, 'read')
  const query = request.query as Record<string, string>
  const path = query.path?.trim() || undefined
  const result = await read(deviceGit(device, path, session.instanceAdmin), query)
  await writeCoalescedDeviceReadAudit(db, {
    orgId: device.org_id,
    actorUserId: session.user.id,
    action: AUDIT_ACTIONS.deviceGitDiff,
    deviceId: device.id,
    ownerUserId: device.owner_user_id,
    request,
    coalesceKey: JSON.stringify(query),
    metadata: { ...query },
  })
  return result
}

/** The gate every change made by hand goes through: full access, and not a read-only sandbox. */
async function requireWritableDevice(db: Db, request: FastifyRequest) {
  const session = await requireSession(db, request)
  const { id } = request.params as { id: string }
  const device = await loadDeviceForUse(db, session.org.id, session.user.id, id, 'full')
  if (effectiveDeviceSandboxMode(device) === 'read-only') {
    throw new ForbiddenError('changes are disabled on read-only sandboxed devices')
  }
  return { session, device }
}

const WINDOWS_RESOLVE_REAL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'function Resolve-Real([string]$p) {',
  '  $full = [System.IO.Path]::GetFullPath((Resolve-Path -LiteralPath $p).ProviderPath)',
  '  for ($hop = 0; $hop -lt 32; $hop++) {',
  '    $root = [System.IO.Path]::GetPathRoot($full)',
  '    $rest = $full.Substring($root.Length)',
  '    $cur = $root',
  '    $changed = $false',
  "    foreach ($seg in ($rest -split '[\\\\/]+')) {",
  '      if (-not $seg) { continue }',
  '      $cur = Join-Path $cur $seg',
  '      $item = Get-Item -LiteralPath $cur -Force',
  "      if ($item.LinkType -and $item.LinkType -ne 'HardLink' -and $item.Target) {",
  '        $t = if ($item.Target -is [array]) { $item.Target[0] } else { [string]$item.Target }',
  '        $base = Split-Path -Parent $cur',
  '        $resolvedTarget = if ([System.IO.Path]::IsPathRooted($t)) { $t } else { Join-Path $base $t }',
  "        $tail = $full.Substring($cur.Length).TrimStart('\\', '/')",
  '        $full = [System.IO.Path]::GetFullPath($(if ($tail) { Join-Path $resolvedTarget $tail } else { $resolvedTarget }))',
  '        $changed = $true',
  '        break',
  '      }',
  '    }',
  '    if (-not $changed) { return $full }',
  '  }',
  "  throw 'Too many symlink hops'",
  '}',
  '[Console]::Out.WriteLine((Resolve-Real $env:MH_ROOT))',
  '[Console]::Out.WriteLine((Resolve-Real $env:MH_FILE))',
].join('\n')

export function buildInsideWorkspaceCommand(isWindows: boolean): string {
  return isWindows ? powerShellCommandLine(WINDOWS_RESOLVE_REAL_SCRIPT) : 'realpath "$MH_ROOT" "$MH_FILE"'
}

export function isRealPathInsideSandbox(realRoot: string, realPath: string, isWindows: boolean): boolean {
  if (!realRoot || !realPath) return false
  if (isWindows) {
    const normRoot = realRoot.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
    const normPath = realPath.replace(/\//g, '\\').toLowerCase()
    if (!normRoot || !normPath) return false
    return normPath.startsWith(`${normRoot}\\`)
  }
  return realPath.startsWith(realRoot.replace(/\/+$/, '') + '/')
}

/** The real path of `path`, refused unless it lands inside the sandbox folder once symlinks are followed. */
async function insideWorkspace(
  db: Db,
  config: OpenTerminalConfig,
  device: { id: string; org_id: string },
  path: string,
): Promise<string> {
  // The caller's right to this device was settled by `requireWritableDevice`; this reads that same row.
  const row = await db.get<{ sandbox_workspace_root: string | null }>(
    'SELECT sandbox_workspace_root FROM devices WHERE id = $1 AND org_id = $2',
    [device.id, device.org_id],
  )
  const root = row?.sandbox_workspace_root?.trim()
  if (!root) throw new ForbiddenError("this device's sandbox has no folder set, so nothing can be saved")
  const isWindows =
    (await detectOpenTerminalIsWindows(config)) ||
    /^[A-Za-z]:[\\/]/.test(root) ||
    /^[A-Za-z]:[\\/]/.test(path)
  const run = await runOpenTerminalCommand(
    config,
    buildInsideWorkspaceCommand(isWindows),
    { MH_ROOT: root, MH_FILE: path },
    10,
  )
  const [realRoot, real] = run.output.split(/\r?\n/)
  if (run.exitCode !== 0 || !realRoot || !real || !isRealPathInsideSandbox(realRoot, real, isWindows)) {
    throw new ForbiddenError("the file is outside this device's sandbox folder")
  }
  return real
}

/** Run git and return what it printed, or fail with what it said. */
async function gitOut(git: DeviceGit, args: string[]): Promise<string> {
  const run = await git(args)
  if (run.exitCode !== 0) throw new BadRequestError(run.stderr.trim() || 'git did not answer')
  return run.stdout
}

const lines = (text: string) => text.split('\n').filter(Boolean)

async function readRefs(git: DeviceGit): Promise<GitRefs> {
  const current = (await gitOut(git, ['branch', '--show-current'])).trim()
  const branches = lines(await gitOut(git, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']))
  const origin = await git(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])
  const main = ['main', 'master'].find((name) => name !== current && branches.includes(name))
  const base = (origin.exitCode === 0 ? origin.stdout.trim() : '') || main || null
  // A repository with no commit yet has no log.
  const log = await git(['log', '-n', String(MAX_COMMITS), '--format=%H%x09%an%x09%as%x09%s'])
  const commits = (log.exitCode === 0 ? lines(log.stdout) : []).map((line) => {
    const [sha = '', author = '', date = '', ...subject] = line.split('\t')
    return { sha, author, date, subject: subject.join('\t') }
  })
  return { current, branches, base, commits }
}

/** The commit a caller's ref names; anything that could be read as an option is refused. */
async function commitOf(git: DeviceGit, ref: string): Promise<string> {
  const run = ref.startsWith('-') ? null : await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  if (run?.exitCode !== 0) throw new BadRequestError(`no such branch or commit: ${ref}`)
  return run.stdout.trim()
}

/** `?base=` is everything the branch added since it left `base`; `?commit=` is that one commit. */
async function readCompare(git: DeviceGit, query: Record<string, string>): Promise<GitCompare> {
  const plain = ['--no-color', '--no-ext-diff', '--no-textconv']
  if (!query.base && !query.commit) throw new BadRequestError('base or commit is required')
  const args = query.commit
    ? ['show', ...plain, '--format=', '--diff-merges=first-parent', await commitOf(git, query.commit)]
    : ['diff', ...plain, `${await commitOf(git, query.base!)}...HEAD`]
  const run = await git(args)
  // Past the host's own buffer git reports a failure, but what arrived is already over the limit.
  const truncated = run.stdout.length > MAX_DIFF_CHARS
  if (run.exitCode !== 0 && !truncated) throw new BadRequestError(run.stderr.trim() || 'git diff failed')
  return { diff: run.stdout.slice(0, MAX_DIFF_CHARS), ...(truncated ? { truncated: true } : {}) }
}
