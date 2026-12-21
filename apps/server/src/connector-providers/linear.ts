/**
 * Native first-party Linear OAuth 2.1 hub connector (`linear`).
 *
 * Exposes parameterized GraphQL issue listing, reading, creation, and
 * commenting through the hub MCP proxy without raw tokens leaving the hub.
 */
import {
  clampLimit,
  connectorFetchJson,
  hasControlChars,
  type NativeConnectorCallContext,
  type NativeConnectorProviderModule,
  type NativeConnectorToolDefinition,
} from './types.js'

const LINEAR_GRAPHQL_URL = 'https://api.linear.app/graphql'
const LINEAR_ISSUE_ID_RE = /^[A-Za-z0-9-]{1,64}$/
const LINEAR_TEAM_ID_RE = /^[0-9a-fA-F-]{8,64}$/
const LINEAR_TEAM_KEY_RE = /^[A-Za-z0-9]{1,16}$/
const LINEAR_SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_-]{1,64}$/

export const LINEAR_TOOLS: readonly NativeConnectorToolDefinition[] = [
  {
    name: 'linear_list_issues',
    description: 'List recent Linear issues accessible to the signed-in user (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 30,
          description: 'Maximum issues to return (1-30, default 15).',
        },
        teamKey: {
          type: 'string',
          description: 'Optional team key filter (e.g. "ENG").',
        },
        stateName: {
          type: 'string',
          description: 'Optional workflow state name filter (e.g. "In Progress").',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'linear_get_issue',
    description: 'Get details and recent comments for one Linear issue by ID or key (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        issueId: { type: 'string', description: 'Linear issue UUID or identifier (e.g. ENG-123).' },
      },
      required: ['issueId'],
      additionalProperties: false,
    },
  },
  {
    name: 'linear_create_issue',
    description:
      'Create a new Linear issue in a team (write action; requires explicit user approval in chat).',
    access: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        teamId: { type: 'string', description: 'Linear team UUID.' },
        title: { type: 'string', description: 'Issue title (1-250 chars).' },
        description: { type: 'string', description: 'Optional Markdown description (max 8000 chars).' },
        priority: {
          type: 'integer',
          minimum: 0,
          maximum: 4,
          description: 'Optional priority (0=None, 1=Urgent, 2=High, 3=Medium, 4=Low).',
        },
      },
      required: ['teamId', 'title'],
      additionalProperties: false,
    },
  },
  {
    name: 'linear_comment_issue',
    description:
      'Add a comment to a Linear issue (write action; requires explicit user approval in chat).',
    access: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        issueId: { type: 'string', description: 'Linear issue UUID or identifier.' },
        body: { type: 'string', description: 'Comment Markdown body (1-8000 chars).' },
      },
      required: ['issueId', 'body'],
      additionalProperties: false,
    },
  },
]

const LIST_ISSUES_QUERY = `
query ListIssues($first: Int!, $filter: IssueFilter) {
  issues(first: $first, filter: $filter) {
    nodes {
      id
      identifier
      title
      priority
      url
      updatedAt
      state { name type }
      team { id key name }
      assignee { id name email }
    }
  }
}
`

const GET_ISSUE_QUERY = `
query GetIssue($id: String!) {
  issue(id: $id) {
    id
    identifier
    title
    description
    priority
    url
    createdAt
    updatedAt
    state { name type }
    team { id key name }
    assignee { id name email }
    comments(first: 10) {
      nodes {
        id
        body
        createdAt
        user { id name }
      }
    }
  }
}
`

const CREATE_ISSUE_MUTATION = `
mutation CreateIssue($input: IssueCreateInput!) {
  issueCreate(input: $input) {
    success
    issue {
      id
      identifier
      title
      url
    }
  }
}
`

const COMMENT_ISSUE_MUTATION = `
mutation CommentIssue($input: CommentCreateInput!) {
  commentCreate(input: $input) {
    success
    comment {
      id
      body
      createdAt
    }
  }
}
`

async function linearGraphql(
  ctx: NativeConnectorCallContext,
  query: string,
  variables: Record<string, unknown>,
): Promise<unknown> {
  const res = await connectorFetchJson(
    LINEAR_GRAPHQL_URL,
    {
      method: 'POST',
      headers: {
        authorization: `${ctx.tokenType} ${ctx.accessToken}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({ query, variables }),
      label: 'Linear GraphQL API',
    },
    ctx,
  )
  if (!res.ok) throw new Error(`Linear API returned HTTP ${res.status}`)
  if (res.json && typeof res.json === 'object' && !Array.isArray(res.json)) {
    const payload = res.json as {
      data?: unknown
      errors?: Array<{ message?: unknown; extensions?: { code?: unknown } }>
    }
    if (Array.isArray(payload.errors) && payload.errors.length > 0) {
      const rawCode =
        typeof payload.errors[0]?.extensions?.code === 'string'
          ? payload.errors[0].extensions.code.trim()
          : ''
      const safeCode = LINEAR_SAFE_ERROR_CODE_RE.test(rawCode) ? rawCode : 'graphql_error'
      throw new Error(`Linear API error: ${safeCode}`)
    }
    return payload.data ?? payload
  }
  return res.json
}

export async function callLinearTool(
  ctx: NativeConnectorCallContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (toolName) {
    case 'linear_list_issues': {
      const first = clampLimit(args.limit, 15, 30)
      const filter: Record<string, unknown> = {}
      if (typeof args.teamKey === 'string' && args.teamKey.trim().length > 0) {
        const teamKey = args.teamKey.trim()
        if (!LINEAR_TEAM_KEY_RE.test(teamKey)) {
          throw new Error('teamKey must be 1-16 alphanumeric characters')
        }
        filter.team = { key: { eq: teamKey } }
      }
      if (typeof args.stateName === 'string' && args.stateName.trim().length > 0) {
        const stateName = args.stateName.trim()
        if (stateName.length > 64 || hasControlChars(stateName)) {
          throw new Error('stateName must be 1-64 characters without control characters')
        }
        filter.state = { name: { eqIgnoreCase: stateName } }
      }
      const variables: Record<string, unknown> = { first }
      if (Object.keys(filter).length > 0) variables.filter = filter
      return linearGraphql(ctx, LIST_ISSUES_QUERY, variables)
    }

    case 'linear_get_issue': {
      const issueId = typeof args.issueId === 'string' ? args.issueId.trim() : ''
      if (!issueId || !LINEAR_ISSUE_ID_RE.test(issueId)) {
        throw new Error('issueId must be a valid Linear issue ID or key')
      }
      return linearGraphql(ctx, GET_ISSUE_QUERY, { id: issueId })
    }

    case 'linear_create_issue': {
      const teamId = typeof args.teamId === 'string' ? args.teamId.trim() : ''
      if (!teamId || !LINEAR_TEAM_ID_RE.test(teamId)) {
        throw new Error('teamId must be a valid Linear team UUID')
      }
      const title = typeof args.title === 'string' ? args.title.trim() : ''
      if (!title || title.length > 250 || hasControlChars(title)) {
        throw new Error('title must be 1-250 characters without control characters')
      }
      const description =
        typeof args.description === 'string' ? args.description.slice(0, 8_000) : undefined
      if (description && description.includes('\0')) {
        throw new Error('description must not contain NUL characters')
      }
      let priority: number | undefined
      if (args.priority !== undefined) {
        if (
          typeof args.priority !== 'number' ||
          !Number.isInteger(args.priority) ||
          args.priority < 0 ||
          args.priority > 4
        ) {
          throw new Error('priority must be an integer from 0 to 4')
        }
        priority = args.priority
      }
      return linearGraphql(ctx, CREATE_ISSUE_MUTATION, {
        input: {
          teamId,
          title,
          ...(description ? { description } : {}),
          ...(priority !== undefined ? { priority } : {}),
        },
      })
    }

    case 'linear_comment_issue': {
      const issueId = typeof args.issueId === 'string' ? args.issueId.trim() : ''
      if (!issueId || !LINEAR_ISSUE_ID_RE.test(issueId)) {
        throw new Error('issueId must be a valid Linear issue ID or key')
      }
      const body = typeof args.body === 'string' ? args.body : ''
      if (!body.trim() || body.length > 8_000 || body.includes('\0')) {
        throw new Error('body must be 1-8000 characters')
      }
      return linearGraphql(ctx, COMMENT_ISSUE_MUTATION, {
        input: { issueId, body },
      })
    }

    default:
      throw new Error(`Unknown Linear tool: ${toolName}`)
  }
}

export const linearProvider: NativeConnectorProviderModule = {
  provider: 'linear',
  label: 'Linear',
  tools: LINEAR_TOOLS,
  callTool: callLinearTool,
}
