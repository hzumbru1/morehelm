/**
 * GitLab REST API v4 SourceControlProvider adapter (Wave 5A).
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

interface GitLabMrPayload {
  iid: number
  title: string
  web_url: string
  state: string
  draft?: boolean
  work_in_progress?: boolean
  source_branch?: string
  target_branch?: string
  sha?: string | null
  head_pipeline?: { id?: number; status?: string } | null
}

interface GitLabJobPayload {
  name?: string
  status?: string
  web_url?: string | null
}

interface GitLabPipelinePayload {
  id: number
  status?: string
}

function mapGitLabJobStatus(rawStatus: string | undefined): {
  status: CiCheckRun['status']
  conclusion: CiCheckConclusion
} {
  const s = (rawStatus ?? '').toLowerCase()
  if (s === 'success') return { status: 'completed', conclusion: 'passed' }
  if (s === 'failed') return { status: 'completed', conclusion: 'failed' }
  if (s === 'running') return { status: 'in_progress', conclusion: 'pending' }
  if (s === 'pending' || s === 'created' || s === 'waiting_for_resource' || s === 'preparing') {
    return { status: 'queued', conclusion: 'pending' }
  }
  if (s === 'canceled' || s === 'cancelled' || s === 'skipped' || s === 'manual') {
    return { status: 'completed', conclusion: 'skipped' }
  }
  return { status: 'unknown', conclusion: 'unknown' }
}

function mapGitLabMr(mr: GitLabMrPayload): PullRequestInfo {
  const state: PullRequestInfo['state'] =
    mr.state === 'merged' ? 'merged' : mr.state === 'opened' ? 'open' : 'closed'
  const draft = mr.draft === true || mr.work_in_progress === true || /^Draft:/i.test(mr.title)
  return {
    provider: 'gitlab',
    number: mr.iid,
    title: mr.title,
    url: mr.web_url,
    state,
    draft,
    headBranch: mr.source_branch ?? '',
    baseBranch: mr.target_branch ?? '',
    headSha: mr.sha ?? null,
  }
}

export function createGitLabProvider(opts: {
  token: string
  authMode?: 'bearer' | 'private-token'
  http?: SourceControlHttpClient
}): SourceControlProvider {
  const http = opts.http ?? defaultSourceControlHttp
  const authHeaders: Record<string, string> =
    opts.authMode === 'private-token'
      ? { 'private-token': opts.token }
      : { authorization: `Bearer ${opts.token}` }
  const baseHeaders: Record<string, string> = {
    ...authHeaders,
    accept: 'application/json',
    'user-agent': 'morehelm-hub',
  }

  function upstreamError(action: string, status: number, body: string): HttpError {
    const detail = extractUpstreamMessage(body, opts.token)
    const httpCode = status === 400 || status === 409 || status === 422 ? 400 : 502
    return new HttpError(
      httpCode,
      `GitLab ${action} failed (HTTP ${status})${detail ? `: ${detail}` : ''}`,
    )
  }

  return {
    kind: 'gitlab',

    async createPullRequest(input: CreatePullRequestInput): Promise<PullRequestInfo> {
      const projectId = encodeURIComponent(input.repo.fullPath)
      const url = `${input.repo.apiBaseUrl}/projects/${projectId}/merge_requests`
      const title =
        input.draft && !/^Draft:\s*/i.test(input.title) ? `Draft: ${input.title}` : input.title
      const res = await http({
        method: 'POST',
        url,
        headers: { ...baseHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({
          source_branch: input.headBranch,
          target_branch: input.baseBranch,
          title,
          description: input.body ?? '',
        }),
      })
      if (res.status < 200 || res.status >= 300) {
        throw upstreamError('create merge request', res.status, res.body)
      }
      const parsed = parseJsonSafe<GitLabMrPayload>(res.body, 'GitLab')
      return mapGitLabMr(parsed)
    },

    async getBranchPrStatus(input): Promise<BranchPrStatus> {
      const projectId = encodeURIComponent(input.repo.fullPath)
      const branchParam = encodeURIComponent(input.headBranch)
      const mrUrl = `${input.repo.apiBaseUrl}/projects/${projectId}/merge_requests?source_branch=${branchParam}&state=all&per_page=10`
      const mrRes = await http({ method: 'GET', url: mrUrl, headers: baseHeaders })
      if (mrRes.status < 200 || mrRes.status >= 300) {
        throw upstreamError('fetch merge requests', mrRes.status, mrRes.body)
      }
      const mrs = parseJsonSafe<GitLabMrPayload[]>(mrRes.body, 'GitLab')
      const chosen =
        (Array.isArray(mrs) ? mrs.find((m) => m.state === 'opened') ?? mrs[0] : undefined) ?? null
      const pullRequest = chosen ? mapGitLabMr(chosen) : null

      let pipelineId = chosen?.head_pipeline?.id ?? null
      if (!pipelineId) {
        const pipesRes = await http({
          method: 'GET',
          url: `${input.repo.apiBaseUrl}/projects/${projectId}/pipelines?ref=${branchParam}&per_page=1`,
          headers: baseHeaders,
        })
        if (pipesRes.status >= 200 && pipesRes.status < 300) {
          const pipes = parseJsonSafe<GitLabPipelinePayload[]>(pipesRes.body, 'GitLab pipelines')
          pipelineId = Array.isArray(pipes) && pipes[0] ? pipes[0].id : null
        }
      }

      const checks: CiCheckRun[] = []
      if (pipelineId !== null) {
        const jobsRes = await http({
          method: 'GET',
          url: `${input.repo.apiBaseUrl}/projects/${projectId}/pipelines/${pipelineId}/jobs`,
          headers: baseHeaders,
        })
        if (jobsRes.status >= 200 && jobsRes.status < 300) {
          const jobs = parseJsonSafe<GitLabJobPayload[]>(jobsRes.body, 'GitLab pipeline jobs')
          for (const job of Array.isArray(jobs) ? jobs : []) {
            const mapped = mapGitLabJobStatus(job.status)
            checks.push({
              name: job.name || 'job',
              status: mapped.status,
              conclusion: mapped.conclusion,
              url: typeof job.web_url === 'string' ? job.web_url : null,
            })
          }
        }
      }

      return {
        provider: 'gitlab',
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
