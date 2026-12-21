/**
 * Native first-party Notion OAuth 2.1 hub connector (`notion`).
 *
 * Exposes Notion search, page retrieval, and approval-gated page creation
 * through the hub MCP proxy.
 */
import {
  clampLimit,
  connectorFetchJson,
  hasControlChars,
  type NativeConnectorCallContext,
  type NativeConnectorProviderModule,
  type NativeConnectorToolDefinition,
} from './types.js'

const NOTION_API_BASE = 'https://api.notion.com/v1'
const NOTION_VERSION = '2022-06-28'
const NOTION_UUID_RE =
  /^(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/

export const NOTION_TOOLS: readonly NativeConnectorToolDefinition[] = [
  {
    name: 'notion_search',
    description: 'Search pages and databases shared with the signed-in Notion integration (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional text query (max 200 chars).' },
        filter: {
          type: 'string',
          enum: ['page', 'database'],
          description: 'Optional object type filter.',
        },
        pageSize: {
          type: 'integer',
          minimum: 1,
          maximum: 25,
          description: 'Maximum results to return (1-25, default 10).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'notion_get_page',
    description: 'Retrieve a Notion page\'s metadata and properties by page ID (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        pageId: { type: 'string', description: 'Notion page UUID (with or without hyphens).' },
      },
      required: ['pageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'notion_create_page',
    description:
      'Create a new Notion page under a parent page or database (write action; requires explicit user approval in chat).',
    access: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        parentId: { type: 'string', description: 'Parent Notion page or database UUID.' },
        parentType: {
          type: 'string',
          enum: ['page', 'database'],
          description: 'Whether parentId is a "page" (default) or "database".',
        },
        title: { type: 'string', description: 'Page title (1-250 chars).' },
        content: { type: 'string', description: 'Optional plain-text body content (max 8000 chars).' },
      },
      required: ['parentId', 'title'],
      additionalProperties: false,
    },
  },
]

function validateNotionId(raw: unknown, field: string): string {
  const value = typeof raw === 'string' ? raw.trim() : ''
  if (!value || !NOTION_UUID_RE.test(value)) {
    throw new Error(`${field} must be a valid Notion UUID`)
  }
  return value
}

function buildParagraphBlocks(content: string): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = []
  const paragraphs = content.split(/\r?\n\r?\n/)
  for (const para of paragraphs) {
    const trimmed = para.trim()
    if (!trimmed) continue
    for (let i = 0; i < trimmed.length; i += 1900) {
      blocks.push({
        object: 'block',
        type: 'paragraph',
        paragraph: {
          rich_text: [{ type: 'text', text: { content: trimmed.slice(i, i + 1900) } }],
        },
      })
      if (blocks.length >= 20) return blocks
    }
  }
  return blocks
}

export async function callNotionTool(
  ctx: NativeConnectorCallContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const headers: Record<string, string> = {
    authorization: `${ctx.tokenType} ${ctx.accessToken}`,
    'notion-version': NOTION_VERSION,
    accept: 'application/json',
  }

  switch (toolName) {
    case 'notion_search': {
      const pageSize = clampLimit(args.pageSize, 10, 25)
      const query = typeof args.query === 'string' ? args.query.trim().slice(0, 200) : ''
      const filter =
        args.filter === 'page' || args.filter === 'database'
          ? { property: 'object', value: args.filter }
          : undefined
      const res = await connectorFetchJson(
        `${NOTION_API_BASE}/search`,
        {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            ...(query ? { query } : {}),
            ...(filter ? { filter } : {}),
            page_size: pageSize,
          }),
          label: 'Notion API',
        },
        ctx,
      )
      if (!res.ok) throw new Error(`Notion API returned HTTP ${res.status}`)
      return res.json
    }

    case 'notion_get_page': {
      const pageId = validateNotionId(args.pageId, 'pageId')
      const res = await connectorFetchJson(
        `${NOTION_API_BASE}/pages/${encodeURIComponent(pageId)}`,
        { method: 'GET', headers, label: 'Notion API' },
        ctx,
      )
      if (!res.ok) throw new Error(`Notion API returned HTTP ${res.status}`)
      return res.json
    }

    case 'notion_create_page': {
      const parentId = validateNotionId(args.parentId, 'parentId')
      const parentType = args.parentType === 'database' ? 'database' : 'page'
      const title = typeof args.title === 'string' ? args.title.trim() : ''
      if (!title || title.length > 250 || hasControlChars(title)) {
        throw new Error('title must be 1-250 characters without control characters')
      }
      const content = typeof args.content === 'string' ? args.content.slice(0, 8_000) : ''
      if (content.includes('\0')) {
        throw new Error('content must not contain NUL characters')
      }
      const parent =
        parentType === 'database' ? { database_id: parentId } : { page_id: parentId }
      const titlePropName = parentType === 'database' ? 'Name' : 'title'
      const children = content.trim() ? buildParagraphBlocks(content) : []
      const res = await connectorFetchJson(
        `${NOTION_API_BASE}/pages`,
        {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            parent,
            properties: {
              [titlePropName]: {
                title: [{ type: 'text', text: { content: title } }],
              },
            },
            ...(children.length > 0 ? { children } : {}),
          }),
          label: 'Notion API',
        },
        ctx,
      )
      if (!res.ok) throw new Error(`Notion create page returned HTTP ${res.status}`)
      return res.json
    }

    default:
      throw new Error(`Unknown Notion tool: ${toolName}`)
  }
}

export const notionProvider: NativeConnectorProviderModule = {
  provider: 'notion',
  label: 'Notion',
  tools: NOTION_TOOLS,
  callTool: callNotionTool,
}
