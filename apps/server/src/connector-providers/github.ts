/**
 * Native first-party GitHub OAuth 2.1 hub connector (`github`).
 *
 * Exposes repository, issue, and pull-request tools proxied strictly through
 * the hub so the member's GitHub OAuth token never leaves the hub.
 */
import {
  clampLimit,
  connectorFetchJson,
  hasControlChars,
  type NativeConnectorCallContext,
  type NativeConnectorProviderModule,
  type NativeConnectorToolDefinition,
} from './types.js'

const GITHUB_API_BASE = 'https://api.github.com'
const GITHUB_OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/
const GITHUB_REPO_RE = /^[A-Za-z0-9._-]{1,100}$/

export const GITHUB_TOOLS: readonly NativeConnectorToolDefinition[] = [
  {
    name: 'gh_list_repos',
    description: 'List repositories accessible to the signed-in GitHub user (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 30,
          description: 'Maximum repositories to return (1-30, default 15).',
        },
        visibility: {
          type: 'string',
          enum: ['all', 'public', 'private'],
          description: 'Optional visibility filter (default "all").',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'gh_list_issues',
    description: 'List issues in a GitHub repository (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: 'Repository owner (user or org login).' },
        repo: { type: 'string', description: 'Repository name.' },
        state: {
          type: 'string',
          enum: ['open', 'closed', 'all'],
          description: 'Issue state filter (default "open").',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 30,
          description: 'Maximum issues to return (1-30, default 15).',
        },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
  },
  {
    name: 'gh_get_issue',
    description: 'Read a single GitHub issue by number (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: 'Repository owner.' },
        repo: { type: 'string', description: 'Repository name.' },
        issueNumber: { type: 'integer', minimum: 1, description: 'GitHub issue number.' },
      },
      required: ['owner', 'repo', 'issueNumber'],
      additionalProperties: false,
    },
  },
  {
    name: 'gh_create_issue',
    description:
      'Create a new issue in a GitHub repository (write action; requires explicit user approval in chat).',
    access: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: 'Repository owner.' },
        repo: { type: 'string', description: 'Repository name.' },
        title: { type: 'string', description: 'Issue title (1-256 chars).' },
        body: { type: 'string', description: 'Optional Markdown issue body (max 16000 chars).' },
        labels: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional label names (max 10).',
        },
      },
      required: ['owner', 'repo', 'title'],
      additionalProperties: false,
    },
  },
  {
    name: 'gh_list_prs',
    description: 'List pull requests in a GitHub repository (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: 'Repository owner.' },
        repo: { type: 'string', description: 'Repository name.' },
        state: {
          type: 'string',
          enum: ['open', 'closed', 'all'],
          description: 'Pull request state filter (default "open").',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 30,
          description: 'Maximum pull requests to return (1-30, default 15).',
        },
      },
      required: ['owner', 'repo'],
      additionalProperties: false,
    },
  },
  {
    name: 'gh_comment_issue',
    description:
      'Post a comment on a GitHub issue or pull request (write action; requires explicit user approval in chat).',
    access: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: 'Repository owner.' },
        repo: { type: 'string', description: 'Repository name.' },
        issueNumber: { type: 'integer', minimum: 1, description: 'Issue or pull request number.' },
        body: { type: 'string', description: 'Comment text (1-16000 chars).' },
      },
      required: ['owner', 'repo', 'issueNumber', 'body'],
      additionalProperties: false,
    },
  },
]

function validateOwnerRepo(args: Record<string, unknown>): { owner: string; repo: string } {
  const owner = typeof args.owner === 'string' ? args.owner.trim() : ''
  const repo = typeof args.repo === 'string' ? args.repo.trim() : ''
  if (!owner || !GITHUB_OWNER_RE.test(owner)) {
    throw new Error('owner must be a valid GitHub user or organization name')
  }
  if (!repo || repo === '.' || repo === '..' || !GITHUB_REPO_RE.test(repo)) {
    throw new Error('repo must be a valid GitHub repository name')
  }
  return { owner, repo }
}

function validateIssueNumber(raw: unknown): number {
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < 1 ||
    raw > 1_000_000_000
  ) {
    throw new Error('issueNumber must be a positive integer')
  }
  return raw
}

function normalizeState(raw: unknown): 'open' | 'closed' | 'all' {
  if (raw === 'closed' || raw === 'all') return raw
  return 'open'
}

export async function callGitHubTool(
  ctx: NativeConnectorCallContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const headers: Record<string, string> = {
    authorization: `${ctx.tokenType} ${ctx.accessToken}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'Overseeker-Hub',
  }

  switch (toolName) {
    case 'gh_list_repos': {
      const limit = clampLimit(args.limit, 15, 30)
      const visibility =
        args.visibility === 'public' || args.visibility === 'private' ? args.visibility : 'all'
      const params = new URLSearchParams({
        sort: 'updated',
        per_page: String(limit),
        visibility,
      })
      const res = await connectorFetchJson(
        `${GITHUB_API_BASE}/user/repos?${params.toString()}`,
        { method: 'GET', headers, label: 'GitHub API' },
        ctx,
      )
      if (!res.ok) throw new Error(`GitHub API returned HTTP ${res.status}`)
      return res.json
    }

    case 'gh_list_issues': {
      const { owner, repo } = validateOwnerRepo(args)
      const state = normalizeState(args.state)
      const limit = clampLimit(args.limit, 15, 30)
      const params = new URLSearchParams({ state, per_page: String(limit) })
      const res = await connectorFetchJson(
        `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?${params.toString()}`,
        { method: 'GET', headers, label: 'GitHub API' },
        ctx,
      )
      if (!res.ok) throw new Error(`GitHub API returned HTTP ${res.status}`)
      return res.json
    }

    case 'gh_get_issue': {
      const { owner, repo } = validateOwnerRepo(args)
      const issueNumber = validateIssueNumber(args.issueNumber)
      const res = await connectorFetchJson(
        `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`,
        { method: 'GET', headers, label: 'GitHub API' },
        ctx,
      )
      if (!res.ok) throw new Error(`GitHub API returned HTTP ${res.status}`)
      return res.json
    }

    case 'gh_create_issue': {
      const { owner, repo } = validateOwnerRepo(args)
      const title = typeof args.title === 'string' ? args.title.trim() : ''
      if (!title || title.length > 256 || hasControlChars(title)) {
        throw new Error('title must be 1-256 characters without control characters')
      }
      const body = typeof args.body === 'string' ? args.body.slice(0, 16_000) : undefined
      const labels = Array.isArray(args.labels)
        ? args.labels
            .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            .map((v) => v.trim().slice(0, 50))
            .slice(0, 10)
        : undefined
      const res = await connectorFetchJson(
        `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
        {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            title,
            ...(body ? { body } : {}),
            ...(labels && labels.length > 0 ? { labels } : {}),
          }),
          label: 'GitHub API',
        },
        ctx,
      )
      if (!res.ok) throw new Error(`GitHub create issue returned HTTP ${res.status}`)
      return res.json
    }

    case 'gh_list_prs': {
      const { owner, repo } = validateOwnerRepo(args)
      const state = normalizeState(args.state)
      const limit = clampLimit(args.limit, 15, 30)
      const params = new URLSearchParams({ state, per_page: String(limit) })
      const res = await connectorFetchJson(
        `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls?${params.toString()}`,
        { method: 'GET', headers, label: 'GitHub API' },
        ctx,
      )
      if (!res.ok) throw new Error(`GitHub API returned HTTP ${res.status}`)
      return res.json
    }

    case 'gh_comment_issue': {
      const { owner, repo } = validateOwnerRepo(args)
      const issueNumber = validateIssueNumber(args.issueNumber)
      const body = typeof args.body === 'string' ? args.body : ''
      if (!body.trim() || body.length > 16_000 || body.includes('\0')) {
        throw new Error('body must be 1-16000 characters')
      }
      const res = await connectorFetchJson(
        `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}/comments`,
        {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({ body }),
          label: 'GitHub API',
        },
        ctx,
      )
      if (!res.ok) throw new Error(`GitHub comment returned HTTP ${res.status}`)
      return res.json
    }

    default:
      throw new Error(`Unknown GitHub tool: ${toolName}`)
  }
}

export const githubProvider: NativeConnectorProviderModule = {
  provider: 'github',
  label: 'GitHub',
  tools: GITHUB_TOOLS,
  callTool: callGitHubTool,
}
