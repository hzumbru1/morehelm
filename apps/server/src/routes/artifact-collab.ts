/**
 * Real-time collaborative artifact WebSocket room & inline comment / `@ai`
 * targeted patching routes:
 *
 *   WS     /api/artifacts/:id/collab
 *   POST   /api/artifacts/:id/collab/ai-edit
 *   GET    /api/artifacts/:id/comments
 *   POST   /api/artifacts/:id/comments
 *   PATCH  /api/artifacts/:id/comments/:commentId
 *   DELETE /api/artifacts/:id/comments/:commentId
 *   POST   /api/artifacts/:id/comments/:commentId/ask-ai
 *   POST   /api/artifacts/:id/comments/:commentId/apply
 *
 * Security model (matching `routes/terminal.ts` & `routes/desktop-stream.ts`):
 *   - WebSocket upgrades authenticate session + org membership + artifact
 *     visibility in `preValidation` BEFORE upgrading, and re-verify both on
 *     incoming frames (5s cache) and periodically on an uncached timer against
 *     the session's absolute `expires_at` so logout, offboarding, artifact
 *     deletion, or revoking `org_editable` immediately tears down or downgrades
 *     live sockets.
 *   - Every comment route scopes strictly by `(org_id, artifact_id)` after
 *     passing `requireVisibleArtifactRow`. Deleting a comment is restricted to
 *     the comment's author or the artifact creator; applying an AI proposal
 *     requires artifact edit permission (`creator` or `org_editable = 1`).
 */
import { createHash } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { WebSocket } from 'ws'
import {
  ARTIFACT_COMMENT_ANCHOR_KINDS,
  MAX_ARTIFACT_COMMENT_ANCHOR_REF_LENGTH,
  MAX_ARTIFACT_COMMENT_BODY_LENGTH,
  MAX_ARTIFACT_COMMENT_QUOTE_LENGTH,
  MAX_RICH_ARTIFACT_CONTENT_LENGTH,
  MAX_SHEET_COLUMNS,
  MAX_SHEET_ROWS,
  parseCsv,
  parseDocumentLineRange,
  parseSheetRangeRef,
  threeWayMergeLines,
  firstConcreteAllowedModel,
  isModelAllowedByPolicy,
  type ArtifactAiCellUpdate,
  type ArtifactAiEditMode,
  type ArtifactCollabClientFrame,
  type ArtifactComment,
  type ArtifactCommentAnchorKind,
  type ArtifactPresenceCursor,
  type HarnessId,
  type RichArtifact,
  type RichArtifactKind,
  type StreamEvent,
  type Usage,
} from '@morehelm/shared'
import type {} from '@fastify/websocket'
import type { Db } from '../db.js'
import { newId, nowIso } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  HttpError,
  NotFoundError,
  UnauthorizedError,
  readSessionToken,
  requireSession,
  sendError,
} from '../tenancy.js'
import {
  appendRichArtifactVersion,
  assertModel3dBlobReferencesAllowed,
  getRichArtifactDetail,
  validateRichArtifactContent,
  type RichArtifactRow,
} from '../rich-artifacts.js'
import {
  canSeeArtifactConversation,
  hidePrivateProject,
  isArtifactEditable,
  requireVisibleArtifactRow,
} from './artifacts.js'
import {
  ArtifactCollabHub,
  buildAskAiPatchPrompt,
  buildMockAiPatchReply,
  buildProposedArtifactContent,
  createArtifactCollabHub,
  decodeAiProposalContent,
  encodeAiProposalContent,
  extractAiPatchFromReply,
  rowToArtifactComment,
  type ArtifactCommentRow,
  type AskAiPromptContext,
} from '../artifact-collab.js'
import {
  CONVERSATION_HARNESSES,
  parseConversationModel,
  type ConversationRow,
} from './conversations.js'
import {
  attachSharedModelForRun,
  resolveHarnessOptions,
  resolveHubOrigin,
} from './chat.js'
import { loadDeviceForUse, type DeviceAccessRow } from '../device-access.js'
import { SANDBOX_REQUIRED_ERROR, effectiveDeviceSandboxMode } from '../sandbox-policy.js'
import {
  createHarness,
  isMockHarnessEnabled,
  MOCK_HARNESS_DISABLED,
  type CreateHarnessOptions,
} from '../harness.js'
import { getOrgGovernancePolicy, reserveUserQuotaRun } from '../org-governance.js'
import { recordUsageEvent, reserveQuotaRun } from '../usage-quota.js'
import {
  FixedWindowRateLimiter,
  RATE_LIMITED_ERROR,
  enforceUserRateLimit,
} from '../rate-limit.js'
import type { DnsLookupFn } from '../ssrf.js'
import type { SharedModelProxyRegistry } from '../shared-models.js'

export const ARTIFACT_COLLAB_WS_PATH = '/api/artifacts/:id/collab'

const WS_OPEN = 1
const CLOSE_POLICY_VIOLATION = 1008
const DEFAULT_REAUTH_CACHE_MS = 5_000
const AUTH_REVOKED_MESSAGE = 'artifact collab session expired or revoked'
const MAX_WS_FRAME_CHARS = MAX_RICH_ARTIFACT_CONTENT_LENGTH + 32_768
/** Largest collab frame on the wire: a JavaScript character takes at most three UTF-8 bytes. */
export const MAX_ARTIFACT_COLLAB_FRAME_BYTES = MAX_WS_FRAME_CHARS * 3
const ASK_AI_TIMEOUT_MS = 90_000

export type ArtifactAskAiRunner = (input: {
  orgId: string
  userId: string
  artifactId: string
  commentId: string
  prompt: string
  context: AskAiPromptContext
  model: string | null
  deviceId: string | null
  harness: HarnessId
}) => Promise<string>

export interface ArtifactCollabRouteDeps {
  collabHub?: ArtifactCollabHub
  activeOrgRuns?: Map<string, number>
  activeUserRuns?: Map<string, number>
  sharedModelProxy?: SharedModelProxyRegistry
  mcpDnsLookup?: DnsLookupFn
  isRestoring?: () => boolean
  /** Injectable test seam for deterministic `@ai` patch proposals. */
  askAiRunner?: ArtifactAskAiRunner
  /** Override periodic re-authorization cadence (ms) for fast WebSocket tests. */
  reauthIntervalMs?: number
}

interface CollabAuthorization {
  orgId: string
  userId: string
  userName: string
  userEmail: string
  row: RichArtifactRow
  canEdit: boolean
  expiresAtMs: number
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function readArtifactId(request: FastifyRequest): string {
  const raw = (request.params as { id?: unknown } | undefined)?.id
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new HttpError(400, 'artifact id is required')
  }
  return raw
}

function readCommentId(request: FastifyRequest): string {
  const raw = (request.params as { commentId?: unknown } | undefined)?.commentId
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new BadRequestError('commentId is required')
  }
  return raw
}

const COMMENT_SELECT = `
  SELECT c.id, c.org_id, c.artifact_id, c.parent_id, c.author_user_id,
         c.anchor_kind, c.anchor_ref, c.anchor_quote, c.body, c.status,
         c.ai_proposed_content, c.ai_summary,
         c.created_at, c.updated_at, c.resolved_at,
         u.name AS author_name, u.email AS author_email
    FROM artifact_comments c
    LEFT JOIN users u ON u.id = c.author_user_id`

async function requireSessionExpiry(db: Db, request: FastifyRequest): Promise<number> {
  const token = readSessionToken(request)
  if (!token) throw new UnauthorizedError()
  const tokenHash = createHash('sha256').update(token).digest('hex')
  const row = await db.get<{ expires_at: string }>(
    'SELECT expires_at FROM sessions WHERE token_hash = $1',
    [tokenHash],
  )
  const expiresAtMs = row ? Date.parse(row.expires_at) : Number.NaN
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    throw new UnauthorizedError()
  }
  return expiresAtMs
}

async function requireCollabAuthorization(
  db: Db,
  request: FastifyRequest,
): Promise<CollabAuthorization> {
  const session = await requireSession(db, request)
  const row = await requireVisibleArtifactRow(db, session, readArtifactId(request))
  const expiresAtMs = await requireSessionExpiry(db, request)
  return {
    orgId: session.org.id,
    userId: session.user.id,
    userName: session.user.name,
    userEmail: session.user.email,
    row,
    canEdit: isArtifactEditable(row, session.user.id),
    expiresAtMs,
  }
}

function createCollabReauthorization(
  db: Db,
  request: FastifyRequest,
  socket: WebSocket,
  initial: CollabAuthorization,
  reauthMs: number,
  onPermissionsChange: (canEdit: boolean, orgEditable: boolean) => void,
  onRevoke: () => void,
): () => Promise<CollabAuthorization | null> {
  let cachedAt = Date.now()
  let current = initial
  let revoked = false
  let inFlight: Promise<CollabAuthorization | null> | null = null

  const revoke = (): void => {
    if (revoked) return
    revoked = true
    onRevoke()
    try {
      if (socket.readyState === WS_OPEN) {
        socket.send(JSON.stringify({ type: 'error', message: AUTH_REVOKED_MESSAGE }))
        socket.close(CLOSE_POLICY_VIOLATION, AUTH_REVOKED_MESSAGE)
      }
    } catch {
      // Already closed.
    }
  }

  const check = (): Promise<CollabAuthorization | null> => {
    if (revoked || socket.readyState !== WS_OPEN) return Promise.resolve(null)
    if (Date.now() >= current.expiresAtMs) {
      revoke()
      return Promise.resolve(null)
    }
    if (Date.now() - cachedAt < reauthMs) return Promise.resolve(current)
    if (inFlight) return inFlight

    inFlight = requireCollabAuthorization(db, request)
      .then((next) => {
        if (revoked || socket.readyState !== WS_OPEN) return null
        if (Date.now() >= next.expiresAtMs) {
          revoke()
          return null
        }
        const permChanged =
          next.canEdit !== current.canEdit || next.row.org_editable !== current.row.org_editable
        current = next
        cachedAt = Date.now()
        if (permChanged) {
          onPermissionsChange(next.canEdit, next.row.org_editable === 1)
        }
        return next
      })
      .catch(() => {
        revoke()
        return null
      })
      .finally(() => {
        inFlight = null
      })
    return inFlight
  }

  const timer = setInterval(() => {
    cachedAt = 0
    void check()
  }, reauthMs)
  timer.unref?.()
  socket.once('close', () => {
    revoked = true
    clearInterval(timer)
  })
  return check
}

function rawToString(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (Buffer.isBuffer(raw)) return raw.toString('utf8')
  if (Array.isArray(raw)) return Buffer.concat(raw as Buffer[]).toString('utf8')
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8')
  return String(raw)
}

function parseCursor(raw: unknown): ArtifactPresenceCursor | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (obj.kind === 'document') {
    const startLine = typeof obj.startLine === 'number' && Number.isInteger(obj.startLine) ? Math.max(1, obj.startLine) : null
    const endLine = typeof obj.endLine === 'number' && Number.isInteger(obj.endLine) ? Math.max(1, obj.endLine) : startLine
    if (startLine === null || endLine === null) return undefined
    const quote = typeof obj.quote === 'string' ? obj.quote.slice(0, 200) : undefined
    return {
      kind: 'document',
      startLine: Math.min(startLine, endLine),
      endLine: Math.max(startLine, endLine),
      ...(quote ? { quote } : {}),
    }
  }
  if (obj.kind === 'sheet') {
    const row = typeof obj.row === 'number' && Number.isInteger(obj.row) && obj.row >= 0 ? obj.row : null
    const col = typeof obj.col === 'number' && Number.isInteger(obj.col) && obj.col >= 0 ? obj.col : null
    if (row === null || col === null) return undefined
    const endRow = typeof obj.endRow === 'number' && Number.isInteger(obj.endRow) && obj.endRow >= 0 ? obj.endRow : undefined
    const endCol = typeof obj.endCol === 'number' && Number.isInteger(obj.endCol) && obj.endCol >= 0 ? obj.endCol : undefined
    const ref = typeof obj.ref === 'string' ? obj.ref.slice(0, 40) : undefined
    const sheetIndex =
      typeof obj.sheetIndex === 'number' &&
      Number.isInteger(obj.sheetIndex) &&
      obj.sheetIndex >= 0 &&
      obj.sheetIndex <= 256
        ? obj.sheetIndex
        : undefined
    const sheetName =
      typeof obj.sheetName === 'string' && obj.sheetName.trim()
        ? obj.sheetName.trim().slice(0, 64)
        : undefined
    return {
      kind: 'sheet',
      row,
      col,
      ...(endRow !== undefined ? { endRow } : {}),
      ...(endCol !== undefined ? { endCol } : {}),
      ...(ref ? { ref } : {}),
      ...(sheetIndex !== undefined ? { sheetIndex } : {}),
      ...(sheetName ? { sheetName } : {}),
    } as ArtifactPresenceCursor
  }
  if (obj.kind === 'slides') {
    const slideIndex = typeof obj.slideIndex === 'number' && Number.isInteger(obj.slideIndex) && obj.slideIndex >= 0 ? obj.slideIndex : null
    if (slideIndex === null) return undefined
    return { kind: 'slides', slideIndex }
  }
  if (obj.kind === 'app') {
    const selector = typeof obj.selector === 'string' && obj.selector.trim() ? obj.selector.trim().slice(0, 160) : undefined
    const pinRef = typeof obj.pinRef === 'string' && obj.pinRef.trim() ? obj.pinRef.trim().slice(0, 80) : undefined
    return {
      kind: 'app',
      ...(selector ? { selector } : {}),
      ...(pinRef ? { pinRef } : {}),
    } as ArtifactPresenceCursor
  }
  if (obj.kind === 'svg') {
    const target = typeof obj.target === 'string' && obj.target.trim() ? obj.target.trim().slice(0, 160) : undefined
    const pinRef = typeof obj.pinRef === 'string' && obj.pinRef.trim() ? obj.pinRef.trim().slice(0, 80) : undefined
    return {
      kind: 'svg',
      ...(target ? { target } : {}),
      ...(pinRef ? { pinRef } : {}),
    } as ArtifactPresenceCursor
  }
  if (obj.kind === 'chart') {
    const series = typeof obj.series === 'string' && obj.series.trim() ? obj.series.trim().slice(0, 160) : undefined
    return series ? { kind: 'chart', series } : { kind: 'chart' }
  }
  if (obj.kind === 'model3d') {
    const partId = typeof obj.partId === 'string' && obj.partId.trim() ? obj.partId.trim().slice(0, 160) : undefined
    const parameter = typeof obj.parameter === 'string' && obj.parameter.trim() ? obj.parameter.trim().slice(0, 160) : undefined
    return {
      kind: 'model3d',
      ...(partId ? { partId } : {}),
      ...(parameter ? { parameter } : {}),
    }
  }
  return undefined
}

function defaultCursorForAnchor(
  kind: RichArtifactKind,
  anchorKind: ArtifactCommentAnchorKind,
  anchorRef?: string,
  anchorQuote?: string,
): ArtifactPresenceCursor {
  if (kind === 'sheet' && anchorKind === 'sheet_range' && anchorRef) {
    const parsed = parseSheetRangeRef(anchorRef)
    if (parsed) {
      return {
        kind: 'sheet',
        row: parsed.startRow,
        col: parsed.startCol,
        endRow: parsed.endRow,
        endCol: parsed.endCol,
        ref: anchorRef.slice(0, 40),
      }
    }
  }
  if (anchorKind === 'document_lines' && anchorRef) {
    const parsed = parseDocumentLineRange(anchorRef)
    if (parsed) {
      const quote = anchorQuote ? anchorQuote.slice(0, 200) : undefined
      return {
        kind: 'document',
        startLine: parsed.startLine,
        endLine: parsed.endLine,
        ...(quote ? { quote } : {}),
      }
    }
  }
  if (kind === 'sheet') return { kind: 'sheet', row: 0, col: 0 }
  if (kind === 'slides') return { kind: 'slides', slideIndex: 0 }
  if (kind === 'app') return { kind: 'app' }
  if (kind === 'model3d') return { kind: 'model3d' }
  return { kind: 'document', startLine: 1, endLine: 1 }
}

function sheetReplacementToCells(
  anchorRef: string,
  replacementCsv: string,
): ArtifactAiCellUpdate[] | null {
  const range = parseSheetRangeRef(anchorRef)
  if (!range) return null
  let patchGrid: string[][]
  try {
    patchGrid = parseCsv(replacementCsv)
  } catch {
    return null
  }
  const cells: ArtifactAiCellUpdate[] = []
  const expectedRows = range.endRow - range.startRow + 1
  const expectedCols = range.endCol - range.startCol + 1
  for (let dr = 0; dr < expectedRows; dr += 1) {
    const patchRow = patchGrid[dr]
    if (!patchRow) continue
    for (let dc = 0; dc < expectedCols; dc += 1) {
      if (dc < patchRow.length) {
        cells.push({
          row: range.startRow + dr,
          col: range.startCol + dc,
          value: patchRow[dc] ?? '',
        })
      }
    }
  }
  return cells.length > 0 ? cells : null
}

function parseAiEditCells(raw: unknown): ArtifactAiCellUpdate[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new BadRequestError('cells must be a non-empty array of { row, col, value }')
  }
  if (raw.length > 10_000) {
    throw new BadRequestError('cells array exceeds 10000 updates')
  }
  const parsed: ArtifactAiCellUpdate[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new BadRequestError('each cell entry must be an object with row, col, and value')
    }
    const rec = item as Record<string, unknown>
    if (
      typeof rec.row !== 'number' ||
      !Number.isInteger(rec.row) ||
      typeof rec.col !== 'number' ||
      !Number.isInteger(rec.col) ||
      typeof rec.value !== 'string'
    ) {
      throw new BadRequestError('each cell entry requires integer row, integer col, and string value')
    }
    parsed.push({ row: rec.row, col: rec.col, value: rec.value })
  }
  return parsed
}

function parseClientFrame(raw: unknown): ArtifactCollabClientFrame | null {
  const text = rawToString(raw)
  if (text.length > MAX_WS_FRAME_CHARS) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const frame = parsed as Record<string, unknown>
  switch (frame.type) {
    case 'ping':
      return { type: 'ping' }
    case 'checkpoint':
      return { type: 'checkpoint' }
    case 'presence': {
      const status =
        frame.status === 'viewing' || frame.status === 'editing' ? frame.status : undefined
      const cursor = parseCursor(frame.cursor)
      return { type: 'presence', status, cursor }
    }
    case 'cell.set': {
      if (
        typeof frame.row !== 'number' ||
        typeof frame.col !== 'number' ||
        typeof frame.value !== 'string' ||
        typeof frame.ts !== 'number' ||
        typeof frame.clientId !== 'string'
      ) {
        return null
      }
      return {
        type: 'cell.set',
        row: frame.row,
        col: frame.col,
        value: frame.value,
        ts: frame.ts,
        clientId: frame.clientId,
      }
    }
    case 'doc.patch': {
      if (typeof frame.baseRevision !== 'number' || typeof frame.content !== 'string') {
        return null
      }
      return {
        type: 'doc.patch',
        baseRevision: frame.baseRevision,
        content: frame.content,
        clientId: typeof frame.clientId === 'string' ? frame.clientId.slice(0, 64) : undefined,
      }
    }
    default:
      return null
  }
}

function validateAnchor(
  anchorKind: unknown,
  anchorRef: unknown,
  anchorQuote: unknown,
): {
  anchorKind: ArtifactCommentAnchorKind
  anchorRef: string | null
  anchorQuote: string | null
} {
  const kind: ArtifactCommentAnchorKind =
    anchorKind === undefined || anchorKind === null
      ? 'general'
      : ARTIFACT_COMMENT_ANCHOR_KINDS.includes(anchorKind as ArtifactCommentAnchorKind)
        ? (anchorKind as ArtifactCommentAnchorKind)
        : (() => {
            throw new BadRequestError(
              `anchorKind must be one of: ${ARTIFACT_COMMENT_ANCHOR_KINDS.join(', ')}`,
            )
          })()

  let ref: string | null = null
  if (anchorRef !== undefined && anchorRef !== null && anchorRef !== '') {
    if (typeof anchorRef !== 'string') throw new BadRequestError('anchorRef must be a string')
    const trimmed = anchorRef.trim()
    if (trimmed.length > MAX_ARTIFACT_COMMENT_ANCHOR_REF_LENGTH) {
      throw new BadRequestError(
        `anchorRef exceeds ${MAX_ARTIFACT_COMMENT_ANCHOR_REF_LENGTH} characters`,
      )
    }
    if (kind === 'document_lines' && !parseDocumentLineRange(trimmed)) {
      throw new BadRequestError('anchorRef for document_lines must be formatted like L10 or L10-L15')
    }
    if (kind === 'sheet_range' && !parseSheetRangeRef(trimmed)) {
      throw new BadRequestError(
        `anchorRef for sheet_range must be a valid cell or range within ${MAX_SHEET_ROWS} rows and ${MAX_SHEET_COLUMNS} columns (e.g. B2 or B2:D6)`,
      )
    }
    ref = trimmed
  } else if (kind === 'document_lines' || kind === 'sheet_range') {
    throw new BadRequestError(`anchorRef is required when anchorKind is ${kind}`)
  }

  let quote: string | null = null
  if (anchorQuote !== undefined && anchorQuote !== null && anchorQuote !== '') {
    if (typeof anchorQuote !== 'string') throw new BadRequestError('anchorQuote must be a string')
    quote = anchorQuote.trim().slice(0, MAX_ARTIFACT_COMMENT_QUOTE_LENGTH) || null
  }

  return { anchorKind: kind, anchorRef: ref, anchorQuote: quote }
}

export function registerArtifactCollabRoutes(
  app: FastifyInstance,
  db: Db,
  deps: ArtifactCollabRouteDeps = {},
): ArtifactCollabHub {
  const collabHub = deps.collabHub ?? createArtifactCollabHub()
  const activeOrgRuns = deps.activeOrgRuns ?? new Map<string, number>()
  const activeUserRuns = deps.activeUserRuns ?? new Map<string, number>()
  const reauthMs = deps.reauthIntervalMs ?? DEFAULT_REAUTH_CACHE_MS
  const wsUpgradeLimiter = new FixedWindowRateLimiter({ max: 120, windowMs: 60_000 })

  /* ---------------------------------------------- Live WebSocket room -- */
  app.get<{ Params: { id: string } }>(
    ARTIFACT_COLLAB_WS_PATH,
    {
      websocket: true,
      preValidation: async (request, reply) => {
        const ip =
          typeof request.ip === 'string' && request.ip.trim().length > 0
            ? request.ip.trim()
            : 'unknown'
        const decision = wsUpgradeLimiter.check(`${ip}|artifact_collab.ws`)
        if (!decision.allowed) {
          void reply
            .code(429)
            .header('retry-after', String(decision.retryAfterSeconds))
            .send({ error: RATE_LIMITED_ERROR })
          return reply
        }
        const session = await requireSession(db, request)
        await requireVisibleArtifactRow(db, session, readArtifactId(request))
      },
    },
    async (socket, request) => {
      const closeRevoked = () => {
        try {
          socket.send(JSON.stringify({ type: 'error', message: AUTH_REVOKED_MESSAGE }))
          socket.close(CLOSE_POLICY_VIOLATION, AUTH_REVOKED_MESSAGE)
        } catch {
          // Already closed.
        }
      }
      try {
        const session = await requireSession(db, request)
        const artifactRow = await requireVisibleArtifactRow(db, session, readArtifactId(request))
        const expiresAtMs = await requireSessionExpiry(db, request)

        const auth: CollabAuthorization = {
          orgId: session.org.id,
          userId: session.user.id,
          userName: session.user.name,
          userEmail: session.user.email,
          row: artifactRow,
          canEdit: isArtifactEditable(artifactRow, session.user.id),
          expiresAtMs,
        }

        const detail = await getRichArtifactDetail(db, auth.orgId, artifactRow.id, {
          viewerUserId: auth.userId,
        })
        if (!detail) {
          try {
            socket.close(CLOSE_POLICY_VIOLATION, 'artifact not found')
          } catch {
            // Already closed.
          }
          return
        }

        const clientId = newId()
        const artifactId = artifactRow.id
        const orgId = auth.orgId

        const persistVersion = async (
          content: string,
        ): Promise<{ version: number; updatedAt: string } | null> => {
          const latestSession = await requireSession(db, request)
          const latestRow = await requireVisibleArtifactRow(db, latestSession, artifactId)
          if (!isArtifactEditable(latestRow, latestSession.user.id)) return null
          if (latestRow.kind === 'model3d') {
            await assertModel3dBlobReferencesAllowed(
              db,
              latestSession.org.id,
              latestSession.user.id,
              latestRow.id,
              content,
            )
          }
          const saved = await appendRichArtifactVersion(
            db,
            latestSession.org.id,
            latestRow.id,
            content,
            latestSession.user.id,
          )
          if (!saved) return null
          return { version: saved.currentVersion, updatedAt: saved.updatedAt }
        }

        const joined = collabHub.join({
          orgId,
          artifactId,
          kind: auth.row.kind,
          persistedVersion: detail.currentVersion,
          content: detail.content,
          orgEditable: auth.row.org_editable === 1,
          clientId,
          userId: auth.userId,
          userName: auth.userName,
          userEmail: auth.userEmail,
          canEdit: auth.canEdit,
          socket,
          persistVersion,
          recheckVisibility: async () => {
            try {
              const next = await requireCollabAuthorization(db, request)
              return {
                visible: true,
                canEdit: next.canEdit,
                orgEditable: next.row.org_editable === 1,
              }
            } catch {
              return { visible: false, canEdit: false, orgEditable: false }
            }
          },
        })
        if (!joined.accepted) {
          try {
            socket.send(JSON.stringify({ type: 'error', message: joined.error ?? 'room unavailable' }))
            socket.close(CLOSE_POLICY_VIOLATION, joined.error ?? 'room unavailable')
          } catch {
            // Already closed.
          }
          return
        }

        let left = false
        const leaveOnce = () => {
          if (left) return
          left = true
          collabHub.leave(orgId, artifactId, clientId)
        }

        const reauthorize = createCollabReauthorization(
          db,
          request,
          socket,
          auth,
          reauthMs,
          (canEdit, orgEditable) => {
            collabHub.updatePeerPermission(orgId, artifactId, clientId, canEdit, orgEditable)
          },
          leaveOnce,
        )

        let actions = Promise.resolve()
        socket.on('message', (raw, isBinary) => {
          if (isBinary) return
          actions = actions
            .then(async () => {
              const latest = await reauthorize()
              if (!latest || left || socket.readyState !== WS_OPEN) return
              const frame = parseClientFrame(raw)
              if (!frame) {
                try {
                  socket.send(JSON.stringify({ type: 'error', message: 'invalid collab frame' }))
                } catch {
                  // ignore
                }
                return
              }
              if (frame.type === 'ping') {
                try {
                  socket.send(JSON.stringify({ type: 'pong' }))
                } catch {
                  // ignore
                }
                return
              }
              if (frame.type === 'presence') {
                collabHub.updatePresence(orgId, artifactId, clientId, frame.status, frame.cursor)
                return
              }
              if (frame.type === 'cell.set') {
                collabHub.applyCellSet(orgId, artifactId, clientId, frame)
                return
              }
              if (frame.type === 'doc.patch') {
                if (auth.row.kind === 'model3d') {
                  try {
                    socket.send(
                      JSON.stringify({
                        type: 'error',
                        message:
                          'direct text patching is not supported for 3D models; use parametric rebuilds or morehelm-cad',
                      }),
                    )
                  } catch {
                    // ignore
                  }
                  return
                }
                collabHub.applyDocPatch(orgId, artifactId, clientId, frame)
                return
              }
              if (frame.type === 'checkpoint') {
                if (!latest.canEdit) {
                  try {
                    socket.send(JSON.stringify({ type: 'error', message: 'this artifact is read-only' }))
                  } catch {
                    // ignore
                  }
                  return
                }
                await collabHub.flushCheckpoint(orgId, artifactId)
              }
            })
            .catch(() => undefined)
        })

        socket.on('close', leaveOnce)
        socket.on('error', leaveOnce)
      } catch {
        closeRevoked()
      }
    },
  )

  /* ------------------------------------------ Inline anchored comments -- */
  app.get('/api/artifacts/:id/comments', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireVisibleArtifactRow(db, session, readArtifactId(request))
      const rows = await db.all<ArtifactCommentRow>(
        `${COMMENT_SELECT}
         WHERE c.org_id = $1 AND c.artifact_id = $2
         ORDER BY c.created_at ASC, c.id ASC`,
        [session.org.id, row.id],
      )
      return reply.send(rows.map(rowToArtifactComment))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/artifacts/:id/comments', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireVisibleArtifactRow(db, session, readArtifactId(request))
      const body = asRecord(request.body)
      const text = typeof body.body === 'string' ? body.body.trim() : ''
      if (!text) throw new BadRequestError('body is required')
      if (text.length > MAX_ARTIFACT_COMMENT_BODY_LENGTH) {
        throw new BadRequestError(
          `comment body exceeds ${MAX_ARTIFACT_COMMENT_BODY_LENGTH} characters`,
        )
      }

      let parentId: string | null = null
      let anchorKind: ArtifactCommentAnchorKind
      let anchorRef: string | null
      let anchorQuote: string | null

      if (typeof body.parentId === 'string' && body.parentId.trim()) {
        const parentRow = await db.get<{
          id: string
          parent_id: string | null
          anchor_kind: ArtifactCommentAnchorKind
          anchor_ref: string | null
          anchor_quote: string | null
        }>(
          `SELECT id, parent_id, anchor_kind, anchor_ref, anchor_quote
             FROM artifact_comments
            WHERE id = $1 AND org_id = $2 AND artifact_id = $3`,
          [body.parentId.trim(), session.org.id, row.id],
        )
        if (!parentRow) throw new NotFoundError('Parent comment not found')
        if (parentRow.parent_id !== null) {
          throw new BadRequestError('nested replies are limited to one level')
        }
        parentId = parentRow.id
        anchorKind = parentRow.anchor_kind
        anchorRef = parentRow.anchor_ref
        anchorQuote = parentRow.anchor_quote
      } else {
        const validated = validateAnchor(body.anchorKind, body.anchorRef, body.anchorQuote)
        anchorKind = validated.anchorKind
        anchorRef = validated.anchorRef
        anchorQuote = validated.anchorQuote
      }

      const id = newId()
      const now = nowIso()
      await db.run(
        `INSERT INTO artifact_comments
           (id, org_id, artifact_id, parent_id, author_user_id,
            anchor_kind, anchor_ref, anchor_quote, body, status,
            created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'open', $10, $10)`,
        [
          id,
          session.org.id,
          row.id,
          parentId,
          session.user.id,
          anchorKind,
          anchorRef,
          anchorQuote,
          text,
          now,
        ],
      )

      const inserted = await db.get<ArtifactCommentRow>(
        `${COMMENT_SELECT} WHERE c.id = $1 AND c.org_id = $2 AND c.artifact_id = $3`,
        [id, session.org.id, row.id],
      )
      if (!inserted) throw new Error('Failed to load created comment')
      const comment = rowToArtifactComment(inserted)

      collabHub.broadcastCommentEvent(session.org.id, row.id, {
        action: 'created',
        comment,
      })
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.artifactCommentCreate,
        targetType: 'artifact',
        targetId: row.id,
        metadata: { commentId: id, anchorKind, isReply: Boolean(parentId) },
        ip: clientIp(request),
      })
      return reply.send(comment)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.patch(
    '/api/artifacts/:id/comments/:commentId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const row = await requireVisibleArtifactRow(db, session, readArtifactId(request))
        const commentId = readCommentId(request)
        const existing = await db.get<ArtifactCommentRow>(
          `${COMMENT_SELECT} WHERE c.id = $1 AND c.org_id = $2 AND c.artifact_id = $3`,
          [commentId, session.org.id, row.id],
        )
        if (!existing) throw new NotFoundError('Comment not found')

        const body = asRecord(request.body)
        const hasStatus = Object.prototype.hasOwnProperty.call(body, 'status')
        const hasBody = Object.prototype.hasOwnProperty.call(body, 'body')
        const dismissAi = body.dismissAiProposal === true
        if (!hasStatus && !hasBody && !dismissAi) {
          throw new BadRequestError('status, body, or dismissAiProposal is required')
        }

        const isAuthor = existing.author_user_id === session.user.id
        const canEdit = isArtifactEditable(row, session.user.id)

        let nextBody = existing.body
        if (hasBody) {
          if (!isAuthor) {
            throw new ForbiddenError('only the comment author can edit its text')
          }
          const trimmed = typeof body.body === 'string' ? body.body.trim() : ''
          if (!trimmed) throw new BadRequestError('body cannot be empty')
          if (trimmed.length > MAX_ARTIFACT_COMMENT_BODY_LENGTH) {
            throw new BadRequestError(
              `comment body exceeds ${MAX_ARTIFACT_COMMENT_BODY_LENGTH} characters`,
            )
          }
          nextBody = trimmed
        }

        let nextStatus = existing.status
        let nextResolvedAt = existing.resolved_at
        if (hasStatus) {
          if (!isAuthor && !canEdit) {
            throw new ForbiddenError('only the comment author or an artifact editor can resolve comments')
          }
          if (body.status !== 'open' && body.status !== 'resolved') {
            throw new BadRequestError('status must be open or resolved')
          }
          nextStatus = body.status
          nextResolvedAt = nextStatus === 'resolved' ? nowIso() : null
        }

        let nextProposed = existing.ai_proposed_content
        let nextSummary = existing.ai_summary
        if (dismissAi) {
          if (!isAuthor && !canEdit) {
            throw new ForbiddenError('only the comment author or an artifact editor can dismiss an AI proposal')
          }
          nextProposed = null
          nextSummary = null
        }

        const now = nowIso()
        await db.run(
          `UPDATE artifact_comments
              SET body = $1, status = $2, resolved_at = $3,
                  ai_proposed_content = $4, ai_summary = $5, updated_at = $6
            WHERE id = $7 AND org_id = $8 AND artifact_id = $9`,
          [
            nextBody,
            nextStatus,
            nextResolvedAt,
            nextProposed,
            nextSummary,
            now,
            existing.id,
            session.org.id,
            row.id,
          ],
        )

        const reloaded = await db.get<ArtifactCommentRow>(
          `${COMMENT_SELECT} WHERE c.id = $1 AND c.org_id = $2 AND c.artifact_id = $3`,
          [existing.id, session.org.id, row.id],
        )
        if (!reloaded) throw new NotFoundError('Comment not found')
        const updated = rowToArtifactComment(reloaded)

        collabHub.broadcastCommentEvent(session.org.id, row.id, {
          action: 'updated',
          comment: updated,
        })
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.artifactCommentUpdate,
          targetType: 'artifact',
          targetId: row.id,
          metadata: { commentId: existing.id, status: nextStatus, dismissAi },
          ip: clientIp(request),
        })
        return reply.send(updated)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.delete(
    '/api/artifacts/:id/comments/:commentId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const row = await requireVisibleArtifactRow(db, session, readArtifactId(request))
        const commentId = readCommentId(request)
        const existing = await db.get<{ id: string; author_user_id: string }>(
          `SELECT id, author_user_id FROM artifact_comments
            WHERE id = $1 AND org_id = $2 AND artifact_id = $3`,
          [commentId, session.org.id, row.id],
        )
        if (!existing) throw new NotFoundError('Comment not found')

        const canDelete =
          existing.author_user_id === session.user.id || row.created_by === session.user.id
        if (!canDelete) {
          throw new ForbiddenError('only the comment author or artifact creator can delete this comment')
        }

        await db.run(
          'DELETE FROM artifact_comments WHERE (id = $1 OR parent_id = $1) AND org_id = $2 AND artifact_id = $3',
          [existing.id, session.org.id, row.id],
        )
        collabHub.broadcastCommentEvent(session.org.id, row.id, {
          action: 'deleted',
          commentId: existing.id,
        })
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.artifactCommentDelete,
          targetType: 'artifact',
          targetId: row.id,
          metadata: { commentId: existing.id },
          ip: clientIp(request),
        })
        return reply.send({ ok: true })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /* -------------------------------------------- Shared AI patch runner -- */
  async function executeArtifactAiPrompt(params: {
    request: FastifyRequest
    orgId: string
    userId: string
    row: RichArtifactRow
    body: Record<string, unknown>
    commentId: string
    promptContext: AskAiPromptContext
  }): Promise<{ rawReply: string; harness: HarnessId; model: string | null }> {
    let releaseUserQuota: (() => void) | undefined
    let releaseOrgQuota: (() => void) | undefined
    let revokeSharedModel: (() => void) | undefined
    try {
      const { request, orgId, userId, row, body, commentId, promptContext } = params
      const governance = await getOrgGovernancePolicy(db, orgId)
      let model = parseConversationModel(
        body.model,
        typeof body.harness === 'string' ? body.harness.trim() : undefined,
      )
      if (model && !isModelAllowedByPolicy(model, governance)) {
        throw new ForbiddenError(
          `model "${model}" is not allowed by workspace governance policy`,
        )
      }
      if (!model) model = firstConcreteAllowedModel(governance)

      const requestedHarness =
        typeof body.harness === 'string' && body.harness.trim()
          ? body.harness.trim()
          : isMockHarnessEnabled() && !body.deviceId
            ? 'mock'
            : 'opencode'
      if (!CONVERSATION_HARNESSES.includes(requestedHarness as HarnessId)) {
        throw new BadRequestError(
          `harness must be one of: ${CONVERSATION_HARNESSES.join(', ')}`,
        )
      }
      const harness = requestedHarness as HarnessId
      if (harness === 'mock' && !isMockHarnessEnabled()) {
        throw new BadRequestError(MOCK_HARNESS_DISABLED)
      }

      const requestedDeviceId =
        typeof body.deviceId === 'string' && body.deviceId.trim() ? body.deviceId.trim() : null
      let resolvedDevice: DeviceAccessRow | null = null
      let resolvedDeviceId: string | null = null
      if (requestedDeviceId) {
        const dev = await loadDeviceForUse(db, orgId, userId, requestedDeviceId, 'full')
        resolvedDevice = dev
        resolvedDeviceId = dev.id
      } else if (!deps.askAiRunner) {
        const fallbackDevice = await db.get<{ id: string }>(
          `SELECT id FROM devices
            WHERE org_id = $1 AND owner_user_id = $2 AND disconnected_at IS NULL
            ORDER BY
              CASE WHEN kind != 'local' AND sandbox_mode IN ('workspace', 'read-only') THEN 0 ELSE 1 END,
              created_at ASC
            LIMIT 1`,
          [orgId, userId],
        )
        if (fallbackDevice) {
          const dev = await loadDeviceForUse(db, orgId, userId, fallbackDevice.id, 'full')
          resolvedDevice = dev
          resolvedDeviceId = dev.id
        } else if (harness !== 'mock') {
          throw new BadRequestError(
            'connect a device (or select one) to run @ai targeted patches',
          )
        }
      }
      const deviceSandboxMode = effectiveDeviceSandboxMode(resolvedDevice)
      if (governance.requireSandboxedDevices && deviceSandboxMode === 'none') {
        throw new ForbiddenError(SANDBOX_REQUIRED_ERROR)
      }

      const prompt = buildAskAiPatchPrompt(promptContext)

      releaseUserQuota = await reserveUserQuotaRun(db, orgId, userId, activeUserRuns)
      releaseOrgQuota = await reserveQuotaRun(db, orgId, activeOrgRuns)

      let rawReply: string
      if (deps.askAiRunner) {
        rawReply = await deps.askAiRunner({
          orgId,
          userId,
          artifactId: row.id,
          commentId,
          prompt,
          context: promptContext,
          model,
          deviceId: resolvedDeviceId,
          harness,
        })
      } else if (harness === 'mock') {
        const mockRun = createHarness('mock')
        let mockUsage: Usage | null = null
        try {
          await mockRun.start(
            {
              conversationId: `artifact-ai-${row.id}`,
              text: prompt,
              planMode: true,
            },
            (event: StreamEvent) => {
              if (event.type === 'permission.request') {
                queueMicrotask(() => mockRun.respondPermission(event.id, 'deny'))
              } else if (event.type === 'usage') {
                mockUsage = event.usage
              }
            },
          )
        } finally {
          await mockRun.dispose?.().catch(() => undefined)
        }
        if (mockUsage && resolvedDeviceId) {
          await recordUsageEvent(db, {
            orgId,
            userId,
            conversationId: null,
            deviceId: resolvedDeviceId,
            model,
            usage: mockUsage,
          })
        }
        rawReply = buildMockAiPatchReply(promptContext)
      } else {
        if (!resolvedDeviceId) {
          throw new BadRequestError('a connected device is required to run @ai targeted patches')
        }
        const syntheticConvo: ConversationRow = {
          id: `artifact-ai-${newId()}`,
          org_id: orgId,
          user_id: userId,
          device_id: resolvedDeviceId,
          harness,
          model,
          cwd: null,
          plan_mode: 1,
          computer_use: 0,
          project_id: row.project_id,
          title: `Artifact AI patch: ${row.title}`,
          created_at: nowIso(),
          updated_at: nowIso(),
          archived_at: null,
        }
        const baseOptions = await resolveHarnessOptions(db, orgId, syntheticConvo, {
          mcpDnsLookup: deps.mcpDnsLookup,
        })
        let effectiveOptions: CreateHarnessOptions = {
          ...baseOptions,
          ...(governance.allowedModels && governance.allowedModels.length > 0
            ? { allowedModels: governance.allowedModels }
            : {}),
          ...(governance.blockedModels && governance.blockedModels.length > 0
            ? { blockedModels: governance.blockedModels }
            : {}),
          approvalMode: 'ask',
          deviceSandboxMode,
          allowAutoApproveUnsandboxed: governance.allowAutoApproveUnsandboxed,
        }
        const sharedAttachment = await attachSharedModelForRun(db, {
          orgId,
          userId,
          conversationId: syntheticConvo.id,
          runId: newId(),
          harness,
          effectiveModel: model,
          harnessOptions: effectiveOptions,
          registry: deps.sharedModelProxy,
          hubOrigin: resolveHubOrigin(),
          ip: request.ip ?? null,
        })
        if (sharedAttachment) {
          effectiveOptions = sharedAttachment.harnessOptions
          revokeSharedModel = sharedAttachment.revoke
        }

        const run = createHarness(harness, effectiveOptions)
        let collected = ''
        let runError = ''
        let usage: Usage | null = null
        const timer = setTimeout(() => {
          try {
            run.cancel()
          } catch {
            // ignore
          }
        }, ASK_AI_TIMEOUT_MS)
        timer.unref?.()
        try {
          await run.start(
            {
              conversationId: syntheticConvo.id,
              text: prompt,
              model: model ?? undefined,
              planMode: true,
            },
            (event: StreamEvent) => {
              if (event.type === 'permission.request') {
                // Artifact @ai patching must never execute device tools.
                const deny = event.options.find(
                  (opt) =>
                    /deny|reject|cancel/i.test(opt.id) || /deny|reject|cancel/i.test(opt.label),
                )
                queueMicrotask(() => run.respondPermission(event.id, deny?.id ?? 'deny'))
              } else if (event.type === 'message.delta') {
                if (collected.length < MAX_RICH_ARTIFACT_CONTENT_LENGTH) {
                  collected += event.text.slice(
                    0,
                    MAX_RICH_ARTIFACT_CONTENT_LENGTH - collected.length,
                  )
                }
              } else if (event.type === 'usage') {
                usage = event.usage
              } else if (event.type === 'error') {
                runError = event.message
              }
            },
          )
        } finally {
          clearTimeout(timer)
          await run.dispose?.().catch(() => undefined)
        }
        if (usage) {
          await recordUsageEvent(db, {
            orgId,
            userId,
            conversationId: null,
            deviceId: resolvedDeviceId,
            model,
            usage,
          })
        }
        if (runError && !collected.trim()) {
          throw new BadRequestError(runError)
        }
        rawReply = collected
      }
      return { rawReply, harness, model }
    } finally {
      revokeSharedModel?.()
      releaseOrgQuota?.()
      releaseUserQuota?.()
    }
  }

  /* ------------------------------------ Live AI co-editor endpoint ---- */
  app.post(
    '/api/artifacts/:id/collab/ai-edit',
    { config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        if (deps.isRestoring?.()) {
          throw new HttpError(503, 'backup restore is in progress; try again shortly')
        }
        if (enforceUserRateLimit(request, reply, 'artifact.collab_ai_edit', session.user.id)) {
          return reply
        }

        const row = await requireVisibleArtifactRow(db, session, readArtifactId(request))
        if (!isArtifactEditable(row, session.user.id)) {
          throw new ForbiddenError(
            'this artifact is shared with you read-only; ask its creator to enable workspace co-editing',
          )
        }

        const detail = await getRichArtifactDetail(db, session.org.id, row.id, {
          viewerUserId: session.user.id,
        })
        if (!detail) throw new NotFoundError('Artifact not found')

        const body = asRecord(request.body)
        let requestedMode: ArtifactAiEditMode | undefined
        if (body.mode !== undefined && body.mode !== null) {
          if (body.mode !== 'cells' && body.mode !== 'lines' && body.mode !== 'replace') {
            throw new BadRequestError('mode must be cells, lines, or replace')
          }
          requestedMode = body.mode
        }

        const instruction =
          typeof body.instruction === 'string' && body.instruction.trim()
            ? body.instruction.trim().slice(0, 2_000)
            : undefined
        const directCells = body.cells !== undefined ? parseAiEditCells(body.cells) : undefined
        const directContent =
          typeof body.content === 'string' && body.content.length > 0 ? body.content : undefined

        if (!instruction && !directCells && !directContent) {
          throw new BadRequestError('instruction, cells, or content is required')
        }

        let explicitBaseRevision: number | undefined
        if (body.baseRevision !== undefined && body.baseRevision !== null) {
          if (
            typeof body.baseRevision !== 'number' ||
            !Number.isInteger(body.baseRevision) ||
            body.baseRevision < 0
          ) {
            throw new BadRequestError('baseRevision must be a non-negative integer')
          }
          explicitBaseRevision = body.baseRevision
        }

        const anchor =
          body.anchorKind !== undefined ||
          body.anchorRef !== undefined ||
          body.anchorQuote !== undefined
            ? validateAnchor(body.anchorKind, body.anchorRef, body.anchorQuote)
            : { anchorKind: 'general' as ArtifactCommentAnchorKind, anchorRef: null, anchorQuote: null }

        if (row.kind === 'model3d' && !directContent) {
          throw new BadRequestError(
            'Direct AI text patching is not supported for 3D models without a validated model3d manifest; use parametric rebuilds or morehelm-cad.',
          )
        }

        const label =
          typeof body.label === 'string' && body.label.trim()
            ? body.label.trim().slice(0, 60)
            : undefined
        const activity =
          typeof body.activity === 'string' && body.activity.trim()
            ? body.activity.trim().slice(0, 140)
            : anchor.anchorRef
              ? `Editing ${anchor.anchorRef}`
              : `Editing ${row.title.slice(0, 80)}`
        const cursor =
          parseCursor(body.cursor) ??
          defaultCursorForAnchor(
            row.kind,
            anchor.anchorKind,
            anchor.anchorRef ?? undefined,
            anchor.anchorQuote ?? undefined,
          )
        const directSummary =
          typeof body.summary === 'string' && body.summary.trim()
            ? body.summary.trim().slice(0, 280)
            : undefined

        const assertLiveAiEditAuthorized = async (): Promise<RichArtifactRow> => {
          const latestSession = await requireSession(db, request)
          if (
            latestSession.org.id !== session.org.id ||
            latestSession.user.id !== session.user.id
          ) {
            throw new ForbiddenError('artifact session is no longer valid')
          }
          const latestRow = await requireVisibleArtifactRow(db, latestSession, row.id)
          if (!isArtifactEditable(latestRow, latestSession.user.id)) {
            throw new ForbiddenError(
              'this artifact is shared with you read-only; ask its creator to enable workspace co-editing',
            )
          }
          return latestRow
        }

        let latestSavedArtifact: RichArtifact | undefined
        const persistVersion = async (
          nextContent: string,
        ): Promise<{ version: number; updatedAt: string } | null> => {
          const latestRow = await assertLiveAiEditAuthorized()
          if (latestRow.kind === 'model3d') {
            await assertModel3dBlobReferencesAllowed(
              db,
              session.org.id,
              session.user.id,
              latestRow.id,
              nextContent,
            )
          }
          const saved = await appendRichArtifactVersion(
            db,
            session.org.id,
            latestRow.id,
            nextContent,
            session.user.id,
          )
          if (!saved) return null
          latestSavedArtifact = saved
          return { version: saved.currentVersion, updatedAt: saved.updatedAt }
        }

        const recheckAccess = async (): Promise<void> => {
          await assertLiveAiEditAuthorized()
        }

        const validateContent =
          row.kind === 'model3d'
            ? async (nextContent: string) => {
                await assertModel3dBlobReferencesAllowed(
                  db,
                  session.org.id,
                  session.user.id,
                  row.id,
                  nextContent,
                )
              }
            : undefined

        const ai = collabHub.joinAiPeer({
          orgId: session.org.id,
          artifactId: row.id,
          kind: row.kind,
          persistedVersion: detail.currentVersion,
          content: detail.content,
          orgEditable: row.org_editable === 1,
          actorUserId: session.user.id,
          label,
          activity,
          cursor,
          persistVersion,
        })

        let effectiveMode: ArtifactAiEditMode = requestedMode ?? (row.kind === 'model3d' ? 'replace' : 'lines')
        let usedHarness: HarnessId | undefined
        let usedModel: string | null | undefined

        let result
        try {
          const baseRevision = explicitBaseRevision ?? ai.baseRevision
          if (directCells || requestedMode === 'cells') {
            effectiveMode = 'cells'
            result = await collabHub.applyAiLiveEdit({
              orgId: session.org.id,
              artifactId: row.id,
              aiClientId: ai.aiClientId,
              baseRevision,
              mode: 'cells',
              cells: directCells,
              summary: directSummary ?? 'Updated sheet cells via live AI co-editor',
              persistVersion,
              recheckAccess,
            })
          } else if (directContent !== undefined && !instruction) {
            effectiveMode = requestedMode ?? (row.kind === 'model3d' ? 'replace' : 'lines')
            result = await collabHub.applyAiLiveEdit({
              orgId: session.org.id,
              artifactId: row.id,
              aiClientId: ai.aiClientId,
              baseRevision,
              mode: effectiveMode,
              content: directContent,
              anchorKind: anchor.anchorKind,
              anchorRef: anchor.anchorRef ?? undefined,
              summary: directSummary ?? 'Updated artifact via live AI co-editor',
              persistVersion,
              validateContent,
              recheckAccess,
            })
          } else {
            const promptContext: AskAiPromptContext = {
              kind: row.kind,
              title: row.title,
              content: ai.content,
              anchorKind: anchor.anchorKind,
              anchorRef: anchor.anchorRef ?? undefined,
              anchorQuote: anchor.anchorQuote ?? undefined,
              commentBody: instruction!,
            }
            const ran = await executeArtifactAiPrompt({
              request,
              orgId: session.org.id,
              userId: session.user.id,
              row,
              body,
              commentId: 'collab-ai-edit',
              promptContext,
            })
            usedHarness = ran.harness
            usedModel = ran.model

            const { replacement, summary } = extractAiPatchFromReply(ran.rawReply)
            const sheetCells =
              row.kind === 'sheet' &&
              anchor.anchorKind === 'sheet_range' &&
              anchor.anchorRef &&
              requestedMode !== 'replace'
                ? sheetReplacementToCells(anchor.anchorRef, replacement)
                : null

            if (sheetCells) {
              effectiveMode = 'cells'
              result = await collabHub.applyAiLiveEdit({
                orgId: session.org.id,
                artifactId: row.id,
                aiClientId: ai.aiClientId,
                baseRevision,
                mode: 'cells',
                cells: sheetCells,
                summary,
                persistVersion,
                recheckAccess,
              })
            } else {
              effectiveMode = requestedMode ?? 'lines'
              result = await collabHub.applyAiLiveEdit({
                orgId: session.org.id,
                artifactId: row.id,
                aiClientId: ai.aiClientId,
                baseRevision,
                mode: effectiveMode,
                content: replacement,
                anchorKind: anchor.anchorKind,
                anchorRef: anchor.anchorRef ?? undefined,
                summary,
                persistVersion,
                validateContent,
                recheckAccess,
              })
            }
          }
        } catch (err) {
          collabHub.failAiPeer(
            session.org.id,
            row.id,
            ai.aiClientId,
            err instanceof Error ? err.message : 'live AI edit failed',
          )
          throw err
        } finally {
          collabHub.leaveAiPeer(session.org.id, row.id, ai.aiClientId)
        }

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.artifactCollabAiEdit,
          targetType: 'artifact',
          targetId: row.id,
          metadata: {
            kind: row.kind,
            mode: effectiveMode,
            applied: result.applied,
            conflict: result.conflict,
            rebased: result.rebased,
            checkpointVersion: result.checkpointVersion,
            appliedVersion: result.appliedVersion,
            ...(usedHarness ? { harness: usedHarness } : {}),
            ...(usedModel ? { model: usedModel } : {}),
          },
          ip: clientIp(request),
        })

        let artifactPayload: RichArtifact | undefined
        if (latestSavedArtifact) {
          const canSeeConvo = await canSeeArtifactConversation(db, session, row)
          const redacted = canSeeConvo
            ? latestSavedArtifact
            : {
                ...latestSavedArtifact,
                conversationId: undefined,
                conversationTitle: undefined,
                sourceMessageId: undefined,
              }
          artifactPayload = await hidePrivateProject(db, session.user.id, redacted)
        }

        return reply.send({
          applied: result.applied,
          conflict: result.conflict,
          checkpointVersion: result.checkpointVersion,
          appliedVersion: result.appliedVersion,
          revision: result.revision,
          content: result.content,
          summary: result.summary,
          rebased: result.rebased,
          ...(artifactPayload ? { artifact: artifactPayload } : {}),
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  /* -------------------------------------------- @ai targeted patching -- */
  app.post(
    '/api/artifacts/:id/comments/:commentId/ask-ai',
    { config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        if (deps.isRestoring?.()) {
          throw new HttpError(503, 'backup restore is in progress; try again shortly')
        }
        if (enforceUserRateLimit(request, reply, 'artifact.ask_ai', session.user.id)) {
          return reply
        }

        const row = await requireVisibleArtifactRow(db, session, readArtifactId(request))
        const commentId = readCommentId(request)
        const existing = await db.get<ArtifactCommentRow>(
          `${COMMENT_SELECT} WHERE c.id = $1 AND c.org_id = $2 AND c.artifact_id = $3`,
          [commentId, session.org.id, row.id],
        )
        if (!existing) throw new NotFoundError('Comment not found')

        const body = asRecord(request.body)
        const mode =
          body.mode === undefined || body.mode === null
            ? 'suggest'
            : body.mode === 'suggest' || body.mode === 'live'
              ? body.mode
              : (() => {
                  throw new BadRequestError('mode must be suggest or live')
                })()

        const isAuthor = existing.author_user_id === session.user.id
        const canEdit = isArtifactEditable(row, session.user.id)
        if (mode === 'live') {
          if (!canEdit) {
            throw new ForbiddenError(
              'this artifact is shared with you read-only; ask its creator to enable workspace co-editing',
            )
          }
        } else if (!isAuthor && !canEdit) {
          throw new ForbiddenError(
            'only the comment author or an artifact editor can request an AI patch on this comment',
          )
        }

        if (row.kind === 'model3d') {
          throw new BadRequestError(
            'Inline @ai text patching is not supported for 3D models; adjust parametric sliders or iterate in chat with morehelm-cad.',
          )
        }

        const detail = await getRichArtifactDetail(db, session.org.id, row.id, {
          viewerUserId: session.user.id,
        })
        if (!detail) throw new NotFoundError('Artifact not found')

        const instruction =
          typeof body.instruction === 'string' && body.instruction.trim()
            ? body.instruction.trim().slice(0, 2_000)
            : undefined

        if (mode === 'suggest') {
          // Flush any dirty live room edits so proposalBaseVersion corresponds to a real persisted version.
          const suggestFallbackPersist = canEdit
            ? async (dirtyContent: string) => {
                const latestSession = await requireSession(db, request)
                const latestRow = await requireVisibleArtifactRow(db, latestSession, row.id)
                if (!isArtifactEditable(latestRow, latestSession.user.id)) return null
                const saved = await appendRichArtifactVersion(
                  db,
                  latestSession.org.id,
                  latestRow.id,
                  dirtyContent,
                  latestSession.user.id,
                )
                return saved ? { version: saved.currentVersion, updatedAt: saved.updatedAt } : null
              }
            : undefined
          await collabHub.flushRoomIfDirty(session.org.id, row.id, suggestFallbackPersist)
          const latestDetailForSuggest =
            (await getRichArtifactDetail(db, session.org.id, row.id, {
              viewerUserId: session.user.id,
            })) ?? detail
          const proposalBaseVersion = latestDetailForSuggest.currentVersion
          const currentContent =
            collabHub.getLiveContent(session.org.id, row.id) ?? latestDetailForSuggest.content
          const promptContext: AskAiPromptContext = {
            kind: row.kind,
            title: row.title,
            content: currentContent,
            anchorKind: existing.anchor_kind,
            anchorRef: existing.anchor_ref ?? undefined,
            anchorQuote: existing.anchor_quote ?? undefined,
            commentBody: existing.body,
            instruction,
          }
          const { rawReply, harness, model } = await executeArtifactAiPrompt({
            request,
            orgId: session.org.id,
            userId: session.user.id,
            row,
            body,
            commentId: existing.id,
            promptContext,
          })

          // Re-verify live session + visibility/permission before saving proposal.
          const postSession = await requireSession(db, request)
          const postRow = await requireVisibleArtifactRow(db, postSession, row.id)
          if (
            existing.author_user_id !== postSession.user.id &&
            !isArtifactEditable(postRow, postSession.user.id)
          ) {
            throw new ForbiddenError(
              'only the comment author or an artifact editor can request an AI patch on this comment',
            )
          }

          const { proposedContent, summary } = buildProposedArtifactContent({
            kind: row.kind,
            currentContent,
            anchorKind: existing.anchor_kind,
            anchorRef: existing.anchor_ref ?? undefined,
            rawAiReply: rawReply,
          })

          const now = nowIso()
          await db.run(
            `UPDATE artifact_comments
                SET ai_proposed_content = $1, ai_summary = $2, updated_at = $3
              WHERE id = $4 AND org_id = $5 AND artifact_id = $6`,
            [
              encodeAiProposalContent(proposedContent, proposalBaseVersion),
              summary,
              now,
              existing.id,
              session.org.id,
              row.id,
            ],
          )

          const reloaded = await db.get<ArtifactCommentRow>(
            `${COMMENT_SELECT} WHERE c.id = $1 AND c.org_id = $2 AND c.artifact_id = $3`,
            [existing.id, session.org.id, row.id],
          )
          if (!reloaded) throw new NotFoundError('Comment not found')
          const updatedComment: ArtifactComment = rowToArtifactComment(reloaded)

          collabHub.broadcastCommentEvent(session.org.id, row.id, {
            action: 'ai_proposed',
            comment: updatedComment,
          })
          await writeAudit(db, {
            orgId: session.org.id,
            actorUserId: session.user.id,
            action: AUDIT_ACTIONS.artifactCommentAskAi,
            targetType: 'artifact',
            targetId: row.id,
            metadata: {
              commentId: existing.id,
              anchorKind: existing.anchor_kind,
              mode: 'suggest',
              harness,
              ...(model ? { model } : {}),
            },
            ip: clientIp(request),
          })
          return reply.send({
            comment: updatedComment,
            currentContent,
            proposedContent,
          })
        }

        // Live co-editor mode: join virtual AI peer, checkpoint human edits, merge/apply live!
        const assertLiveCommentAiAuthorized = async (): Promise<RichArtifactRow> => {
          const latestSession = await requireSession(db, request)
          if (
            latestSession.org.id !== session.org.id ||
            latestSession.user.id !== session.user.id
          ) {
            throw new ForbiddenError('artifact session is no longer valid')
          }
          const latestRow = await requireVisibleArtifactRow(db, latestSession, row.id)
          if (!isArtifactEditable(latestRow, latestSession.user.id)) {
            throw new ForbiddenError(
              'this artifact is shared with you read-only; ask its creator to enable workspace co-editing',
            )
          }
          return latestRow
        }

        let latestSavedArtifact: RichArtifact | undefined
        const persistVersion = async (
          nextContent: string,
        ): Promise<{ version: number; updatedAt: string } | null> => {
          const latestRow = await assertLiveCommentAiAuthorized()
          const saved = await appendRichArtifactVersion(
            db,
            session.org.id,
            latestRow.id,
            nextContent,
            session.user.id,
          )
          if (!saved) return null
          latestSavedArtifact = saved
          return { version: saved.currentVersion, updatedAt: saved.updatedAt }
        }

        const recheckAccess = async (): Promise<void> => {
          await assertLiveCommentAiAuthorized()
        }

        const label =
          typeof body.label === 'string' && body.label.trim()
            ? body.label.trim().slice(0, 60)
            : undefined
        const activity =
          typeof body.activity === 'string' && body.activity.trim()
            ? body.activity.trim().slice(0, 140)
            : existing.anchor_ref
              ? `Editing ${existing.anchor_ref}`
              : `Editing ${row.title.slice(0, 80)}`
        const cursor =
          parseCursor(body.cursor) ??
          defaultCursorForAnchor(
            row.kind,
            existing.anchor_kind,
            existing.anchor_ref ?? undefined,
            existing.anchor_quote ?? undefined,
          )

        const ai = collabHub.joinAiPeer({
          orgId: session.org.id,
          artifactId: row.id,
          kind: row.kind,
          persistedVersion: detail.currentVersion,
          content: detail.content,
          orgEditable: row.org_editable === 1,
          actorUserId: session.user.id,
          label,
          activity,
          cursor,
          persistVersion,
        })

        let rawReply: string
        let harness: HarnessId
        let model: string | null
        let liveResult
        let proposedContent: string
        let summary: string
        try {
          const promptContext: AskAiPromptContext = {
            kind: row.kind,
            title: row.title,
            content: ai.content,
            anchorKind: existing.anchor_kind,
            anchorRef: existing.anchor_ref ?? undefined,
            anchorQuote: existing.anchor_quote ?? undefined,
            commentBody: existing.body,
            instruction,
          }
          const ran = await executeArtifactAiPrompt({
            request,
            orgId: session.org.id,
            userId: session.user.id,
            row,
            body,
            commentId: existing.id,
            promptContext,
          })
          rawReply = ran.rawReply
          harness = ran.harness
          model = ran.model

          const extracted = extractAiPatchFromReply(rawReply)
          const built = buildProposedArtifactContent({
            kind: row.kind,
            currentContent: ai.content,
            anchorKind: existing.anchor_kind,
            anchorRef: existing.anchor_ref ?? undefined,
            rawAiReply: rawReply,
          })
          proposedContent = built.proposedContent
          summary = built.summary

          const sheetCells =
            row.kind === 'sheet' &&
            existing.anchor_kind === 'sheet_range' &&
            existing.anchor_ref
              ? sheetReplacementToCells(existing.anchor_ref, extracted.replacement)
              : null

          if (sheetCells) {
            liveResult = await collabHub.applyAiLiveEdit({
              orgId: session.org.id,
              artifactId: row.id,
              aiClientId: ai.aiClientId,
              baseRevision: ai.baseRevision,
              mode: 'cells',
              cells: sheetCells,
              summary,
              persistVersion,
              recheckAccess,
            })
          } else {
            liveResult = await collabHub.applyAiLiveEdit({
              orgId: session.org.id,
              artifactId: row.id,
              aiClientId: ai.aiClientId,
              baseRevision: ai.baseRevision,
              mode: 'lines',
              content: extracted.replacement,
              anchorKind: existing.anchor_kind,
              anchorRef: existing.anchor_ref ?? undefined,
              summary,
              persistVersion,
              recheckAccess,
            })
          }
        } catch (err) {
          collabHub.failAiPeer(
            session.org.id,
            row.id,
            ai.aiClientId,
            err instanceof Error ? err.message : 'live AI edit failed',
          )
          throw err
        } finally {
          collabHub.leaveAiPeer(session.org.id, row.id, ai.aiClientId)
        }

        const now = nowIso()
        if (liveResult.applied) {
          await db.run(
            `UPDATE artifact_comments
                SET ai_proposed_content = $1, ai_summary = $2,
                    status = 'resolved', resolved_at = $3, updated_at = $3
              WHERE id = $4 AND org_id = $5 AND artifact_id = $6`,
            [
              encodeAiProposalContent(
                liveResult.content,
                liveResult.appliedVersion ?? detail.currentVersion,
              ),
              liveResult.summary,
              now,
              existing.id,
              session.org.id,
              row.id,
            ],
          )
        } else {
          await db.run(
            `UPDATE artifact_comments
                SET ai_proposed_content = $1, ai_summary = $2, updated_at = $3
              WHERE id = $4 AND org_id = $5 AND artifact_id = $6`,
            [
              encodeAiProposalContent(proposedContent, ai.persistedVersion),
              summary,
              now,
              existing.id,
              session.org.id,
              row.id,
            ],
          )
        }

        const reloaded = await db.get<ArtifactCommentRow>(
          `${COMMENT_SELECT} WHERE c.id = $1 AND c.org_id = $2 AND c.artifact_id = $3`,
          [existing.id, session.org.id, row.id],
        )
        if (!reloaded) throw new NotFoundError('Comment not found')
        const updatedComment: ArtifactComment = rowToArtifactComment(reloaded)

        collabHub.broadcastCommentEvent(session.org.id, row.id, {
          action: liveResult.applied ? 'applied' : 'ai_proposed',
          comment: updatedComment,
        })
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.artifactCommentAskAi,
          targetType: 'artifact',
          targetId: row.id,
          metadata: {
            commentId: existing.id,
            anchorKind: existing.anchor_kind,
            mode: 'live',
            applied: liveResult.applied,
            conflict: liveResult.conflict,
            rebased: liveResult.rebased,
            checkpointVersion: liveResult.checkpointVersion,
            appliedVersion: liveResult.appliedVersion,
            harness,
            ...(model ? { model } : {}),
          },
          ip: clientIp(request),
        })

        let artifactPayload: RichArtifact | undefined
        if (latestSavedArtifact) {
          const canSeeConvo = await canSeeArtifactConversation(db, session, row)
          const redacted = canSeeConvo
            ? latestSavedArtifact
            : {
                ...latestSavedArtifact,
                conversationId: undefined,
                conversationTitle: undefined,
                sourceMessageId: undefined,
              }
          artifactPayload = await hidePrivateProject(db, session.user.id, redacted)
        }

        return reply.send({
          comment: updatedComment,
          currentContent: ai.content,
          proposedContent: liveResult.applied ? liveResult.content : proposedContent,
          applied: liveResult.applied,
          conflict: liveResult.conflict,
          checkpointVersion: liveResult.checkpointVersion,
          appliedVersion: liveResult.appliedVersion,
          revision: liveResult.revision,
          rebased: liveResult.rebased,
          ...(artifactPayload ? { artifact: artifactPayload } : {}),
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.post(
    '/api/artifacts/:id/comments/:commentId/apply',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const row = await requireVisibleArtifactRow(db, session, readArtifactId(request))
        if (!isArtifactEditable(row, session.user.id)) {
          throw new ForbiddenError(
            'this artifact is shared with you read-only; ask its creator to enable workspace co-editing',
          )
        }
        const commentId = readCommentId(request)
        const existing = await db.get<ArtifactCommentRow>(
          `${COMMENT_SELECT} WHERE c.id = $1 AND c.org_id = $2 AND c.artifact_id = $3`,
          [commentId, session.org.id, row.id],
        )
        if (!existing) throw new NotFoundError('Comment not found')
        const decodedProposal = decodeAiProposalContent(existing.ai_proposed_content)
        if (!decodedProposal.content || !decodedProposal.content.trim()) {
          throw new BadRequestError('this comment has no AI patch proposal to apply')
        }

        const validated = validateRichArtifactContent(row.kind, decodedProposal.content)
        if (row.kind === 'model3d') {
          await assertModel3dBlobReferencesAllowed(
            db,
            session.org.id,
            session.user.id,
            row.id,
            validated,
          )
        }

        // Flush any dirty uncheckpointed live room edits FIRST so later human edits
        // are committed before baseVersion comparison and never silently discarded.
        await collabHub.flushRoomIfDirty(session.org.id, row.id, async (dirtyContent) => {
          if (row.kind === 'model3d') {
            await assertModel3dBlobReferencesAllowed(
              db,
              session.org.id,
              session.user.id,
              row.id,
              dirtyContent,
            )
          }
          const saved = await appendRichArtifactVersion(
            db,
            session.org.id,
            row.id,
            dirtyContent,
            session.user.id,
          )
          return saved ? { version: saved.currentVersion, updatedAt: saved.updatedAt } : null
        })

        const latestDetail = await getRichArtifactDetail(db, session.org.id, row.id)
        if (!latestDetail) throw new NotFoundError('Artifact not found')

        let contentToApply = validated
        if (
          decodedProposal.baseVersion !== null &&
          latestDetail.currentVersion !== decodedProposal.baseVersion
        ) {
          if (row.kind === 'model3d') {
            throw new ConflictError(
              `this AI proposal was based on version ${decodedProposal.baseVersion}, but the current version is ${latestDetail.currentVersion}; regenerate the proposal before applying — nothing was overwritten`,
            )
          }
          const baseVersionRow = await db.get<{ content: string }>(
            `SELECT content FROM rich_artifact_versions WHERE artifact_id = $1 AND version = $2`,
            [row.id, decodedProposal.baseVersion],
          )
          if (!baseVersionRow) {
            throw new ConflictError(
              `this AI proposal was based on version ${decodedProposal.baseVersion}, whose base content is unavailable; regenerate the proposal before applying`,
            )
          }
          const merged = threeWayMergeLines(baseVersionRow.content, latestDetail.content, validated)
          if (merged.conflict) {
            throw new ConflictError(
              `this AI proposal was based on version ${decodedProposal.baseVersion}, but version ${latestDetail.currentVersion} modified overlapping lines; regenerate the proposal before applying — nothing was overwritten`,
            )
          }
          try {
            contentToApply = validateRichArtifactContent(row.kind, merged.merged)
          } catch {
            throw new ConflictError(
              `this AI proposal was based on version ${decodedProposal.baseVersion} and could not be cleanly merged into version ${latestDetail.currentVersion}; regenerate the proposal before applying`,
            )
          }
        }

        const updatedArtifact = await appendRichArtifactVersion(
          db,
          session.org.id,
          row.id,
          contentToApply,
          session.user.id,
          latestDetail.currentVersion,
        )
        if (!updatedArtifact) throw new NotFoundError('Artifact not found')

        const now = nowIso()
        await db.run(
          `UPDATE artifact_comments
              SET status = 'resolved', resolved_at = $1, updated_at = $1
            WHERE id = $2 AND org_id = $3 AND artifact_id = $4`,
          [now, existing.id, session.org.id, row.id],
        )
        const reloaded = await db.get<ArtifactCommentRow>(
          `${COMMENT_SELECT} WHERE c.id = $1 AND c.org_id = $2 AND c.artifact_id = $3`,
          [existing.id, session.org.id, row.id],
        )
        const updatedComment = reloaded ? rowToArtifactComment(reloaded) : undefined

        collabHub.notifyExternalVersion(
          session.org.id,
          row.id,
          updatedArtifact.currentVersion,
          updatedArtifact.content,
          session.user.id,
          updatedArtifact.updatedAt,
        )
        if (updatedComment) {
          collabHub.broadcastCommentEvent(session.org.id, row.id, {
            action: 'applied',
            comment: updatedComment,
          })
        }

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.artifactCommentApplyAi,
          targetType: 'artifact',
          targetId: row.id,
          metadata: {
            commentId: existing.id,
            kind: row.kind,
            version: updatedArtifact.currentVersion,
          },
          ip: clientIp(request),
        })

        const canSeeConvo = await canSeeArtifactConversation(db, session, row)
        const artifactPayload = canSeeConvo
          ? updatedArtifact
          : {
              ...updatedArtifact,
              conversationId: undefined,
              conversationTitle: undefined,
              sourceMessageId: undefined,
            }
        return reply.send({
          artifact: await hidePrivateProject(db, session.user.id, artifactPayload),
          comment: updatedComment,
        })
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  return collabHub
}
