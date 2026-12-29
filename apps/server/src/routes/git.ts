/**
 * Extended git workflow routes (Wave 5A):
 *   - POST /api/devices/:id/git/pull (guarded by active-run check + per-checkout lock)
 */
import type { FastifyInstance } from 'fastify'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import type { Db } from '../db.js'
import {
  loadDeviceForUse,
  writeCoalescedDeviceReadAudit,
  writeDeviceUseAudit,
} from '../device-access.js'
import { deviceGit, type DeviceGit } from '../device/git-exec.js'
import { commitLocalGit } from '../device/git-local.js'
import { isLocalExecutionAllowed, LOCAL_EXECUTION_DISABLED } from '../device/local.js'
import { commitOpenTerminalGit, parseOpenTerminalConfig } from '../device/open-terminal.js'
import {
  assertCheckoutIdle,
  createGitCheckoutLock,
  resolveCanonicalCheckoutRoot,
  type GitCheckoutLock,
} from '../git/shared-checkout-guard.js'
import {
  createWorktreeSetupStore,
  type WorktreeSetupStore,
} from '../git/worktree-setup-status.js'
import type { RunRegistry } from '../runs.js'
import { effectiveDeviceSandboxMode } from '../sandbox-policy.js'
import {
  createSourceControlProvider,
  parseRemoteRepositoryUrl,
  resolveSourceControlToken,
  type SourceControlHttpClient,
  type SourceControlKind,
} from '../source-control/index.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  HttpError,
  requireSession,
  sendError,
} from '../tenancy.js'
import {
  conversationIdParam,
  requireCreatorConversationRow,
  requireVisibleConversationRow,
} from './conversations.js'
import { sendDeviceProxyError } from './devices.js'

const SAFE_GIT_REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/

export interface GitRouteDeps {
  runs?: RunRegistry
  gitLock?: GitCheckoutLock
  worktreeSetup?: WorktreeSetupStore
  sourceControlHttp?: SourceControlHttpClient
}

function parseProviderHint(raw: unknown): SourceControlKind | undefined {
  if (raw === 'github' || raw === 'gitlab') return raw
  return undefined
}

async function resolveDefaultBaseBranch(git: DeviceGit, remote: string): Promise<string> {
  const sym = await git(['symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`])
  if (sym.exitCode === 0 && sym.stdout.trim()) {
    const full = sym.stdout.trim()
    const prefix = `${remote}/`
    return full.startsWith(prefix) ? full.slice(prefix.length) : full
  }
  const branches = await git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'])
  if (branches.exitCode === 0) {
    const names = branches.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    if (names.includes('main')) return 'main'
    if (names.includes('master')) return 'master'
  }
  return 'main'
}

async function loadWritableGitDevice(
  db: Db,
  session: Awaited<ReturnType<typeof requireSession>>,
  deviceId: string,
) {
  const device = await loadDeviceForUse(db, session.org.id, session.user.id, deviceId, 'full')
  if (effectiveDeviceSandboxMode(device) === 'read-only') {
    throw new ForbiddenError('git changes are disabled on read-only sandboxed devices')
  }
  return device
}

export function registerGitRoutes(
  app: FastifyInstance,
  db: Db,
  deps: GitRouteDeps = {},
): void {
  const gitLock = deps.gitLock ?? createGitCheckoutLock()
  const worktreeSetup = deps.worktreeSetup ?? createWorktreeSetupStore()

  app.post(
    '/api/devices/:id/git/pull',
    { config: { rateLimit: { max: 30, timeWindow: 60_000 } } },
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        const { id } = request.params as { id: string }
        const device = await loadWritableGitDevice(db, session, id)
        const body = (request.body ?? {}) as {
          path?: unknown
          remote?: unknown
          rebase?: unknown
          conversationId?: unknown
        }
        const path = typeof body.path === 'string' && body.path.trim() ? body.path.trim() : undefined
        const remote =
          typeof body.remote === 'string' && body.remote.trim() ? body.remote.trim() : undefined
        if (remote && (!SAFE_GIT_REMOTE_RE.test(remote) || remote.startsWith('-'))) {
          throw new BadRequestError('invalid git remote name')
        }
        const rebase = body.rebase === true
        const excludeConversationId =
          typeof body.conversationId === 'string' && body.conversationId.trim()
            ? body.conversationId.trim()
            : undefined

        const git = deviceGit(device, path, session.instanceAdmin)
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
          operation: 'pull changes',
        })

        const args = ['pull', rebase ? '--rebase' : '--ff-only']
        if (remote) args.push(remote)

        const output = await gitLock.run(device.id, canonicalRoot ?? path, async () => {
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
            operation: 'pull changes',
          })
          const run = await git(args, { network: true })
          if (run.exitCode !== 0) {
            throw new BadRequestError(
              (run.stderr || run.stdout).trim() || 'git pull failed',
            )
          }
          return run.stdout.trim()
        })

        await writeDeviceUseAudit(db, {
          orgId: device.org_id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.deviceGitPull,
          deviceId: device.id,
          ownerUserId: device.owner_user_id,
          request,
          metadata: { path: path ?? null, remote: remote ?? null, rebase },
        })
        return reply.send({ ok: true, output })
      } catch (err) {
        return sendDeviceProxyError(reply, err, 'git pull')
      }
    },
  )

  app.get(
    '/api/conversations/:id/worktree/setup',
    { config: { rateLimit: { max: 120, timeWindow: 60_000 } } },
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        const row = await requireVisibleConversationRow(
          db,
          session.org.id,
          session.user.id,
          conversationIdParam(request),
        )
        return reply.send(worktreeSetup.get(session.org.id, row.id))
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.put(
    '/api/conversations/:id/worktree/setup',
    { config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        const row = await requireCreatorConversationRow(
          db,
          session.org.id,
          session.user.id,
          conversationIdParam(request),
        )
        const body = (request.body ?? {}) as {
          status?: unknown
          command?: unknown
          worktreePath?: unknown
          exitCode?: unknown
          outputTail?: unknown
          error?: unknown
        }
        const status = body.status
        const command = typeof body.command === 'string' ? body.command : undefined
        const worktreePath =
          typeof body.worktreePath === 'string' ? body.worktreePath : (row.cwd ?? undefined)

        let snapshot
        if (status === 'idle') {
          worktreeSetup.clear(session.org.id, row.id)
          snapshot = worktreeSetup.get(session.org.id, row.id)
        } else if (status === 'running') {
          snapshot = worktreeSetup.markRunning({
            orgId: session.org.id,
            userId: session.user.id,
            conversationId: row.id,
            worktreePath,
            command,
          })
        } else if (status === 'succeeded' || status === 'failed') {
          const exitCode =
            typeof body.exitCode === 'number' && Number.isFinite(body.exitCode)
              ? Math.trunc(body.exitCode)
              : status === 'succeeded'
                ? 0
                : 1
          if (status === 'succeeded' && exitCode !== 0) {
            throw new BadRequestError('succeeded status requires exitCode 0')
          }
          if (status === 'failed' && exitCode === 0) {
            throw new BadRequestError('failed status requires a non-zero exitCode')
          }
          snapshot = worktreeSetup.markCompleted({
            orgId: session.org.id,
            userId: session.user.id,
            conversationId: row.id,
            exitCode,
            worktreePath,
            command,
            outputTail: typeof body.outputTail === 'string' ? body.outputTail : undefined,
            error: typeof body.error === 'string' ? body.error : undefined,
          })
        } else {
          throw new BadRequestError('status must be one of: idle, running, succeeded, failed')
        }

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.worktreeSetupUpdate,
          targetType: 'conversation',
          targetId: row.id,
          metadata: { status: snapshot.status, exitCode: snapshot.exitCode },
          ip: clientIp(request),
        })
        return reply.send(snapshot)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.get(
    '/api/devices/:id/git/pr-status',
    { config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        const { id } = request.params as { id: string }
        const device = await loadDeviceForUse(db, session.org.id, session.user.id, id, 'read')
        const query = (request.query ?? {}) as Record<string, string | undefined>
        const path = query.path?.trim() || undefined
        const remote = query.remote?.trim() || 'origin'
        if (!SAFE_GIT_REMOTE_RE.test(remote) || remote.startsWith('-')) {
          throw new BadRequestError('invalid git remote name')
        }
        const providerHint = parseProviderHint(query.provider)

        const git = deviceGit(device, path, session.instanceAdmin)
        const remoteRun = await git(['remote', 'get-url', remote])
        if (remoteRun.exitCode !== 0 || !remoteRun.stdout.trim()) {
          throw new BadRequestError(`git remote "${remote}" is not configured`)
        }
        const rawRemoteUrl = remoteRun.stdout.trim().split(/\r?\n/)[0] ?? ''

        const repo = parseRemoteRepositoryUrl(rawRemoteUrl, providerHint)
        const explicitBranch = query.branch?.trim()
        let headBranch = explicitBranch || ''
        if (!headBranch) {
          const br = await git(['branch', '--show-current'])
          if (br.exitCode !== 0 || !br.stdout.trim()) {
            throw new BadRequestError('HEAD is detached; switch to a branch to inspect PR status')
          }
          headBranch = br.stdout.trim().split(/\r?\n/)[0] ?? ''
        }
        const shaRun = await git(['rev-parse', 'HEAD'])
        const headSha = shaRun.exitCode === 0 ? (shaRun.stdout.trim().split(/\r?\n/)[0] ?? null) : null

        const resolvedToken = await resolveSourceControlToken(db, {
          orgId: session.org.id,
          userId: session.user.id,
          kind: repo.kind,
          host: repo.host,
        })
        if (!resolvedToken) {
          throw new ConflictError(
            `no ${repo.kind === 'github' ? 'GitHub' : 'GitLab'} token is configured; connect your OAuth account or add a sealed org token in Workspace Provider Credentials`,
          )
        }

        const provider = createSourceControlProvider({
          kind: repo.kind,
          token: resolvedToken.token,
          authMode: resolvedToken.authMode,
          http: deps.sourceControlHttp,
        })
        const status = await provider.getBranchPrStatus({ repo, headBranch, headSha })

        await writeCoalescedDeviceReadAudit(db, {
          orgId: device.org_id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.deviceGitPrStatus,
          deviceId: device.id,
          ownerUserId: device.owner_user_id,
          request,
          coalesceKey: `${path ?? ''}\0${repo.fullPath}\0${headBranch}`,
          metadata: { provider: repo.kind, repo: repo.fullPath, branch: headBranch },
        })
        return reply.send(status)
      } catch (err) {
        return sendDeviceProxyError(reply, err, 'PR status')
      }
    },
  )

  app.post(
    '/api/devices/:id/git/stacked-pr',
    { config: { rateLimit: { max: 20, timeWindow: 60_000 } } },
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        const { id } = request.params as { id: string }
        const device = await loadWritableGitDevice(db, session, id)
        const body = (request.body ?? {}) as {
          path?: unknown
          remote?: unknown
          provider?: unknown
          branch?: unknown
          commitMessage?: unknown
          stageAll?: unknown
          files?: unknown
          title?: unknown
          body?: unknown
          base?: unknown
          draft?: unknown
          push?: unknown
          conversationId?: unknown
        }

        const path = typeof body.path === 'string' && body.path.trim() ? body.path.trim() : undefined
        const remote =
          typeof body.remote === 'string' && body.remote.trim() ? body.remote.trim() : 'origin'
        if (!SAFE_GIT_REMOTE_RE.test(remote) || remote.startsWith('-')) {
          throw new BadRequestError('invalid git remote name')
        }
        const title = typeof body.title === 'string' ? body.title.trim() : ''
        if (!title) throw new BadRequestError('PR title is required')
        if (title.length > 256) throw new BadRequestError('PR title is too long')

        const prBody = typeof body.body === 'string' ? body.body : ''
        const draft = body.draft === true
        const push = body.push !== false
        const baseOverride =
          typeof body.base === 'string' && body.base.trim() ? body.base.trim() : undefined
        const newBranch =
          typeof body.branch === 'string' && body.branch.trim() ? body.branch.trim() : undefined
        const commitMessage =
          typeof body.commitMessage === 'string' && body.commitMessage.trim()
            ? body.commitMessage.trim()
            : undefined
        if (commitMessage && commitMessage.length > 4000) {
          throw new BadRequestError('commit message is too long')
        }
        const stageAll = body.stageAll === true
        const files = Array.isArray(body.files)
          ? body.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
          : undefined
        const excludeConversationId =
          typeof body.conversationId === 'string' && body.conversationId.trim()
            ? body.conversationId.trim()
            : undefined
        const providerHint = parseProviderHint(body.provider)

        const git = deviceGit(device, path, session.instanceAdmin)
        const checkoutKind = device.kind === 'local' ? 'local' : 'open-terminal'

        if (newBranch) {
          const valid =
            !newBranch.startsWith('-') &&
            (await git(['check-ref-format', `refs/heads/${newBranch}`])).exitCode === 0
          if (!valid) throw new BadRequestError('that is not a usable branch name')
        }

        const canonicalRoot = newBranch
          ? (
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
                operation: 'create and switch branches',
              })
            ).canonicalRoot
          : await resolveCanonicalCheckoutRoot({
              kind: checkoutKind,
              path: path ?? '.',
              git,
            })

        const remoteRun = await git(['remote', 'get-url', remote])
        if (remoteRun.exitCode !== 0 || !remoteRun.stdout.trim()) {
          throw new BadRequestError(`git remote "${remote}" is not configured`)
        }
        const rawRemoteUrl = remoteRun.stdout.trim().split(/\r?\n/)[0] ?? ''
        const repo = parseRemoteRepositoryUrl(rawRemoteUrl, providerHint)

        const resolvedToken = await resolveSourceControlToken(db, {
          orgId: session.org.id,
          userId: session.user.id,
          kind: repo.kind,
          host: repo.host,
        })
        if (!resolvedToken) {
          throw new ConflictError(
            `no ${repo.kind === 'github' ? 'GitHub' : 'GitLab'} token is configured; connect your OAuth account or add a sealed org token in Workspace Provider Credentials`,
          )
        }

        const result = await gitLock.run(device.id, canonicalRoot ?? path, async () => {
          if (newBranch) {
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
              operation: 'create and switch branches',
            })
            const sw = await git(['switch', '--no-overwrite-ignore', '-c', newBranch], {
              write: true,
            })
            if (sw.exitCode !== 0) {
              throw new BadRequestError(sw.stderr.trim() || 'git could not create branch')
            }
          }

          let commitSha: string | undefined
          if (commitMessage) {
            if (device.kind === 'local') {
              if (!isLocalExecutionAllowed({ instanceAdmin: session.instanceAdmin })) {
                throw new ForbiddenError(LOCAL_EXECUTION_DISABLED)
              }
              if (!path) throw new BadRequestError('path is required for local git commit')
              const c = await commitLocalGit(path, { message: commitMessage, files, stageAll })
              commitSha = c.commit
            } else {
              const config = parseOpenTerminalConfig(device.config_json)
              if (!config) throw new HttpError(400, 'open-terminal device is missing baseUrl or token')
              const c = await commitOpenTerminalGit(config, {
                root: path,
                message: commitMessage,
                files,
                stageAll,
              })
              commitSha = c.commit
            }
          }

          const brRun = await git(['branch', '--show-current'])
          const headBranch = brRun.exitCode === 0 ? (brRun.stdout.trim().split(/\r?\n/)[0] ?? '') : ''
          if (!headBranch) {
            throw new BadRequestError('HEAD is detached; switch to a branch before opening a PR')
          }

          if (push) {
            const pushRun = await git(['push', '-u', remote, 'HEAD'], { network: true })
            if (pushRun.exitCode !== 0) {
              throw new HttpError(
                502,
                `git push failed: ${(pushRun.stderr || pushRun.stdout).trim() || 'unknown error'}`,
              )
            }
          }

          const baseBranch = baseOverride ?? (await resolveDefaultBaseBranch(git, remote))
          const provider = createSourceControlProvider({
            kind: repo.kind,
            token: resolvedToken.token,
            authMode: resolvedToken.authMode,
            http: deps.sourceControlHttp,
          })
          const pullRequest = await provider.createPullRequest({
            repo,
            headBranch,
            baseBranch,
            title,
            body: prBody,
            draft,
          })

          return {
            ok: true as const,
            commit: commitSha,
            pushed: push,
            pullRequest,
          }
        })

        await writeDeviceUseAudit(db, {
          orgId: device.org_id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.deviceGitPrCreate,
          deviceId: device.id,
          ownerUserId: device.owner_user_id,
          request,
          metadata: {
            provider: repo.kind,
            repo: repo.fullPath,
            draft,
            pushed: push,
            committed: Boolean(commitMessage),
            prNumber: result.pullRequest.number,
            prUrl: result.pullRequest.url,
          },
        })
        return reply.send(result)
      } catch (err) {
        return sendDeviceProxyError(reply, err, 'stacked pull request')
      }
    },
  )
}
