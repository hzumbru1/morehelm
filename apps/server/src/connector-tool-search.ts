/**
 * On-demand tool discovery for large MCP toolsets (#163).
 *
 * Agents put every tool a server lists into the model's context. When the
 * connectors of a run offer more than a model can comfortably hold, the hub's
 * connector proxy lists two tools instead: one that searches the full list and
 * one that calls a tool by name. The proxy unwraps that second tool before it
 * decides anything, so Plan mode, approval cards and the audit log always see
 * the real tool.
 *
 * Agents read a server's tool list once and keep it while a session is warm, so
 * both tools, and every real name, keep working however the list was last shown.
 */
import type { ConnectorProxyGrant } from './connector-mcp-proxy.js'

export const SEARCH_TOOLS_NAME = 'morehelm_search_tools'
export const CALL_TOOL_NAME = 'morehelm_call_tool'

const DEFAULT_TOOL_LIST_LIMIT = 40
/** With many connectors on, each may still list this many tools directly. */
const MIN_TOOL_LIST_LIMIT = 8
const MAX_TOOL_PAGES = 20
const DEFAULT_RESULTS = 5
const MAX_RESULTS = 20
const MAX_RESULT_CHARS = 60_000
const MAX_NAMES_WHEN_NOTHING_FOUND = 200
const MAX_OVERVIEW_CHARS = 1_200

export interface ListedTool {
  name: string
  description?: string
  inputSchema?: unknown
}

/** How many tools one connector may list directly when `connectors` share a run. */
export function toolListLimit(connectors: number, env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MOREHELM_MCP_TOOL_LIST_LIMIT?.trim() ?? ''
  const total = /^\d{1,6}$/.test(raw) ? Number(raw) : DEFAULT_TOOL_LIST_LIMIT
  if (total === 0) return Infinity
  return Math.max(MIN_TOOL_LIST_LIMIT, Math.floor(total / Math.max(1, connectors)))
}

/**
 * Read every page of an MCP `tools/list`, up to `max` tools. Only the first page
 * has to work: if a later one fails, the tools already read are still usable.
 */
export async function collectToolPages(
  fetchPage: (cursor: string | undefined) => Promise<unknown>,
  max: number,
): Promise<unknown[]> {
  const tools: unknown[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
    let result: { tools?: unknown; nextCursor?: unknown } | null
    try {
      result = (await fetchPage(cursor)) as typeof result
    } catch (err) {
      if (page === 0) throw err
      break
    }
    if (Array.isArray(result?.tools)) tools.push(...result.tools)
    const next = result?.nextCursor
    if (tools.length >= max || typeof next !== 'string' || !next || seen.has(next)) break
    seen.add(next)
    cursor = next
  }
  return tools.slice(0, max)
}

/** The entries of an upstream list that are usable tools. */
export function namedTools(tools: readonly unknown[]): ListedTool[] {
  const out: ListedTool[] = []
  for (const item of tools) {
    const tool = item as Record<string, unknown> | null
    if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name.trim()) continue
    out.push({
      name: tool.name.trim(),
      ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
      ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
    })
  }
  return out
}

/** Lowercase words, split at punctuation and camelCase, without a plural "s". */
function words(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((word) => (word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word))
}

/** Best matches first. A word counts for more in a name, and when few tools have it. */
export function searchTools<T extends ListedTool>(tools: readonly T[], query: string, limit: number): T[] {
  const wanted = [...new Set(words(query))]
  const exact = query.trim().toLowerCase()
  const indexed = tools.map((tool) => ({
    tool,
    name: words(tool.name),
    description: new Set(words(tool.description ?? '')),
  }))
  const scores = new Map<T, number>()
  for (const word of wanted) {
    const hits = indexed.flatMap((entry) => {
      const points = entry.name.includes(word)
        ? 6
        : word.length >= 3 && entry.name.some((part) => part.startsWith(word))
          ? 4
          : entry.description.has(word)
            ? 2
            : 0
      return points ? [{ tool: entry.tool, points }] : []
    })
    const rarity = Math.log(1 + tools.length / Math.max(1, hits.length))
    for (const hit of hits) scores.set(hit.tool, (scores.get(hit.tool) ?? 0) + hit.points * rarity)
  }
  for (const tool of tools) if (tool.name.toLowerCase() === exact) scores.set(tool, Infinity)
  return [...scores]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([tool]) => tool)
}

/** The two tools listed in place of a toolset that is too long. */
export function discoveryTools(grant: ConnectorProxyGrant, tools: readonly ListedTool[]): ListedTool[] {
  const overview = (grant.hubMcpServerNames ?? tools.map((tool) => tool.name)).join(', ')
  const shown = overview.length > MAX_OVERVIEW_CHARS ? `${overview.slice(0, MAX_OVERVIEW_CHARS)}…` : overview
  return [
    {
      name: SEARCH_TOOLS_NAME,
      description:
        `Find tools in ${grant.label}. It has ${tools.length} tools, too many to list here, so search before ` +
        `deciding that something can't be done. Returns matching tools with their input schemas; ` +
        `run one with ${CALL_TOOL_NAME}. ${grant.hubMcpServerNames ? 'Servers' : 'Tools'} include: ${shown}`,
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What you want to do, in a few keywords, e.g. "create calendar event".' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_RESULTS, description: `Most tools to return (default ${DEFAULT_RESULTS}).` },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
    {
      name: CALL_TOOL_NAME,
      description: `Run one ${grant.label} tool found with ${SEARCH_TOOLS_NAME}.`,
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: `The exact tool name ${SEARCH_TOOLS_NAME} returned.` },
          arguments: { type: 'object', description: "The tool's arguments, matching its inputSchema." },
        },
        required: ['name'],
        additionalProperties: false,
      },
    },
  ]
}

/** What a search answers: matching tools with schemas, or the names on offer. */
export function searchResult(
  tools: readonly ListedTool[],
  args: Record<string, unknown>,
  accessOf: (toolName: string) => 'read' | 'write',
): Record<string, unknown> {
  const query = typeof args.query === 'string' ? args.query.slice(0, 500) : ''
  const asked = Math.trunc(Number(args.limit ?? DEFAULT_RESULTS))
  const limit = Number.isFinite(asked) ? Math.min(MAX_RESULTS, Math.max(1, asked)) : DEFAULT_RESULTS
  const found: Record<string, unknown>[] = []
  let size = 0
  for (const tool of searchTools(tools, query, limit)) {
    const entry = { ...tool, access: accessOf(tool.name) }
    size += JSON.stringify(entry).length
    if (found.length > 0 && size > MAX_RESULT_CHARS) break
    found.push(entry)
  }
  return {
    totalTools: tools.length,
    tools: found,
    ...(found.length > 0
      ? { next: `Run one with ${CALL_TOOL_NAME}: {"name": "<tool name>", "arguments": {…}}.` }
      : {
          next: 'Nothing matched. Search again with other words, or pick from these names.',
          availableToolNames: tools.slice(0, MAX_NAMES_WHEN_NOTHING_FOUND).map((tool) => tool.name),
        }),
  }
}

/** The real tool call inside a call to `morehelm_call_tool`, or why there is none. */
export function unwrapToolCall(
  args: Record<string, unknown>,
  isKnown: (toolName: string) => boolean,
): { toolName: string; args: Record<string, unknown> } | { error: string } {
  const toolName = typeof args.name === 'string' ? args.name.trim() : ''
  if (!toolName) return { error: `Give the "name" of a tool. Find one with ${SEARCH_TOOLS_NAME}.` }
  if (toolName === CALL_TOOL_NAME || toolName === SEARCH_TOOLS_NAME || !isKnown(toolName)) {
    return { error: `There is no tool named "${toolName}" here. Find the exact name with ${SEARCH_TOOLS_NAME}.` }
  }
  let inner: unknown = args.arguments ?? {}
  if (typeof inner === 'string') {
    try {
      inner = JSON.parse(inner || '{}')
    } catch {
      inner = null
    }
  }
  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) {
    return { error: `"arguments" must be an object that matches the inputSchema ${SEARCH_TOOLS_NAME} returned.` }
  }
  return { toolName, args: inner as Record<string, unknown> }
}
