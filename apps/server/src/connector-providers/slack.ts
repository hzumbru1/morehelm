/**
 * Native first-party Slack OAuth 2.1 hub connector (`slack`).
 *
 * Exposes channel listing, channel history reading, message search, and
 * approval-gated message posting through the hub MCP proxy.
 */
import {
  clampLimit,
  connectorFetchJson,
  type NativeConnectorCallContext,
  type NativeConnectorProviderModule,
  type NativeConnectorToolDefinition,
} from './types.js'

const SLACK_API_BASE = 'https://slack.com/api'
const SLACK_CHANNEL_ID_RE = /^[CGD][A-Z0-9]{4,32}$/
const SLACK_THREAD_TS_RE = /^\d{1,16}\.\d{1,10}$/
const SLACK_SAFE_ERROR_RE = /^[a-z0-9_-]{1,64}$/i

export const SLACK_TOOLS: readonly NativeConnectorToolDefinition[] = [
  {
    name: 'slack_list_channels',
    description: 'List Slack channels visible to the signed-in user (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          description: 'Maximum channels to return (1-100, default 25).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'slack_read_channel',
    description: 'Read recent messages in a Slack channel by channel ID (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Slack channel ID (e.g. C0123456789).' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Maximum messages to return (1-50, default 20).',
        },
      },
      required: ['channel'],
      additionalProperties: false,
    },
  },
  {
    name: 'slack_search_messages',
    description: 'Search Slack messages visible to the signed-in user (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Slack search query (1-200 chars).' },
        count: {
          type: 'integer',
          minimum: 1,
          maximum: 25,
          description: 'Maximum matches to return (1-25, default 10).',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'slack_post_message',
    description:
      'Post a message to a Slack channel or thread (write action; requires explicit user approval in chat).',
    access: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Target Slack channel ID (e.g. C0123456789).' },
        text: { type: 'string', description: 'Plain-text / mrkdwn message body (1-4000 chars).' },
        threadTs: {
          type: 'string',
          description: 'Optional parent message timestamp to reply in a thread.',
        },
      },
      required: ['channel', 'text'],
      additionalProperties: false,
    },
  },
]

function assertSlackOk(res: { status: number; ok: boolean; json: unknown }): unknown {
  if (!res.ok) throw new Error(`Slack API returned HTTP ${res.status}`)
  if (res.json && typeof res.json === 'object' && !Array.isArray(res.json)) {
    const rec = res.json as Record<string, unknown>
    if (rec.ok === false) {
      const rawErr = typeof rec.error === 'string' ? rec.error.trim() : ''
      const safeErr = SLACK_SAFE_ERROR_RE.test(rawErr) ? rawErr : 'api_error'
      throw new Error(`Slack API error: ${safeErr}`)
    }
  }
  return res.json
}

function validateChannelId(raw: unknown): string {
  const channel = typeof raw === 'string' ? raw.trim() : ''
  if (!channel || !SLACK_CHANNEL_ID_RE.test(channel)) {
    throw new Error('channel must be a valid Slack channel ID (e.g. C0123456789)')
  }
  return channel
}

export async function callSlackTool(
  ctx: NativeConnectorCallContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const lowerType = ctx.tokenType.trim().toLowerCase()
  const authScheme = lowerType === 'bot' || lowerType === 'user' ? 'Bearer' : ctx.tokenType
  const headers: Record<string, string> = {
    authorization: `${authScheme} ${ctx.accessToken}`,
    accept: 'application/json',
  }

  switch (toolName) {
    case 'slack_list_channels': {
      const limit = clampLimit(args.limit, 25, 100)
      const params = new URLSearchParams({
        types: 'public_channel,private_channel',
        exclude_archived: 'true',
        limit: String(limit),
      })
      const res = await connectorFetchJson(
        `${SLACK_API_BASE}/conversations.list?${params.toString()}`,
        { method: 'GET', headers, label: 'Slack API' },
        ctx,
      )
      return assertSlackOk(res)
    }

    case 'slack_read_channel': {
      const channel = validateChannelId(args.channel)
      const limit = clampLimit(args.limit, 20, 50)
      const params = new URLSearchParams({
        channel,
        limit: String(limit),
      })
      const res = await connectorFetchJson(
        `${SLACK_API_BASE}/conversations.history?${params.toString()}`,
        { method: 'GET', headers, label: 'Slack API' },
        ctx,
      )
      return assertSlackOk(res)
    }

    case 'slack_search_messages': {
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      if (!query || query.length > 200 || query.includes('\0')) {
        throw new Error('query must be 1-200 characters')
      }
      const count = clampLimit(args.count, 10, 25)
      const params = new URLSearchParams({
        query,
        count: String(count),
      })
      const res = await connectorFetchJson(
        `${SLACK_API_BASE}/search.messages?${params.toString()}`,
        { method: 'GET', headers, label: 'Slack API' },
        ctx,
      )
      return assertSlackOk(res)
    }

    case 'slack_post_message': {
      const channel = validateChannelId(args.channel)
      const text = typeof args.text === 'string' ? args.text : ''
      if (!text.trim() || text.length > 4_000 || text.includes('\0')) {
        throw new Error('text must be 1-4000 characters')
      }
      let threadTs: string | undefined
      if (typeof args.threadTs === 'string' && args.threadTs.trim().length > 0) {
        const candidate = args.threadTs.trim()
        if (!SLACK_THREAD_TS_RE.test(candidate)) {
          throw new Error('threadTs must be a valid Slack message timestamp')
        }
        threadTs = candidate
      }
      const res = await connectorFetchJson(
        `${SLACK_API_BASE}/chat.postMessage`,
        {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            channel,
            text,
            ...(threadTs ? { thread_ts: threadTs } : {}),
          }),
          label: 'Slack API',
        },
        ctx,
      )
      return assertSlackOk(res)
    }

    default:
      throw new Error(`Unknown Slack tool: ${toolName}`)
  }
}

export const slackProvider: NativeConnectorProviderModule = {
  provider: 'slack',
  label: 'Slack',
  tools: SLACK_TOOLS,
  callTool: callSlackTool,
}
