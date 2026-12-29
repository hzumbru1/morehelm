/**
 * GitHub + GitLab SourceControlProvider & 1-click PR/CI status tests (Wave 5A).
 *
 * Covers:
 *   - Remote URL parsing (SSH SCP, SSH URL, HTTPS, subgroups, self-hosted, credential stripping)
 *   - GitHub adapter (create PR, fetch PR + check-runs + commit statuses, secret-free errors)
 *   - GitLab adapter (create MR + draft handling, fetch MR + pipeline jobs, secret-free errors)
 *   - SSRF protection blocking private/IMDS hosts on real transport
 *   - Token resolution priority (user OAuth connector -> org sealed PAT -> 409)
 *   - HTTP routes:
 *       GET  /api/devices/:id/git/pr-status
 *       POST /api/devices/:id/git/stacked-pr
 */
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Device } from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import { ALLOW_LOCAL_TERMINAL_ENV } from '../src/device/local.js'
import { sealOAuthUserToken } from '../src/oauth-connectors.js'
import { sealProviderCredential } from '../src/providers.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { createRunRegistry, type ActiveRun } from '../src/runs.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import {
  createGitHubProvider,
  createGitLabProvider,
  parseRemoteRepositoryUrl,
  resolveSourceControlToken,
  type SourceControlHttpClient,
} from '../src/source-control/index.js'
import { SsrfBlockedError } from '../src/ssrf.js'
import { createTestDb } from './helpers/db.js'

const execFileAsync = promisify(execFile)

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd })
  return stdout.trim()
}

const sshScp = (host: string, path: string) => ['git', host].join('@') + `:${path}`
const sshUrl = (host: string, path: string) => `ssh://${['git', host].join('@')}/${path}`
const httpsWithCreds = (user: string, secret: string, host: string, path: string) =>
  `https://${user}:${[secret, host].join('@')}/${path}`

describe('parseRemoteRepositoryUrl', () => {
  it('parses GitHub SSH, SSH URL, and HTTPS remotes and strips embedded credentials', () => {
    expect(parseRemoteRepositoryUrl(sshScp('github.com', 'octocat/hello-world.git'))).toEqual({
      kind: 'github',
      host: 'github.com',
      apiBaseUrl: 'https://api.github.com',
      owner: 'octocat',
      name: 'hello-world',
      fullPath: 'octocat/hello-world',
    })

    expect(parseRemoteRepositoryUrl(sshUrl('github.com', 'octocat/hello-world.git'))).toEqual({
      kind: 'github',
      host: 'github.com',
      apiBaseUrl: 'https://api.github.com',
      owner: 'octocat',
      name: 'hello-world',
      fullPath: 'octocat/hello-world',
    })

    const httpsRef = parseRemoteRepositoryUrl(
      httpsWithCreds('alice', 'super-secret-token', 'github.com', 'octocat/hello-world.git'),
    )
    expect(httpsRef).toEqual({
      kind: 'github',
      host: 'github.com',
      apiBaseUrl: 'https://api.github.com',
      owner: 'octocat',
      name: 'hello-world',
      fullPath: 'octocat/hello-world',
    })
    expect(JSON.stringify(httpsRef)).not.toContain('super-secret-token')
  })

  it('parses GitLab remotes including nested subgroups and self-hosted hosts', () => {
    expect(parseRemoteRepositoryUrl(sshScp('gitlab.com', 'acme/platform/backend.git'))).toEqual({
      kind: 'gitlab',
      host: 'gitlab.com',
      apiBaseUrl: 'https://gitlab.com/api/v4',
      owner: 'acme/platform',
      name: 'backend',
      fullPath: 'acme/platform/backend',
    })

    expect(parseRemoteRepositoryUrl('https://gitlab.example.com/team/service.git')).toEqual({
      kind: 'gitlab',
      host: 'gitlab.example.com',
      apiBaseUrl: 'https://gitlab.example.com/api/v4',
      owner: 'team',
      name: 'service',
      fullPath: 'team/service',
    })

    // Self-hosted GitHub Enterprise via explicit provider hint
    expect(parseRemoteRepositoryUrl('https://git.corp.example.com/eng/app.git', 'github')).toEqual({
      kind: 'github',
      host: 'git.corp.example.com',
      apiBaseUrl: 'https://git.corp.example.com/api/v3',
      owner: 'eng',
      name: 'app',
      fullPath: 'eng/app',
    })
  })

  it('rejects unsupported schemes and path traversal remotes', () => {
    expect(() => parseRemoteRepositoryUrl('file:///etc/passwd')).toThrow()
    expect(() => parseRemoteRepositoryUrl('https://github.com/octocat/../secret')).toThrow()
    expect(() => parseRemoteRepositoryUrl('not-a-url')).toThrow()
  })
})

describe('GitHub and GitLab SourceControlProvider adapters', () => {
  it('GitHub adapter creates PRs and summarizes PR + check-runs + commit statuses without leaking tokens', async () => {
    const calls: Array<{ method: string; url: string; headers: Record<string, string>; body?: string }> = []
    const http: SourceControlHttpClient = async (req) => {
      calls.push(req)
      if (req.method === 'POST' && req.url.endsWith('/repos/octocat/demo/pulls')) {
        return {
          status: 201,
          body: JSON.stringify({
            number: 42,
            title: 'Add wave 5A guard',
            html_url: 'https://github.com/octocat/demo/pull/42',
            state: 'open',
            draft: true,
            head: { ref: 'feat/guard', sha: 'abc1234' },
            base: { ref: 'main' },
          }),
        }
      }
      if (req.method === 'GET' && req.url.includes('/repos/octocat/demo/pulls?')) {
        return {
          status: 200,
          body: JSON.stringify([
            {
              number: 42,
              title: 'Add wave 5A guard',
              html_url: 'https://github.com/octocat/demo/pull/42',
              state: 'open',
              draft: false,
              head: { ref: 'feat/guard', sha: 'abc1234' },
              base: { ref: 'main' },
            },
          ]),
        }
      }
      if (req.method === 'GET' && req.url.includes('/commits/abc1234/check-runs')) {
        return {
          status: 200,
          body: JSON.stringify({
            check_runs: [
              { name: 'typecheck', status: 'completed', conclusion: 'success', html_url: 'https://github.com/octocat/demo/runs/1' },
              { name: 'server-tests', status: 'in_progress', conclusion: null, html_url: 'https://github.com/octocat/demo/runs/2' },
            ],
          }),
        }
      }
      if (req.method === 'GET' && req.url.endsWith('/commits/abc1234/status')) {
        return {
          status: 200,
          body: JSON.stringify({
            statuses: [
              { context: 'security/scan', state: 'success', target_url: 'https://ci.example.com/1' },
            ],
          }),
        }
      }
      return { status: 404, body: '{"message":"not found"}' }
    }

    const repo = parseRemoteRepositoryUrl(sshScp('github.com', 'octocat/demo.git'))
    const fakeGhToken = ['test', 'gh', 'token', '123'].join('_')
    const gh = createGitHubProvider({ token: fakeGhToken, http })

    const created = await gh.createPullRequest({
      repo,
      headBranch: 'feat/guard',
      baseBranch: 'main',
      title: 'Add wave 5A guard',
      body: 'Summary here',
      draft: true,
    })
    expect(created).toEqual({
      provider: 'github',
      number: 42,
      title: 'Add wave 5A guard',
      url: 'https://github.com/octocat/demo/pull/42',
      state: 'open',
      draft: true,
      headBranch: 'feat/guard',
      baseBranch: 'main',
      headSha: 'abc1234',
    })
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${fakeGhToken}`)

    const status = await gh.getBranchPrStatus({ repo, headBranch: 'feat/guard' })
    expect(status.pullRequest?.number).toBe(42)
    expect(status.checks).toEqual({
      overall: 'pending',
      total: 3,
      passed: 2,
      failed: 0,
      pending: 1,
      checks: [
        { name: 'typecheck', status: 'completed', conclusion: 'passed', url: 'https://github.com/octocat/demo/runs/1' },
        { name: 'server-tests', status: 'in_progress', conclusion: 'pending', url: 'https://github.com/octocat/demo/runs/2' },
        { name: 'security/scan', status: 'completed', conclusion: 'passed', url: 'https://ci.example.com/1' },
      ],
    })

    // Error handling never leaks token even if upstream echoes it
    const leakSentinel = ['test', 'gh', 'never', 'leak'].join('_')
    const failingGh = createGitHubProvider({
      token: leakSentinel,
      http: async () => ({ status: 401, body: `{"message":"bad token ${leakSentinel}"}` }),
    })
    await expect(
      failingGh.getBranchPrStatus({ repo, headBranch: 'feat/guard' }),
    ).rejects.toSatisfy((err: unknown) => {
      expect((err as Error).message).not.toContain(leakSentinel)
      return true
    })
  })

  it('GitLab adapter creates MRs and summarizes MR + pipeline jobs', async () => {
    const calls: Array<{ method: string; url: string; headers: Record<string, string>; body?: string }> = []
    const http: SourceControlHttpClient = async (req) => {
      calls.push(req)
      if (req.method === 'POST' && req.url.endsWith('/projects/acme%2Fplatform%2Fapi/merge_requests')) {
        const parsed = JSON.parse(req.body ?? '{}') as { title: string }
        return {
          status: 201,
          body: JSON.stringify({
            iid: 19,
            title: parsed.title,
            web_url: 'https://gitlab.com/acme/platform/api/-/merge_requests/19',
            state: 'opened',
            draft: true,
            source_branch: 'feat/mr',
            target_branch: 'main',
            sha: 'deadbeef',
          }),
        }
      }
      if (req.method === 'GET' && req.url.includes('/projects/acme%2Fplatform%2Fapi/merge_requests?')) {
        return {
          status: 200,
          body: JSON.stringify([
            {
              iid: 19,
              title: 'Add GitLab MR support',
              web_url: 'https://gitlab.com/acme/platform/api/-/merge_requests/19',
              state: 'opened',
              draft: false,
              source_branch: 'feat/mr',
              target_branch: 'main',
              sha: 'deadbeef',
              head_pipeline: { id: 901, status: 'failed' },
            },
          ]),
        }
      }
      if (req.method === 'GET' && req.url.endsWith('/projects/acme%2Fplatform%2Fapi/pipelines/901/jobs')) {
        return {
          status: 200,
          body: JSON.stringify([
            { name: 'lint', status: 'success', web_url: 'https://gitlab.com/acme/platform/api/-/jobs/1' },
            { name: 'unit', status: 'failed', web_url: 'https://gitlab.com/acme/platform/api/-/jobs/2' },
          ]),
        }
      }
      return { status: 404, body: '{}' }
    }

    const repo = parseRemoteRepositoryUrl(sshScp('gitlab.com', 'acme/platform/api.git'))
    const fakeGlToken = ['test', 'gl', 'token', '456'].join('-')
    const gl = createGitLabProvider({ token: fakeGlToken, authMode: 'private-token', http })

    const created = await gl.createPullRequest({
      repo,
      headBranch: 'feat/mr',
      baseBranch: 'main',
      title: 'Add GitLab MR support',
      draft: true,
    })
    expect(created).toMatchObject({
      provider: 'gitlab',
      number: 19,
      title: 'Draft: Add GitLab MR support',
      state: 'open',
      draft: true,
    })
    expect(calls[0]?.headers['private-token']).toBe(fakeGlToken)

    const status = await gl.getBranchPrStatus({ repo, headBranch: 'feat/mr' })
    expect(status.pullRequest?.number).toBe(19)
    expect(status.checks).toEqual({
      overall: 'failed',
      total: 2,
      passed: 1,
      failed: 1,
      pending: 0,
      checks: [
        { name: 'lint', status: 'completed', conclusion: 'passed', url: 'https://gitlab.com/acme/platform/api/-/jobs/1' },
        { name: 'unit', status: 'completed', conclusion: 'failed', url: 'https://gitlab.com/acme/platform/api/-/jobs/2' },
      ],
    })
  })

  it('enforces SSRF protection against private and cloud IMDS endpoints on default transport', async () => {
    const badRepo = parseRemoteRepositoryUrl('https://169.254.169.254/org/repo.git', 'gitlab')
    const gl = createGitLabProvider({ token: 'test-token-ssrf' })
    await expect(gl.getBranchPrStatus({ repo: badRepo, headBranch: 'main' })).rejects.toBeInstanceOf(
      SsrfBlockedError,
    )
  })
})

describe('SourceControl token resolution and HTTP routes (/git/pr-status and /git/stacked-pr)', () => {
  let prevLocal: string | undefined
  let prevReg: string | undefined
  let prevKey: string | undefined
  let tmpBase: string
  let bareRemote: string
  let repoDir: string

  beforeEach(async () => {
    prevLocal = process.env[ALLOW_LOCAL_TERMINAL_ENV]
    prevReg = process.env[ALLOW_REGISTRATION_ENV]
    prevKey = process.env[INSTANCE_SECRET_KEY_ENV]
    process.env[ALLOW_LOCAL_TERMINAL_ENV] = '1'
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    process.env[INSTANCE_SECRET_KEY_ENV] = '66'.repeat(32)

    tmpBase = await mkdtemp(join(tmpdir(), 'morehelm-scm-'))
    bareRemote = join(tmpBase, 'origin.git')
    repoDir = join(tmpBase, 'repo')
    await mkdir(bareRemote, { recursive: true })
    await git(bareRemote, ['init', '--bare', '-b', 'main'])
    await mkdir(repoDir, { recursive: true })
    await git(repoDir, ['init', '-b', 'main'])
    await git(repoDir, ['config', 'user.email', 'alice@example.com'])
    await git(repoDir, ['config', 'user.name', 'Alice'])
    await writeFile(join(repoDir, 'app.ts'), 'export const v = 1\n', 'utf8')
    await git(repoDir, ['add', 'app.ts'])
    await git(repoDir, ['commit', '-m', 'init'])
    await git(repoDir, ['remote', 'add', 'origin', bareRemote])
    await git(repoDir, ['push', '-u', 'origin', 'main'])
    await git(repoDir, ['switch', '-c', 'feat/stacked'])
  })

  afterEach(async () => {
    await rm(tmpBase, { recursive: true, force: true })
    if (prevLocal === undefined) delete process.env[ALLOW_LOCAL_TERMINAL_ENV]
    else process.env[ALLOW_LOCAL_TERMINAL_ENV] = prevLocal
    if (prevReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = prevReg
    if (prevKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = prevKey
  })

  it('prefers user OAuth connector token over org sealed PAT, and fails clearly when none exists', async () => {
    const db = await createTestDb()
    try {
      const now = new Date().toISOString()
      await db.run('INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)', [
        'org-scm',
        'Acme',
        'acme-scm',
        now,
      ])
      await db.run(
        'INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)',
        ['user-a', 'alice@example.com', 'Alice', 'hash', now],
      )

      // Neither configured -> null
      expect(await resolveSourceControlToken(db, { orgId: 'org-scm', userId: 'user-a', kind: 'github' })).toBeNull()

      // Add org PAT -> resolves PAT
      const fakeOrgPat = ['test', 'org', 'pat', 'value'].join('_')
      const patCipher = sealProviderCredential(fakeOrgPat, {
        orgId: 'org-scm',
        provider: 'github',
        envVar: 'GITHUB_TOKEN',
      })
      await db.run(
        `INSERT INTO provider_credentials (org_id, provider, env_var, secret_ciphertext, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $5)`,
        ['org-scm', 'github', 'GITHUB_TOKEN', patCipher, now],
      )
      expect(await resolveSourceControlToken(db, { orgId: 'org-scm', userId: 'user-a', kind: 'github' })).toEqual({
        token: fakeOrgPat,
        source: 'org-pat',
        authMode: 'bearer',
      })

      // Add user OAuth connector -> OAuth takes priority over org PAT!
      await db.run(
        `INSERT INTO oauth_connector_apps
           (id, org_id, slug, name, provider, authorization_url, token_url, client_id, scopes_json, enabled, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 1, $10, $10)`,
        [
          'app-gh',
          'org-scm',
          'github',
          'GitHub',
          'github',
          'https://github.com/login/oauth/authorize',
          'https://github.com/login/oauth/access_token',
          'client-123',
          '["repo"]',
          now,
        ],
      )
      const fakeOAuthToken = ['test', 'user', 'oauth', 'value'].join('_')
      const oauthCipher = sealOAuthUserToken(fakeOAuthToken, 'org-scm', 'app-gh', 'user-a', 'access_token')
      await db.run(
        `INSERT INTO oauth_user_connections
           (org_id, app_id, user_id, access_token_ciphertext, token_type, expires_at, connected_at, updated_at)
         VALUES ($1, $2, $3, $4, 'Bearer', $5, $6, $6)`,
        ['org-scm', 'app-gh', 'user-a', oauthCipher, new Date(Date.now() + 3600_000).toISOString(), now],
      )

      expect(await resolveSourceControlToken(db, { orgId: 'org-scm', userId: 'user-a', kind: 'github', host: 'github.com' })).toEqual({
        token: fakeOAuthToken,
        source: 'oauth',
        authMode: 'bearer',
      })

      // Host-pinning guard: NEVER send github.com OAuth or org PAT to an untrusted host!
      expect(
        await resolveSourceControlToken(db, {
          orgId: 'org-scm',
          userId: 'user-a',
          kind: 'github',
          host: 'attacker.example.com',
        }),
      ).toBeNull()
    } finally {
      await db.close()
    }
  })

  it('commits, pushes, opens a PR in one action via /git/stacked-pr and queries /git/pr-status', async () => {
    const seenAuth: string[] = []
    const http: SourceControlHttpClient = async (req) => {
      seenAuth.push(req.headers.authorization ?? '')
      if (req.method === 'POST' && req.url.endsWith('/repos/octocat/demo/pulls')) {
        return {
          status: 201,
          body: JSON.stringify({
            number: 77,
            title: 'Stacked PR test',
            html_url: 'https://github.com/octocat/demo/pull/77',
            state: 'open',
            draft: false,
            head: { ref: 'feat/stacked', sha: '1111111' },
            base: { ref: 'main' },
          }),
        }
      }
      if (req.method === 'GET' && req.url.includes('/repos/octocat/demo/pulls?')) {
        return {
          status: 200,
          body: JSON.stringify([
            {
              number: 77,
              title: 'Stacked PR test',
              html_url: 'https://github.com/octocat/demo/pull/77',
              state: 'open',
              draft: false,
              head: { ref: 'feat/stacked', sha: '1111111' },
              base: { ref: 'main' },
            },
          ]),
        }
      }
      if (req.method === 'GET' && req.url.includes('/commits/1111111/check-runs')) {
        return {
          status: 200,
          body: JSON.stringify({
            check_runs: [
              { name: 'ci', status: 'completed', conclusion: 'success', html_url: 'https://github.com/octocat/demo/runs/99' },
            ],
          }),
        }
      }
      if (req.method === 'GET' && req.url.endsWith('/commits/1111111/status')) {
        return { status: 200, body: JSON.stringify({ statuses: [] }) }
      }
      return { status: 404, body: '{}' }
    }

    const runs = createRunRegistry()
    const db = await createTestDb()
    const app = buildApp(db, {
      runs,
      sourceControlHttp: http,
      scheduledTasksScheduler: false,
      offlineQueueScheduler: false,
    })
    await app.ready()

    try {
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email: 'alice-scm@example.com', name: 'Alice', password: 'password12345' },
      })
      const cookie = reg.cookies.map((c) => `${c.name}=${c.value}`).join('; ')
      const { user, org } = reg.json() as { user: { id: string }; org: { id: string } }

      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: { cookie },
        payload: { name: 'local-dev', kind: 'local' },
      })
      const device = devRes.json() as Device

      // Store sealed GitHub PAT in org provider_credentials
      const now = new Date().toISOString()
      const fakeStackedToken = ['test', 'stacked', 'pat', '789'].join('_')
      const patCipher = sealProviderCredential(fakeStackedToken, {
        orgId: org.id,
        provider: 'github',
        envVar: 'GITHUB_TOKEN',
      })
      await db.run(
        `INSERT INTO provider_credentials (org_id, provider, env_var, secret_ciphertext, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $5)`,
        [org.id, 'github', 'GITHUB_TOKEN', patCipher, now],
      )

      // Configure fetch remote URL as GitHub and push URL to local bare remote so
      // `git remote get-url origin` resolves octocat/demo while `git push` stays local!
      await git(repoDir, ['remote', 'set-url', 'origin', 'https://github.com/octocat/demo.git'])
      await git(repoDir, ['remote', 'set-url', '--push', 'origin', bareRemote])

      // Make a dirty change to commit + push + open PR in one action!
      await writeFile(join(repoDir, 'app.ts'), 'export const v = 2\n', 'utf8')

      const stackedRes = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/git/stacked-pr`,
        headers: { cookie },
        payload: {
          path: repoDir,
          commitMessage: 'bump v to 2',
          stageAll: true,
          title: 'Stacked PR test',
          base: 'main',
          push: true,
        },
      })
      expect(stackedRes.statusCode).toBe(200)
      const stackedBody = stackedRes.json() as {
        ok: boolean
        commit?: string
        pushed: boolean
        pullRequest: { number: number; url: string }
      }
      expect(stackedBody.ok).toBe(true)
      expect(stackedBody.commit).toBeTruthy()
      expect(stackedBody.pushed).toBe(true)
      expect(stackedBody.pullRequest.number).toBe(77)
      expect(seenAuth[0]).toBe(`Bearer ${fakeStackedToken}`)
      // Confirm commit actually landed on the bare remote!
      const remoteLog = await git(bareRemote, ['log', '-1', '--format=%s', 'feat/stacked'])
      expect(remoteLog).toBe('bump v to 2')

      // Query PR + CI check status for current branch
      const statusRes = await app.inject({
        method: 'GET',
        url: `/api/devices/${device.id}/git/pr-status?path=${encodeURIComponent(repoDir)}`,
        headers: { cookie },
      })
      expect(statusRes.statusCode).toBe(200)
      const statusBody = statusRes.json() as {
        pullRequest: { number: number }
        checks: { overall: string; passed: number }
      }
      expect(statusBody.pullRequest.number).toBe(77)
      expect(statusBody.checks.overall).toBe('passed')
      expect(statusBody.checks.passed).toBe(1)

      // Creating a new branch in stacked-pr while an active run uses that checkout -> 409!
      const liveRun: ActiveRun = {
        runId: 'run-scm',
        conversationId: 'conv-scm',
        orgId: org.id,
        userId: user.id,
        userName: 'Alice',
        deviceId: device.id,
        deviceName: device.name,
        conversationTitle: 'Active edit chat',
        cwd: repoDir,
        model: 'mock/default',
        harness: 'mock',
        scheduledTaskName: null,
        startedAt: now,
        pendingApprovals: () => [],
        isFinished: () => false,
        outcome: () => null,
        answerPermission: () => false,
        cancel: () => {},
        hasSettled: () => false,
        hasRecorded: () => false,
      }
      runs.register(liveRun)

      const blockedRes = await app.inject({
        method: 'POST',
        url: `/api/devices/${device.id}/git/stacked-pr`,
        headers: { cookie },
        payload: {
          path: repoDir,
          branch: 'feat/conflict-branch',
          title: 'Should block',
        },
      })
      expect(blockedRes.statusCode).toBe(409)
      expect(blockedRes.json().error).toContain('Active edit chat')
      expect(blockedRes.json().error.toLowerCase()).toContain('worktree')

      // Anonymous access refused
      expect((await app.inject({ method: 'GET', url: `/api/devices/${device.id}/git/pr-status` })).statusCode).toBe(401)
    } finally {
      await app.close()
      await db.close()
    }
  })
})
