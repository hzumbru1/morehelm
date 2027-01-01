/**
 * Hub-terminated MCP proxy core for per-user Activepieces and OAuth 2.1 Connectors.
 *
 * Security invariants:
 * - Raw Activepieces bearer tokens and OAuth 2.1 access/refresh tokens NEVER leave
 *   the hub. Device-side OpenCode sessions only receive a short-lived, run-scoped
 *   random hub grant token (`Authorization: Bearer <grant>`), hashed in memory and
 *   revoked immediately on run completion, cancel, disconnect, offboarding, or restore.
 * - Per-conversation opt-in is mandatory (`conversations.enabled_connectors_json`):
 *   nothing attaches by default.
 * - Write/action tool calls (fail-closed classification via `classifyActivepiecesTool`)
 *   are blocked in Plan mode and require explicit per-call user approval in the live
 *   chat stream before upstream dispatch.
 * - Upstream fetches use `ssrfSafeFetch` with `redirect: 'manual'` and bounded response
 *   sizes, and outputs are framed as untrusted external data.
 */
import { createHash, randomBytes } from 'node:crypto'
import { acceptLeasedGrantToken } from './acp/session-grant-lease.js'
import { classifyActivepiecesTool, type StreamEvent } from '@morehelm/shared'
import { ssrfSafeFetch } from './ssrf.js'
import { BadRequestError } from './tenancy.js'

export const CONNECTOR_MCP_PATH = '/api/connectors/mcp'
export const DEFAULT_CONNECTOR_GRANT_TTL_MS = 2 * 60 * 60_000
export const CONNECTOR_APPROVAL_TIMEOUT_MS = 5 * 60_000
export const CONNECTOR_ALLOW_OPTION = 'allow-once'
export const CONNECTOR_DENY_OPTION = 'deny'
export const CONNECTOR_APPROVAL_OPTIONS: readonly { id: string; label: string }[] = [
  { id: CONNECTOR_ALLOW_OPTION, label: 'Allow once' },
  { id: CONNECTOR_DENY_OPTION, label: 'Deny' },
]

export const MAX_ENABLED_CONNECTORS = 32
const CONNECTOR_KEY_RE = /^(?:activepieces|oauth:oapp_[A-Za-z0-9_-]{1,64})$/
const M365_MESSAGE_ID_RE = /^[A-Za-z0-9._=+-]{1,512}$/
const M365_GRAPH_BASE = 'https://graph.microsoft.com/v1.0'
const M365_MAX_RESPONSE_BYTES = 512 * 1024

/** Parse stored `conversations.enabled_connectors_json` safely; returns empty array when null/invalid. */
export function parseStoredEnabledConnectors(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: string[] = []
    const seen = new Set<string>()
    for (const item of parsed) {
      if (typeof item !== 'string') continue
      const clean = item.trim()
      if (!CONNECTOR_KEY_RE.test(clean) || seen.has(clean)) continue
      seen.add(clean)
      out.push(clean)
      if (out.length >= MAX_ENABLED_CONNECTORS) break
    }
    return out
  } catch {
    return []
  }
}

/** Validate `enabledConnectors` on PATCH /api/conversations/:id. */
export function parseConversationEnabledConnectors(raw: unknown): string[] | null {
  if (raw === null) return null
  if (!Array.isArray(raw)) {
    throw new BadRequestError('enabledConnectors must be an array of connector keys or null')
  }
  if (raw.length > MAX_ENABLED_CONNECTORS) {
    throw new BadRequestError(`enabledConnectors cannot exceed ${MAX_ENABLED_CONNECTORS} entries`)
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== 'string' || !CONNECTOR_KEY_RE.test(item.trim())) {
      throw new BadRequestError(`invalid connector key: ${String(item)}`)
    }
    const clean = item.trim()
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  return out
}

export type ConnectorTargetKind = 'activepieces' | 'oauth' | 'hub_mcp'

export const HUB_MCP_TOOL_PREFIX = 'hubmcp__'
const HUB_MCP_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

export function formatHubMcpToolName(serverSlug: string, rawToolName: string): string {
  return `${HUB_MCP_TOOL_PREFIX}${serverSlug}__${rawToolName}`
}

export function parseHubMcpToolName(
  prefixedName: string,
): { serverName: string; toolName: string } | null {
  if (!prefixedName.startsWith(HUB_MCP_TOOL_PREFIX)) return null
  const rest = prefixedName.slice(HUB_MCP_TOOL_PREFIX.length)
  const sep = rest.indexOf('__')
  if (sep <= 0) return null
  const serverName = rest.slice(0, sep)
  const toolName = rest.slice(sep + 2)
  if (!HUB_MCP_SLUG_RE.test(serverName) || toolName.length === 0) return null
  return { serverName, toolName }
}

export interface ConnectorProxyGrantInput {
  orgId: string
  userId: string
  conversationId: string
  runId: string
  connectorKey: string
  targetKind: ConnectorTargetKind
  appId?: string
  hubMcpServerNames?: string[]
  slug: string
  label: string
  planMode: boolean
  ip?: string | null
  ttlMs?: number
  token?: string
}

export interface ConnectorProxyGrant {
  orgId: string
  userId: string
  conversationId: string
  runId: string
  connectorKey: string
  targetKind: ConnectorTargetKind
  appId?: string
  hubMcpServerNames?: string[]
  slug: string
  label: string
  planMode: boolean
  ip: string | null
  expiresAt: number
}

export interface ConnectorApprovalHost {
  onPermissionRequest(event: Extract<StreamEvent, { type: 'permission.request' }>): void
  onPermissionCleared(requestId: string): void
}

export interface ConnectorApprovalOutcome {
  decision: 'allowed' | 'denied'
  reason: 'approved' | 'denied' | 'timeout' | 'revoked' | 'transport_disconnect'
  requestId: string
  waitedMs: number
}

export type ConnectorApprovalGate =
  | { kind: 'no_host' }
  | { kind: 'gone' }
  | {
      kind: 'pending'
      requestId: string
      promise: Promise<ConnectorApprovalOutcome>
      disconnect(): void
      isDisconnected(): boolean
    }

export interface IssuedConnectorProxyGrant {
  token: string
  revoke(): void
  bindHost(host: ConnectorApprovalHost): void
}

export interface ConnectorProxyRegistry {
  issueGrant(input: ConnectorProxyGrantInput): IssuedConnectorProxyGrant
  resolveGrant(token: string): ConnectorProxyGrant | null
  revokeGrant(token: string): boolean
  revokeForUser(orgId: string, userId: string): number
  revokeForConversation(orgId: string, conversationId: string): number
  revokeForApp(orgId: string, appId: string): number
  revokeAll(): void
  rememberTools(
    token: string,
    tools: readonly { name: string; description?: string; access?: 'read' | 'write' }[],
  ): void
  classifyTool(token: string, toolName: string): 'read' | 'write'
  /** False only when the grant's tools have been listed and this isn't one of them. */
  mayHaveTool(token: string, toolName: string): boolean
  /** How many connectors, this one included, the grant's run has attached. */
  countRunGrants(grant: ConnectorProxyGrant): number
  requestWriteApproval(
    token: string,
    input: { toolName: string; argsPreview?: Record<string, unknown> },
  ): ConnectorApprovalGate
  answerApproval(input: {
    orgId: string
    conversationId: string
    runId: string
    requestId: string
    optionId: string
  }): boolean | null
}

interface PendingConnectorApproval {
  requestId: string
  requestedAt: number
  timer: ReturnType<typeof setTimeout>
  resolve: (outcome: ConnectorApprovalOutcome) => void
  disconnected: boolean
}

interface ConnectorGrantEntry {
  grant: ConnectorProxyGrant
  host: ConnectorApprovalHost | null
  toolAccess: Map<string, 'read' | 'write'>
  pending: Map<string, PendingConnectorApproval>
}

function hashGrantToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

const liveRegistries = new Set<WeakRef<ConnectorProxyRegistry>>()

function forEachLiveRegistry(fn: (registry: ConnectorProxyRegistry) => number): number {
  let total = 0
  for (const ref of liveRegistries) {
    const reg = ref.deref()
    if (!reg) {
      liveRegistries.delete(ref)
      continue
    }
    total += fn(reg)
  }
  return total
}

export function revokeConnectorGrantsForUser(orgId: string, userId: string): number {
  return forEachLiveRegistry((reg) => reg.revokeForUser(orgId, userId))
}

export function revokeConnectorGrantsForConversation(
  orgId: string,
  conversationId: string,
): number {
  return forEachLiveRegistry((reg) => reg.revokeForConversation(orgId, conversationId))
}

export function revokeConnectorGrantsForApp(orgId: string, appId: string): number {
  return forEachLiveRegistry((reg) => reg.revokeForApp(orgId, appId))
}

export function revokeAllConnectorGrants(): void {
  forEachLiveRegistry((reg) => {
    reg.revokeAll()
    return 1
  })
}

export function createConnectorProxyRegistry(
  options: { approvalTimeoutMs?: number; now?: () => number } = {},
): ConnectorProxyRegistry {
  const grants = new Map<string, ConnectorGrantEntry>()
  const approvalTimeoutMs = options.approvalTimeoutMs ?? CONNECTOR_APPROVAL_TIMEOUT_MS
  const now = options.now ?? Date.now

  function settleRequest(
    entry: ConnectorGrantEntry,
    requestId: string,
    decision: 'allowed' | 'denied',
    reason: ConnectorApprovalOutcome['reason'],
  ): boolean {
    const pending = entry.pending.get(requestId)
    if (!pending) return false
    entry.pending.delete(requestId)
    clearTimeout(pending.timer)
    try {
      entry.host?.onPermissionCleared(requestId)
    } catch {
      /* ignore broken host */
    }
    pending.resolve({
      decision,
      reason,
      requestId,
      waitedMs: Math.max(0, now() - pending.requestedAt),
    })
    return true
  }

  function dropGrant(key: string): boolean {
    const entry = grants.get(key)
    if (!entry) return false
    grants.delete(key)
    for (const requestId of [...entry.pending.keys()]) {
      settleRequest(entry, requestId, 'denied', 'revoked')
    }
    return true
  }

  function pruneExpired(at: number): void {
    for (const [key, entry] of grants) {
      if (entry.grant.expiresAt <= at) dropGrant(key)
    }
  }

  function dropMatching(predicate: (grant: ConnectorProxyGrant) => boolean): number {
    let removed = 0
    for (const [key, entry] of [...grants]) {
      if (predicate(entry.grant) && dropGrant(key)) removed += 1
    }
    return removed
  }

  const registry: ConnectorProxyRegistry = {
    issueGrant(input) {
      const issuedAt = now()
      pruneExpired(issuedAt)
      const token = acceptLeasedGrantToken(input.token) ?? randomBytes(32).toString('base64url')
      const key = hashGrantToken(token)
      const ttl = input.ttlMs ?? DEFAULT_CONNECTOR_GRANT_TTL_MS
      grants.set(key, {
        grant: {
          orgId: input.orgId,
          userId: input.userId,
          conversationId: input.conversationId,
          runId: input.runId,
          connectorKey: input.connectorKey,
          targetKind: input.targetKind,
          ...(input.appId ? { appId: input.appId } : {}),
          ...(input.hubMcpServerNames && input.hubMcpServerNames.length > 0
            ? { hubMcpServerNames: [...input.hubMcpServerNames] }
            : {}),
          slug: input.slug,
          label: input.label,
          planMode: input.planMode,
          ip: input.ip ?? null,
          expiresAt: issuedAt + ttl,
        },
        host: null,
        toolAccess: new Map(),
        pending: new Map(),
      })
      let revoked = false
      return {
        token,
        revoke() {
          if (revoked) return
          revoked = true
          dropGrant(key)
        },
        bindHost(host) {
          const entry = grants.get(key)
          if (entry) entry.host = host
        },
      }
    },

    resolveGrant(token) {
      if (!token) return null
      const key = hashGrantToken(token)
      const entry = grants.get(key)
      if (!entry) return null
      if (entry.grant.expiresAt <= now()) {
        dropGrant(key)
        return null
      }
      return entry.grant
    },

    revokeGrant(token) {
      if (!token) return false
      return dropGrant(hashGrantToken(token))
    },

    revokeForUser(orgId, userId) {
      return dropMatching((g) => g.orgId === orgId && g.userId === userId)
    },

    revokeForConversation(orgId, conversationId) {
      return dropMatching((g) => g.orgId === orgId && g.conversationId === conversationId)
    },

    revokeForApp(orgId, appId) {
      return dropMatching((g) => g.orgId === orgId && g.appId === appId)
    },

    revokeAll() {
      for (const key of [...grants.keys()]) dropGrant(key)
    },

    rememberTools(token, tools) {
      const entry = token ? grants.get(hashGrantToken(token)) : undefined
      if (!entry) return
      for (const tool of tools) {
        if (!tool.name) continue
        entry.toolAccess.set(
          tool.name,
          tool.access ?? classifyActivepiecesTool(tool.name, tool.description),
        )
      }
    },

    classifyTool(token, toolName) {
      const entry = token ? grants.get(hashGrantToken(token)) : undefined
      const known = entry?.toolAccess.get(toolName)
      if (known) return known
      // Fail closed when tools/list was not cached yet.
      return classifyActivepiecesTool(toolName)
    },

    mayHaveTool(token, toolName) {
      const known = grants.get(hashGrantToken(token))?.toolAccess
      return !known?.size || known.has(toolName)
    },

    countRunGrants(grant) {
      let count = 0
      for (const { grant: g } of grants.values()) {
        if (g.orgId === grant.orgId && g.conversationId === grant.conversationId && g.runId === grant.runId) count += 1
      }
      return count
    },

    requestWriteApproval(token, input) {
      const entry = token ? grants.get(hashGrantToken(token)) : undefined
      if (!entry) return { kind: 'gone' }
      if (!entry.host) return { kind: 'no_host' }

      const requestId = `conn-${randomBytes(16).toString('base64url')}`
      const requestedAt = now()
      let resolve!: (outcome: ConnectorApprovalOutcome) => void
      const promise = new Promise<ConnectorApprovalOutcome>((r) => {
        resolve = r
      })
      const pending: PendingConnectorApproval = {
        requestId,
        requestedAt,
        timer: setTimeout(() => {
          settleRequest(entry, requestId, 'denied', 'timeout')
        }, approvalTimeoutMs),
        resolve,
        disconnected: false,
      }
      pending.timer.unref?.()
      entry.pending.set(requestId, pending)
      try {
        entry.host.onPermissionRequest({
          type: 'permission.request',
          id: requestId,
          tool: `${entry.grant.label} · ${input.toolName}`,
          options: CONNECTOR_APPROVAL_OPTIONS.map((o) => ({ ...o })),
          ...(input.argsPreview ? { args: input.argsPreview } : {}),
        })
      } catch {
        settleRequest(entry, requestId, 'denied', 'revoked')
        return { kind: 'no_host' }
      }
      return {
        kind: 'pending',
        requestId,
        promise,
        disconnect() {
          if (pending.disconnected) return
          pending.disconnected = true
          settleRequest(entry, requestId, 'denied', 'transport_disconnect')
        },
        isDisconnected() {
          return pending.disconnected
        },
      }
    },

    answerApproval(input) {
      for (const entry of grants.values()) {
        const g = entry.grant
        if (
          g.orgId !== input.orgId ||
          g.conversationId !== input.conversationId ||
          g.runId !== input.runId
        ) {
          continue
        }
        if (!entry.pending.has(input.requestId)) continue
        if (input.optionId === CONNECTOR_ALLOW_OPTION) {
          return settleRequest(entry, input.requestId, 'allowed', 'approved')
        }
        if (input.optionId === CONNECTOR_DENY_OPTION) {
          return settleRequest(entry, input.requestId, 'denied', 'denied')
        }
        return false
      }
      return null
    },
  }

  liveRegistries.add(new WeakRef(registry))
  return registry
}

/* ------------------------------------------------------------------------- */
/* Built-in Microsoft 365 Graph tools (used when Entra app has no mcpUrl)    */
/* ------------------------------------------------------------------------- */

export interface M365ToolDefinition {
  name: string
  description: string
  access: 'read' | 'write'
  inputSchema: Record<string, unknown>
}

export const M365_GRAPH_TOOLS: readonly M365ToolDefinition[] = [
  {
    name: 'm365_list_messages',
    description:
      'List recent emails from the signed-in user\'s Microsoft 365 Outlook mailbox (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        top: { type: 'integer', minimum: 1, maximum: 25, description: 'Number of messages (1-25, default 10).' },
        search: { type: 'string', description: 'Optional Microsoft Graph search query.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'm365_read_message',
    description: 'Read one Outlook email by its Microsoft Graph message ID (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        messageId: { type: 'string', description: 'Microsoft Graph message ID.' },
      },
      required: ['messageId'],
      additionalProperties: false,
    },
  },
  {
    name: 'm365_list_events',
    description: 'List upcoming events from the signed-in user\'s Outlook calendar (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        top: { type: 'integer', minimum: 1, maximum: 25, description: 'Number of events (1-25, default 10).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'm365_list_files',
    description: 'List or search files in the signed-in user\'s OneDrive (read-only).',
    access: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional search term; omit to list recent/root files.' },
        top: { type: 'integer', minimum: 1, maximum: 25, description: 'Maximum files to return (1-25, default 15).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'm365_send_mail',
    description:
      'Send an email from the signed-in user\'s Outlook mailbox (write action; requires explicit user approval in chat).',
    access: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Recipient email address.' },
        subject: { type: 'string', description: 'Email subject line (max 250 chars).' },
        body: { type: 'string', description: 'Plain-text email body (max 8000 chars).' },
      },
      required: ['to', 'subject', 'body'],
      additionalProperties: false,
    },
  },
]

function clampTop(raw: unknown, fallback: number, max = 25): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.max(1, Math.min(max, Math.trunc(raw)))
}

async function graphFetchJson(
  url: string,
  init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string },
  fetchFn?: typeof fetch,
): Promise<{ status: number; ok: boolean; json: unknown }> {
  const res = fetchFn
    ? await fetchFn(url, {
        method: init.method,
        headers: init.headers,
        ...(init.body ? { body: init.body } : {}),
        redirect: 'manual',
      })
    : await ssrfSafeFetch(url, {
        method: init.method,
        headers: init.headers,
        ...(init.body ? { body: init.body } : {}),
        policy: 'public',
        label: 'Microsoft Graph API',
        maxResponseBytes: M365_MAX_RESPONSE_BYTES,
      })
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`Microsoft Graph unexpectedly redirected (HTTP ${res.status})`)
  }
  const text = await res.text()
  if (Buffer.byteLength(text, 'utf8') > M365_MAX_RESPONSE_BYTES) {
    throw new Error('Microsoft Graph response exceeded size limit')
  }
  let json: unknown = null
  if (text.trim()) {
    try {
      json = JSON.parse(text)
    } catch {
      json = { raw: text.slice(0, 1000) }
    }
  }
  return { status: res.status, ok: res.ok, json }
}

/** Execute one built-in Microsoft 365 Graph tool with the caller's delegated Entra token. */
export async function callM365GraphTool(
  accessToken: string,
  tokenType: string,
  toolName: string,
  args: Record<string, unknown>,
  fetchFn?: typeof fetch,
): Promise<unknown> {
  const headers: Record<string, string> = {
    authorization: `${tokenType} ${accessToken}`,
    accept: 'application/json',
  }

  switch (toolName) {
    case 'm365_list_messages': {
      const top = clampTop(args.top, 10)
      const search = typeof args.search === 'string' ? args.search.trim().slice(0, 200) : ''
      const params = new URLSearchParams({
        $top: String(top),
        $select: 'id,subject,from,receivedDateTime,isRead,bodyPreview',
      })
      if (search) {
        params.set('$search', `"${search.replace(/"/g, '')}"`)
        headers.ConsistencyLevel = 'eventual'
      } else {
        params.set('$orderby', 'receivedDateTime DESC')
      }
      const res = await graphFetchJson(
        `${M365_GRAPH_BASE}/me/messages?${params.toString()}`,
        { method: 'GET', headers },
        fetchFn,
      )
      if (!res.ok) throw new Error(`Microsoft Graph returned HTTP ${res.status}`)
      return res.json
    }

    case 'm365_read_message': {
      const messageId = typeof args.messageId === 'string' ? args.messageId.trim() : ''
      if (!messageId || !M365_MESSAGE_ID_RE.test(messageId)) {
        throw new Error('messageId must be a valid Microsoft Graph message ID')
      }
      const params = new URLSearchParams({
        $select: 'id,subject,from,toRecipients,receivedDateTime,body',
      })
      const res = await graphFetchJson(
        `${M365_GRAPH_BASE}/me/messages/${encodeURIComponent(messageId)}?${params.toString()}`,
        {
          method: 'GET',
          headers: { ...headers, Prefer: 'outlook.body-content-type="text"' },
        },
        fetchFn,
      )
      if (!res.ok) throw new Error(`Microsoft Graph returned HTTP ${res.status}`)
      return res.json
    }

    case 'm365_list_events': {
      const top = clampTop(args.top, 10)
      const params = new URLSearchParams({
        $top: String(top),
        $select: 'id,subject,start,end,location,organizer',
        $orderby: 'start/dateTime ASC',
      })
      const res = await graphFetchJson(
        `${M365_GRAPH_BASE}/me/events?${params.toString()}`,
        { method: 'GET', headers },
        fetchFn,
      )
      if (!res.ok) throw new Error(`Microsoft Graph returned HTTP ${res.status}`)
      return res.json
    }

    case 'm365_list_files': {
      const top = clampTop(args.top, 15)
      const query = typeof args.query === 'string' ? args.query.trim().slice(0, 120) : ''
      const params = new URLSearchParams({
        $top: String(top),
        $select: 'id,name,size,lastModifiedDateTime,webUrl,folder,file',
      })
      const endpoint = query
        ? `${M365_GRAPH_BASE}/me/drive/root/search(q='${encodeURIComponent(query.replace(/'/g, ''))}')?${params.toString()}`
        : `${M365_GRAPH_BASE}/me/drive/root/children?${params.toString()}`
      const res = await graphFetchJson(endpoint, { method: 'GET', headers }, fetchFn)
      if (!res.ok) throw new Error(`Microsoft Graph returned HTTP ${res.status}`)
      return res.json
    }

    case 'm365_send_mail': {
      const to = typeof args.to === 'string' ? args.to.trim() : ''
      const subject = typeof args.subject === 'string' ? args.subject.trim() : ''
      const body = typeof args.body === 'string' ? args.body : ''
      if (!to || !to.includes('@') || to.length > 254) {
        throw new Error('to must be a valid recipient email address')
      }
      if (!subject || subject.length > 250) {
        throw new Error('subject must be 1-250 characters')
      }
      if (!body.trim() || body.length > 8_000) {
        throw new Error('body must be 1-8000 characters')
      }
      const res = await graphFetchJson(
        `${M365_GRAPH_BASE}/me/sendMail`,
        {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            message: {
              subject,
              body: { contentType: 'Text', content: body },
              toRecipients: [{ emailAddress: { address: to } }],
            },
            saveToSentItems: true,
          }),
        },
        fetchFn,
      )
      if (!res.ok) throw new Error(`Microsoft Graph sendMail returned HTTP ${res.status}`)
      return { sent: true, to, subject }
    }

    default:
      throw new Error(`Unknown Microsoft 365 tool: ${toolName}`)
  }
}
