/**
 * Shared types for SourceControlProvider adapters (GitHub & GitLab, Wave 5A).
 */

export type SourceControlKind = 'github' | 'gitlab'

export interface RemoteRepositoryRef {
  kind: SourceControlKind
  host: string
  apiBaseUrl: string
  owner: string
  name: string
  fullPath: string
}

export type CiCheckConclusion =
  | 'passed'
  | 'failed'
  | 'pending'
  | 'neutral'
  | 'skipped'
  | 'unknown'

export interface CiCheckRun {
  name: string
  status: 'completed' | 'in_progress' | 'queued' | 'unknown'
  conclusion: CiCheckConclusion
  url: string | null
}

export interface CiChecksSummary {
  overall: 'passed' | 'failed' | 'pending' | 'none'
  total: number
  passed: number
  failed: number
  pending: number
  checks: CiCheckRun[]
}

export interface PullRequestInfo {
  provider: SourceControlKind
  number: number
  title: string
  url: string
  state: 'open' | 'merged' | 'closed'
  draft: boolean
  headBranch: string
  baseBranch: string
  headSha: string | null
}

export interface BranchPrStatus {
  provider: SourceControlKind
  repo: {
    host: string
    owner: string
    name: string
    fullPath: string
  }
  branch: string
  pullRequest: PullRequestInfo | null
  checks: CiChecksSummary
}

export interface CreatePullRequestInput {
  repo: RemoteRepositoryRef
  headBranch: string
  baseBranch: string
  title: string
  body?: string
  draft?: boolean
}

export interface SourceControlHttpRequest {
  method: 'GET' | 'POST'
  url: string
  headers: Record<string, string>
  body?: string
}

export interface SourceControlHttpResponse {
  status: number
  body: string
}

export type SourceControlHttpClient = (
  req: SourceControlHttpRequest,
) => Promise<SourceControlHttpResponse>

export interface SourceControlProvider {
  readonly kind: SourceControlKind
  createPullRequest(input: CreatePullRequestInput): Promise<PullRequestInfo>
  getBranchPrStatus(input: {
    repo: RemoteRepositoryRef
    headBranch: string
    headSha?: string | null
  }): Promise<BranchPrStatus>
}
