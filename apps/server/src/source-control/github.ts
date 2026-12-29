/**
 * GitHub REST API v3 SourceControlProvider adapter (Wave 5A).
 */
import { HttpError } from '../tenancy.js'
import {
  defaultSourceControlHttp,
  extractUpstreamMessage,
  parseJsonSafe,
  summarizeCiChecks,
} from './http.js'
import type {
  BranchPrStatus,
  CiCheckConclusion,
  CiCheckRun,
  CreatePullRequestInput,
  PullRequestInfo,
  SourceControlHttpClient,
  SourceControlProvider,
} from './types.js'

interface GitHubPrPayload {
  number: number
  title: string
  html_url: string
  state: string
  draft?: boolean
  merged_at?: string | null
  head?: { ref?: string; sha?: string }
  base?: { ref?: string }
}

interface GitHubCheckRunsResponse {
  check_runs?: Array<{
    name?: string
    status?: string
    conclusion?: string | null
    html_url?: string | null
  }>
}

interface GitHubCommitStatusResponse {
  statuses?: Array<{
    context?: string
    state?: string
    target_url?: string | null
  }>
}

function mapGitHubCheckConclusion(
  status: string | undefined,
  conclusion: string | null | undefined,
): { status: CiCheckRun['status']; conclusion: CiCheckConclusion } {
  const normStatus = (status ?? '').toLowerCase()
  if (normStatus === 'queued' || normStatus === 'waiting' || normStatus === 'pending') {
    return { status: 'queued', conclusion: 'pending' }
  }
  if (normStatus === 'in_progress') {
    return { status: 'in_progress', conclusion: 'pending' }
  }
  const normConc = (conclusion ?? '').toLowerCase()
  if (normConc === 'success') return { status: 'completed', conclusion: 'passed' }
  if (
    normConc === 'failure' ||
    normConc === 'timed_out' ||
    normConc === 'action_required' ||
    normConc === 'startup_failure'
  ) {
    return { status: 'completed', conclusion: 'failed' }
  }
  if (normConc === 'skipped' || normConc === 'cancelled') {
    return { status: 'completed', conclusion: 'skipped' }
  }
  if (normConc === 'neutral') return { status: 'completed', conclusion: 'neutral' }
  return { status: normStatus === 'completed' ? 'completed' : 'unknown', conclusion: 'unknown' }
}

function mapGitHubPr(pr: GitHubPrPayload): PullRequestInfo {
  const state: PullRequestInfo['state'] = pr.merged_at
    ? 'merged'
    : pr.state === 'open'
      ? 'open'
      : 'closed'
  return {
    provider: 'github',
    number: pr.number,
    title: pr.title,
    url: pr.html_url,
    state,
    draft: pr.draft === true,
    headBranch: pr.head?.ref ?? '',
    baseBranch: pr.base?.ref ?? '',
    headSha: pr.head?.sha ?? null,
  }
}

export function createGitHubProvider(opts: {
  token: string
  http?: SourceControlHttpClient
}): SourceControlProvider {
  const http = opts.http ?? defaultSourceControlHttp
  const baseHeaders = {
    authorization: `Bearer ${opts.token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'morehelm-hub',
  }

  function upstreamError(action: string, status: number, body: string): HttpError {
    const detail = extractUpstreamMessage(body, opts.token)
    const httpCode = status === 401 || status === 403 ? 502 : status === 422 ? 400 : 502
    return new HttpError(
      httpCode,
      `GitHub ${action} failed (HTTP ${status})${detail ? `: ${detail}` : ''}`,
    )
  }

  return {
    kind: 'github',

    async createPullRequest(input: CreatePullRequestInput): Promise<PullRequestInfo> {
      const owner = encodeURIComponent(input.repo.owner)
      const name = encodeURIComponent(input.repo.name)
      const url = `${input.repo.apiBaseUrl}/repos/${owner}/${name}/pulls`
      const res = await http({
        method: 'POST',
        url,
        headers: { ...baseHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          title: input.title,
          body: input.body ?? '',
          head: input.headBranch,
          base: input.baseBranch,
          draft: input.draft === true,
        }),
      })
      if (res.status < 200 || res.status >= 300) {
        throw upstreamError('create pull request', res.status, res.body)
      }
      const parsed = parseJsonSafe<GitHubPrPayload>(res.body, 'GitHub')
      return mapGitHubPr(parsed)
    },

    async getBranchPrStatus(input): Promise<BranchPrStatus> {
      const owner = encodeURIComponent(input.repo.owner)
      const name = encodeURIComponent(input.repo.name)
      const headParam = encodeURIComponent(`${input.repo.owner}:${input.headBranch}`)
      const prUrl = `${input.repo.apiBaseUrl}/repos/${owner}/${name}/pulls?head=${headParam}&state=all&per_page=10`
      const prRes = await http({ method: 'GET', url: prUrl, headers: baseHeaders })
      if (prRes.status < 200 || prRes.status >= 300) {
        throw upstreamError('fetch pull requests', prRes.status, prRes.body)
      }
      const prs = parseJsonSafe<GitHubPrPayload[]>(prRes.body, 'GitHub')
      const chosen =
        (Array.isArray(prs) ? prs.find((p) => p.state === 'open') ?? prs[0] : undefined) ?? null
      const pullRequest = chosen ? mapGitHubPr(chosen) : null
      const sha = pullRequest?.headSha || input.headSha || null

      const checks: CiCheckRun[] = []
      if (sha) {
        const safeSha = encodeURIComponent(sha)
        const [runsRes, statusRes] = await Promise.all([
          http({
            method: 'GET',
            url: `${input.repo.apiBaseUrl}/repos/${owner}/${name}/commits/${safeSha}/check-runs?per_page=100`,
            headers: baseHeaders,
          }),
          http({
            method: 'GET',
            url: `${input.repo.apiBaseUrl}/repos/${owner}/${name}/commits/${safeSha}/status`,
            headers: baseHeaders,
          }),
        ])
        if (runsRes.status >= 200 && runsRes.status < 300) {
          const runsBody = parseJsonSafe<GitHubCheckRunsResponse>(runsRes.body, 'GitHub check runs')
          for (const run of runsBody.check_runs ?? []) {
            const mapped = mapGitHubCheckConclusion(run.status, run.conclusion)
            checks.push({
              name: run.name || 'check',
              status: mapped.status,
              conclusion: mapped.conclusion,
              url: typeof run.html_url === 'string' ? run.html_url : null,
            })
          }
        }
        if (statusRes.status >= 200 && statusRes.status < 300) {
          const statusBody = parseJsonSafe<GitHubCommitStatusResponse>(
            statusRes.body,
            'GitHub commit status',
          )
          for (const st of statusBody.statuses ?? []) {
            const state = (st.state ?? '').toLowerCase()
            const conclusion: CiCheckConclusion =
              state === 'success'
                ? 'passed'
                : state === 'failure' || state === 'error'
                  ? 'failed'
                  : state === 'pending'
                    ? 'pending'
                    : 'unknown'
            checks.push({
              name: st.context || 'status',
              status: conclusion === 'pending' ? 'in_progress' : 'completed',
              conclusion,
              url: typeof st.target_url === 'string' ? st.target_url : null,
            })
          }
        }
      }

      return {
        provider: 'github',
        repo: {
          host: input.repo.host,
          owner: input.repo.owner,
          name: input.repo.name,
          fullPath: input.repo.fullPath,
        },
        branch: input.headBranch,
        pullRequest,
        checks: summarizeCiChecks(checks),
      }
    },
  }
}
