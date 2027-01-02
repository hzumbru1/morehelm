/**
 * Stored rich artifact routes (see docs/artifacts.md, "Stored rich
 * artifacts").
 *
 *   GET    /api/artifacts                              → RichArtifactSummary[]
 *   POST   /api/artifacts                              → RichArtifact
 *   GET    /api/artifacts/:id                          → RichArtifact
 *   PATCH  /api/artifacts/:id                          → RichArtifactSummary (rename)
 *   DELETE /api/artifacts/:id                          → { ok: true }
 *   POST   /api/artifacts/:id/versions                 → RichArtifact (append a version)
 *   GET    /api/artifacts/:id/versions/:version        → RichArtifactVersionContent
 *   GET    /api/artifacts/:id/export?format=&version=  → file download
 *
 * Tenancy (schema v25): artifacts follow their conversation's
 * visibility — an artifact of a conversation is visible to the
 * conversation's creator and its sharees; a conversation-less artifact
 * is visible to its creator, or to the whole org when it belongs to a
 * (org-shared) project. Editing (rename, new versions, delete) is the
 * artifact creator's alone. A foreign org's — or an invisible —
 * artifact is a 404. Versions are append-only — the version
 * POST never rewrites an earlier version's content. Audit rows carry
 * the kind, title and version numbers only, never content.
 *
 * Exports are generated from the stored content of the requested
 * version: source (the stored text), PDF (document/slides), DOCX
 * (document), CSV (sheet — the stored form is already CSV, so the CSV
 * export is byte-identical to the source). A format a kind does not
 * support is a 400, never a silent fallback.
 */
import { randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  collectModel3dBlobIds,
  isRichArtifactKind,
  isValidModel3dParamName,
  parseModel3dManifest,
  type Model3dManifest,
  type Model3dParameter,
  type Model3dSourceEngine,
  type RichArtifactKind,
  type RichArtifactSummary,
  type RichArtifactVersionContent,
  MAX_MODEL3D_SCRIPT_LENGTH,
} from '@morehelm/shared'
import { appendHandEdits, parseHandEdits } from '../cad-edits.js'
import type { Db } from '../db.js'
import { DEFAULT_ORG_SHARE_EXPIRY_DAYS, nowIso, withTransaction } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  requireSession,
  sendError,
} from '../tenancy.js'
import {
  RICH_ARTIFACT_FROM,
  RICH_ARTIFACT_SELECT,
  appendRichArtifactVersion,
  assertModel3dBlobReferencesAllowed,
  createRichArtifact,
  getArtifactBlob,
  getRichArtifactDetail,
  getRichArtifactRow,
  getRichArtifactRowByShareToken,
  resolveRichArtifactTitle,
  rowToRichArtifactSummary,
  storeArtifactBlob,
  validateRichArtifactContent,
  type RichArtifactRow,
} from '../rich-artifacts.js'
import {
  markdownToDocx,
  sheetToSafeCsv,
  sheetToXlsx,
  slidesToPptx,
} from '../artifact-export.js'
import { renderPdfInWorker } from '../pdf-worker.js'
import { PPTX_MIME_TYPE, XLSX_MIME_TYPE } from '../office-extract.js'
import {
  findVisibleConversationRow,
  requireCreatorConversationRow,
} from './conversations.js'
import { requireProjectRow } from './projects.js'
import { findProjectAccess, loadProjectAccess } from '../project-access.js'
import { getOrgGovernancePolicy } from '../org-governance.js'
import { FixedWindowRateLimiter, RATE_LIMITED_ERROR } from '../rate-limit.js'
import type { ArtifactCollabHub } from '../artifact-collab.js'
import {
  MAX_CAD_BLOB_BYTES,
  createCadRunner,
  sanitizeCadInputFilename,
  validateCadBinaryMagic,
  type CadBinaryFormat,
  type CadRunOutput,
  type CadRunner,
} from '../cad-runner.js'

export interface ArtifactRouteDeps {
  collabHub?: ArtifactCollabHub
  cadRunner?: CadRunner
}

/** Maximum combined binary blob bytes persisted for one `model3d` artifact version (100 MiB). */
export const MAX_MODEL3D_VERSION_BLOB_BYTES = 100 * 1024 * 1024
/** JSON body cap for `POST /api/artifacts/import-3d` (25 MiB binary as base64 + envelope). */
const MAX_IMPORT_3D_BODY_LIMIT_BYTES = 36 * 1024 * 1024
const MAX_IMPORT_3D_BASE64_LENGTH = 35_000_000

const ALLOWED_BLOB_SERVE_MIMES: ReadonlySet<string> = new Set([
  'model/gltf-binary',
  'application/step',
  'model/stl',
  'model/3mf',
  'image/png',
])

const IMPORT_3D_ENGINES: ReadonlySet<Model3dSourceEngine> = new Set([
  'solidworks',
  'autodesk',
  'openscad',
  'sculta',
  'external',
])

export function cadExtensionToFormat(safeFilename: string): CadBinaryFormat {
  const lower = safeFilename.toLowerCase()
  if (lower.endsWith('.glb')) return 'glb'
  if (lower.endsWith('.step') || lower.endsWith('.stp')) return 'step'
  if (lower.endsWith('.stl')) return 'stl'
  if (lower.endsWith('.3mf')) return '3mf'
  throw new BadRequestError('Unsupported CAD file extension; allowed: .step, .stp, .stl, .3mf, .glb')
}

/**
 * glTF files measure in metres and MoreHelm in millimetres, so an imported GLB
 * gets one node on top that scales it. MoreHelm's own GLB files are already in
 * millimetres; trimesh, which writes them, names itself in them.
 */
export function glbInMillimetres(file: Buffer): Buffer {
  try {
    const length = file.readUInt32LE(12)
    const json = JSON.parse(file.subarray(20, 20 + length).toString('utf8')) as {
      asset?: { generator?: string }
      nodes?: object[]
      scenes?: { nodes?: number[] }[]
    }
    if (json.asset?.generator?.includes('trimesh') || !json.scenes?.length) return file
    const nodes = (json.nodes ??= [])
    for (const scene of json.scenes) {
      if (!scene.nodes?.length) continue
      nodes.push({ scale: [1000, 1000, 1000], children: scene.nodes })
      scene.nodes = [nodes.length - 1]
    }
    const text = Buffer.from(JSON.stringify(json))
    const chunk = Buffer.concat([text, Buffer.alloc((4 - (text.length % 4)) % 4, ' ')])
    const head = Buffer.from(file.subarray(0, 20))
    const rest = file.subarray(20 + length)
    head.writeUInt32LE(20 + chunk.length + rest.length, 8)
    head.writeUInt32LE(chunk.length, 12)
    return Buffer.concat([head, chunk, rest])
  } catch {
    return file
  }
}

export function defaultTitleFromCadFilename(safeFilename: string): string {
  const dot = safeFilename.lastIndexOf('.')
  const stem = (dot > 0 ? safeFilename.slice(0, dot) : safeFilename).trim()
  return stem || '3D Model'
}

export interface PersistModel3dInput {
  orgId: string
  createdBy: string | null
  title: string
  source: Model3dManifest['source']
  output: CadRunOutput
}

export interface PersistedModel3dManifest {
  manifest: Model3dManifest
  content: string
  exports: Array<'glb' | 'step' | 'stl' | '3mf' | 'py'>
}

/**
 * Store all binary geometry outputs from a CAD build or import into org-scoped
 * `artifact_blobs` (enforcing the 100 MiB per-version cap) and return the
 * validated `morehelm.model3d.v1` JSON manifest string.
 */
export async function persistModel3dOutputs(
  db: Db,
  input: PersistModel3dInput,
): Promise<PersistedModel3dManifest> {
  const totalBytes =
    input.output.glb.byteLength +
    (input.output.step?.byteLength ?? 0) +
    (input.output.stl?.byteLength ?? 0) +
    (input.output.threemf?.byteLength ?? 0)
  if (totalBytes > MAX_MODEL3D_VERSION_BLOB_BYTES) {
    throw new BadRequestError(
      `3D model blobs total ${totalBytes} bytes, exceeding the ${MAX_MODEL3D_VERSION_BLOB_BYTES} byte per-version limit`,
    )
  }

  const slug = slugifyTitle(input.title)
  const glbBlob = await storeArtifactBlob(db, {
    orgId: input.orgId,
    mimeType: 'model/gltf-binary',
    filename: `${slug}.glb`,
    data: input.output.glb,
    createdBy: input.createdBy,
  })
  const stepBlob = input.output.step
    ? await storeArtifactBlob(db, {
        orgId: input.orgId,
        mimeType: 'application/step',
        filename: `${slug}.step`,
        data: input.output.step,
        createdBy: input.createdBy,
      })
    : undefined
  const stlBlob = input.output.stl
    ? await storeArtifactBlob(db, {
        orgId: input.orgId,
        mimeType: 'model/stl',
        filename: `${slug}.stl`,
        data: input.output.stl,
        createdBy: input.createdBy,
      })
    : undefined
  const threemfBlob = input.output.threemf
    ? await storeArtifactBlob(db, {
        orgId: input.orgId,
        mimeType: 'model/3mf',
        filename: `${slug}.3mf`,
        data: input.output.threemf,
        createdBy: input.createdBy,
      })
    : undefined

  const manifest: Model3dManifest = {
    schema: 'morehelm.model3d.v1',
    title: input.title,
    source: input.source,
    geometry: {
      glbBlobId: glbBlob.id,
      ...(stepBlob ? { stepBlobId: stepBlob.id } : {}),
      ...(stlBlob ? { stlBlobId: stlBlob.id } : {}),
      ...(threemfBlob ? { threemfBlobId: threemfBlob.id } : {}),
      ...(input.output.boundsMm ? { boundsMm: input.output.boundsMm } : {}),
      ...(input.output.parts.length > 0 ? { parts: input.output.parts } : {}),
      ...(input.output.triangleCount !== undefined ? { triangleCount: input.output.triangleCount } : {}),
      ...(input.output.joints?.length ? { joints: input.output.joints } : {}),
      ...(input.output.steps?.length ? { steps: input.output.steps } : {}),
    },
  }
  const content = validateRichArtifactContent('model3d', JSON.stringify(manifest))
  const exports: Array<'glb' | 'step' | 'stl' | '3mf' | 'py'> = ['glb']
  if (stepBlob) exports.push('step')
  if (stlBlob) exports.push('stl')
  if (threemfBlob) exports.push('3mf')
  if (input.source.script) exports.push('py')
  return { manifest, content, exports }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

function artifactIdParam(request: FastifyRequest): string {
  const params = request.params as { id?: unknown }
  return typeof params.id === 'string' ? params.id : ''
}

function parseVersionParam(request: FastifyRequest): number {
  const params = request.params as { version?: unknown }
  const version = typeof params.version === 'string' ? Number(params.version) : NaN
  if (!Number.isInteger(version) || version < 1) throw new BadRequestError('version must be a positive integer')
  return version
}

async function requireRichArtifactRow(db: Db, orgId: string, id: string): Promise<RichArtifactRow> {
  const row = await getRichArtifactRow(db, orgId, id)
  if (!row) throw new NotFoundError('Artifact not found')
  return row
}

const MAX_ORG_SHARE_EXPIRY_DAYS = 365

/**
 * The deep link a member copies, with the token in the fragment.
 *
 * It used to be `/?artifact=<token>`, which put a credential live for
 * up to thirty days in the request line of every proxy between the
 * member and the hub — the hub's own logger redacted it, and nobody
 * else's did. Browsers don't send fragments, so a new link is seen by
 * the browser alone, exactly like an invite. The web client still
 * reads the query form, because links already pasted into chats and
 * documents shouldn't stop working to prove a point.
 */
function orgShareUrl(token: string): string {
  return `/#artifact=${encodeURIComponent(token)}`
}
const EXPORT_SANDBOX_CSP = "sandbox; default-src 'none'; frame-ancestors 'none'"

/**
 * Whether the user may SEE this artifact directly by ID: its creator always;
 * a conversation's sharees for conversation artifacts; everyone who can use
 * the project for standalone user-created project artifacts.
 *
 * Org-shared links (#14/#29) require presenting the share token on
 * `/api/artifacts/shared/:token*` rather than granting ID-only access.
 */
export async function isArtifactVisible(
  db: Db,
  session: { org: { id: string }; user: { id: string } },
  row: RichArtifactRow,
): Promise<boolean> {
  if (row.created_by === session.user.id) return true
  if (row.org_editable === 1) return true
  if (row.conversation_id) {
    return (
      (await findVisibleConversationRow(db, session.org.id, session.user.id, row.conversation_id, { thaw: false })) !==
      null
    )
  }
  return (
    row.project_id !== null &&
    row.origin === 'user' &&
    (await findProjectAccess(db, session.user.id, row.project_id)) !== null
  )
}

/** Whether the caller may edit content/title of this artifact (creator, or same-org teammate when org_editable = 1). */
export function isArtifactEditable(
  row: Pick<RichArtifactRow, 'created_by' | 'org_editable'>,
  userId: string,
): boolean {
  return row.created_by === userId || row.org_editable === 1
}

/** Whether the caller is allowed to see the source conversation metadata attached to an artifact. */
export async function canSeeArtifactConversation(
  db: Db,
  session: { org: { id: string }; user: { id: string } },
  row: RichArtifactRow,
): Promise<boolean> {
  if (row.created_by === session.user.id || !row.conversation_id) return true
  return (
    (await findVisibleConversationRow(db, session.org.id, session.user.id, row.conversation_id, { thaw: false })) !==
    null
  )
}

/** Leave out the project of an artifact when the person cannot open that project. */
export async function hidePrivateProject<T extends RichArtifactSummary>(
  db: Db,
  userId: string,
  artifact: T,
): Promise<T> {
  if (!artifact.projectId || (await findProjectAccess(db, userId, artifact.projectId))) return artifact
  return { ...artifact, projectId: undefined, projectName: undefined }
}

/** Resolve an active, non-expired org-shared artifact by token (signed-in org members only). */
async function requireSharedArtifactRow(
  db: Db,
  session: { org: { id: string }; user: { id: string } },
  rawToken: unknown,
): Promise<RichArtifactRow> {
  const governance = await getOrgGovernancePolicy(db, session.org.id)
  if (!governance.allowOrgArtifactLinks) {
    throw new ForbiddenError('org artifact link sharing is disabled by workspace governance policy')
  }
  const token = typeof rawToken === 'string' ? rawToken.trim() : ''
  if (!token) throw new NotFoundError('Artifact not found')
  const row = await getRichArtifactRowByShareToken(db, session.org.id, token)
  if (!row) throw new NotFoundError('Artifact not found')
  return row
}

/** Rendered exports allowed per user per window (#62). */
export const EXPORT_RATE_LIMIT_MAX = 60
export const EXPORT_RATE_LIMIT_WINDOW_MS = 300_000
/**
 * Rendered exports are the one artifact read that does real work: a
 * 1 MB document becomes a PDF or a DOCX in memory, and the document
 * budgets in artifact-export.ts bound one render, not a loop of them.
 * The limiter is per user rather than per IP, so a shared address
 * doesn't throttle a whole org, and source/CSV/HTML downloads aren't
 * counted — those are the stored bytes, and rate-limiting a download
 * the hub already has would only annoy people. In-process like the
 * auth limiter, so N processes allow N times the budget; that's a
 * sanity bound, not a billing meter.
 */
const renderedExportLimiter = new FixedWindowRateLimiter({
  max: EXPORT_RATE_LIMIT_MAX,
  windowMs: EXPORT_RATE_LIMIT_WINDOW_MS,
})

/** 3D CAD import & parametric rebuild calls allowed per user per window. */
export const CAD_WRITE_RATE_LIMIT_MAX = 20
export const CAD_WRITE_RATE_LIMIT_WINDOW_MS = 300_000
const cadWriteLimiter = new FixedWindowRateLimiter({
  max: CAD_WRITE_RATE_LIMIT_MAX,
  windowMs: CAD_WRITE_RATE_LIMIT_WINDOW_MS,
})

/** Test seam: drop every export window. */
export function resetExportRateLimits(): void {
  renderedExportLimiter.reset()
}

/** Test seam: drop every 3D import/rebuild rate-limit window. */
export function resetCadWriteRateLimits(): void {
  cadWriteLimiter.reset()
}

async function sendArtifactExport(
  db: Db,
  reply: FastifyReply,
  row: RichArtifactRow,
  query: Record<string, unknown>,
  userId: string,
): Promise<FastifyReply> {
  const format = (typeof query.format === 'string' && query.format ? query.format : 'source') as ExportFormat
  const allowed = EXPORT_FORMATS[row.kind]
  if (!allowed.includes(format)) {
    throw new BadRequestError(
      `A ${row.kind} artifact cannot be exported as ${format}; supported formats: ${allowed.join(', ')}`,
    )
  }
  let version = row.current_version
  if (typeof query.version === 'string' && query.version) {
    const parsed = Number(query.version)
    if (!Number.isInteger(parsed) || parsed < 1) throw new BadRequestError('version must be a positive integer')
    version = parsed
  }
  const found = await db.get<{ content: string }>(
    `SELECT content FROM rich_artifact_versions WHERE artifact_id = $1 AND version = $2`,
    [row.id, version],
  )
  if (!found) throw new NotFoundError('Artifact version not found')
  const slug = slugifyTitle(row.title)

  reply
    .header('cache-control', 'no-store')
    .header('x-content-type-options', 'nosniff')
    .header('content-security-policy', EXPORT_SANDBOX_CSP)

  if (row.kind === 'model3d') {
    if (format === 'source') {
      return reply
        .header('content-type', 'application/json; charset=utf-8')
        .header('content-disposition', `attachment; filename="${slug}.model3d.json"`)
        .send(found.content)
    }
    const manifest = parseModel3dManifest(found.content)
    if (!manifest) throw new BadRequestError('Artifact version does not contain a valid model3d manifest')
    if (format === 'py') {
      if (!manifest.source.script) {
        throw new NotFoundError('This 3D model version does not include a Python source script')
      }
      return reply
        .header('content-type', 'text/x-python; charset=utf-8')
        .header('content-disposition', `attachment; filename="${slug}.py"`)
        .send(manifest.source.script)
    }
    const blobSpec: Record<'glb' | 'step' | 'stl' | '3mf', { blobId?: string; mime: string; ext: string }> = {
      glb: { blobId: manifest.geometry.glbBlobId, mime: 'model/gltf-binary', ext: 'glb' },
      step: { blobId: manifest.geometry.stepBlobId, mime: 'application/step', ext: 'step' },
      stl: { blobId: manifest.geometry.stlBlobId, mime: 'model/stl', ext: 'stl' },
      '3mf': { blobId: manifest.geometry.threemfBlobId, mime: 'model/3mf', ext: '3mf' },
    }
    const spec = blobSpec[format as 'glb' | 'step' | 'stl' | '3mf']
    if (!spec?.blobId) {
      throw new NotFoundError(`This 3D model version does not include a ${format.toUpperCase()} export`)
    }
    const blob = await getArtifactBlob(db, row.org_id, spec.blobId)
    if (!blob) throw new NotFoundError('Artifact blob not found')
    return reply
      .header('content-type', spec.mime)
      .header('content-disposition', `attachment; filename="${slug}.${spec.ext}"`)
      .send(blob.data)
  }

  if (format === 'source' || format === 'csv' || format === 'html') {
    const isCsv = row.kind === 'sheet'
    const isHtml = row.kind === 'app'
    const contentType = isCsv
      ? 'text/csv; charset=utf-8'
      : isHtml
        ? 'text/html; charset=utf-8'
        : 'text/markdown; charset=utf-8'
    const ext = isCsv ? 'csv' : isHtml ? 'html' : 'md'
    const payload = isCsv ? sheetToSafeCsv(found.content) : found.content
    return reply
      .header('content-type', contentType)
      .header('content-disposition', `attachment; filename="${slug}.${ext}"`)
      .send(payload)
  }
  const decision = renderedExportLimiter.check(`user:${userId}|artifact.export.rendered`)
  if (!decision.allowed) {
    return reply
      .code(429)
      .header('retry-after', String(decision.retryAfterSeconds))
      .send({ error: RATE_LIMITED_ERROR })
  }
  if (format === 'pdf') {
    const pdf = await renderPdfInWorker(row.kind === 'slides' ? 'slides' : 'document', found.content)
    return reply
      .header('content-type', 'application/pdf')
      .header('content-disposition', `attachment; filename="${slug}.pdf"`)
      .send(pdf)
  }
  if (format === 'xlsx') {
    const xlsx = await sheetToXlsx(found.content, row.title)
    return reply
      .header('content-type', XLSX_MIME_TYPE)
      .header('content-disposition', `attachment; filename="${slug}.xlsx"`)
      .send(xlsx)
  }
  if (format === 'pptx') {
    const theme = query.theme === 'light' ? 'light' : 'dark'
    const pptx = await slidesToPptx(found.content, row.title, { theme })
    return reply
      .header('content-type', PPTX_MIME_TYPE)
      .header('content-disposition', `attachment; filename="${slug}.pptx"`)
      .send(pptx)
  }
  const docx = await markdownToDocx(found.content, row.title)
  return reply
    .header('content-type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    .header('content-disposition', `attachment; filename="${slug}.docx"`)
    .send(docx)
}

/** Load an artifact the user may see; invisible is the same 404 as missing. */
export async function requireVisibleArtifactRow(
  db: Db,
  session: { org: { id: string }; user: { id: string } },
  id: string,
): Promise<RichArtifactRow> {
  const row = await requireRichArtifactRow(db, session.org.id, id)
  if (!(await isArtifactVisible(db, session, row))) throw new NotFoundError('Artifact not found')
  return row
}

/**
 * Load an artifact the user may MANAGE (delete / publish / toggle org_editable):
 * the artifact's creator only. A user who can see it but did not create it gets
 * 403; anyone else a 404.
 */
export async function requireOwnedArtifactRow(
  db: Db,
  session: { org: { id: string }; user: { id: string } },
  id: string,
): Promise<RichArtifactRow> {
  const row = await requireRichArtifactRow(db, session.org.id, id)
  if (row.created_by === session.user.id) return row
  if (await isArtifactVisible(db, session, row)) {
    throw new ForbiddenError('this artifact is shared with you read-only; only its creator can edit it')
  }
  throw new NotFoundError('Artifact not found')
}

function slugifyTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return slug || 'artifact'
}

type ExportFormat =
  | 'source'
  | 'pdf'
  | 'docx'
  | 'pptx'
  | 'csv'
  | 'xlsx'
  | 'html'
  | 'glb'
  | 'step'
  | 'stl'
  | '3mf'
  | 'py'

const EXPORT_FORMATS: Record<RichArtifactKind, readonly ExportFormat[]> = {
  document: ['source', 'pdf', 'docx'],
  slides: ['source', 'pdf', 'pptx'],
  sheet: ['source', 'csv', 'xlsx'],
  app: ['source', 'html'],
  model3d: ['source', 'glb', 'step', 'stl', '3mf', 'py'],
}

export function registerArtifactRoutes(
  app: FastifyInstance,
  db: Db,
  deps: ArtifactRouteDeps = {},
): void {
  const cadRunner = deps.cadRunner ?? createCadRunner()
  app.get('/api/artifacts', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const query = request.query as Record<string, unknown>
      const clauses = ['a.org_id = $1']
      const params: unknown[] = [session.org.id]
      if (typeof query.kind === 'string' && query.kind) {
        if (!isRichArtifactKind(query.kind)) throw new BadRequestError(`Unknown artifact kind: ${query.kind}`)
        params.push(query.kind)
        clauses.push(`a.kind = $${params.length}`)
      }
      if (typeof query.q === 'string' && query.q.trim()) {
        params.push(`%${query.q.trim().replace(/[%_\\]/g, '\\$&')}%`)
        clauses.push(`a.title ILIKE $${params.length}`)
      }
      if (typeof query.conversationId === 'string' && query.conversationId) {
        params.push(query.conversationId)
        clauses.push(`a.conversation_id = $${params.length}`)
      }
      if (typeof query.projectId === 'string' && query.projectId) {
        params.push(query.projectId)
        clauses.push(`a.project_id = $${params.length}`)
      }
      // Per-user visibility (mirrors isArtifactVisible): the creator's
      // artifacts, workspace co-editable artifacts (`org_editable = 1`),
      // artifacts of conversations shared with the caller, and standalone
      // user-created artifacts of projects they can use (never run artifacts detached from a
      // deleted private conversation).
      const projectAccess = await loadProjectAccess(db, session.user.id)
      params.push([...projectAccess.keys()])
      const projectsParam = `$${params.length}`
      params.push(session.user.id)
      clauses.push(
        `(a.created_by = $${params.length}
          OR a.org_editable = 1
          OR EXISTS (SELECT 1 FROM conversation_shares s
                      WHERE s.conversation_id = a.conversation_id
                        AND s.shared_with_user_id = $${params.length})
          OR (a.conversation_id IS NULL AND a.project_id = ANY(${projectsParam}) AND a.origin = 'user'))`,
      )
      const rows = await db.all<RichArtifactRow>(
        `SELECT ${RICH_ARTIFACT_SELECT} ${RICH_ARTIFACT_FROM}
         WHERE ${clauses.join(' AND ')}
         ORDER BY a.updated_at DESC, a.id ASC`,
        params,
      )
      const summaries = []
      for (const row of rows) {
        const canSeeConvo = await canSeeArtifactConversation(db, session, row)
        if (row.project_id && !projectAccess.has(row.project_id)) row.project_id = row.project_name = null
        summaries.push(
          rowToRichArtifactSummary(row, {
            viewerUserId: session.user.id,
            redactConversation: !canSeeConvo,
          }),
        )
      }
      return reply.send(summaries)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/artifacts', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const body = asRecord(request.body)
      if (!isRichArtifactKind(body.kind)) {
        throw new BadRequestError('kind must be one of: document, sheet, slides, app, model3d')
      }
      const kind = body.kind
      const content = validateRichArtifactContent(kind, body.content)
      if (kind === 'model3d') {
        await assertModel3dBlobReferencesAllowed(db, session.org.id, session.user.id, null, content)
      }

      let conversationId: string | null = null
      let projectId: string | null = null
      if (typeof body.conversationId === 'string' && body.conversationId) {
        const conversation = await requireCreatorConversationRow(
          db,
          session.org.id,
          session.user.id,
          body.conversationId,
        )
        conversationId = conversation.id
        projectId = conversation.project_id ?? null
      }
      if (typeof body.projectId === 'string' && body.projectId) {
        const project = await requireProjectRow(db, session.org.id, body.projectId, session.user.id)
        if (conversationId && projectId && project.id !== projectId) {
          throw new BadRequestError("projectId does not match the conversation's project")
        }
        projectId = project.id
      }
      const title = resolveRichArtifactTitle(kind, content, body.title)
      const created = await createRichArtifact(db, {
        orgId: session.org.id,
        kind,
        title,
        content,
        origin: 'user',
        createdBy: session.user.id,
        conversationId,
        projectId,
      })
      if (!created) throw new Error('Failed to create artifact')
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.artifactCreate,
        targetType: 'artifact',
        targetId: created.id,
        metadata: { kind, title },
        ip: clientIp(request),
      })
      return reply.send(await hidePrivateProject(db, session.user.id, created))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  // Direct 3D model import (`.glb`, `.step`, `.stp`, `.stl`, `.3mf`) via JSON base64.
  // Registered before `/api/artifacts/:id`.
  app.post(
    '/api/artifacts/import-3d',
    { bodyLimit: MAX_IMPORT_3D_BODY_LIMIT_BYTES },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const rateDecision = cadWriteLimiter.check(`user:${session.user.id}|artifact.import_3d`)
        if (!rateDecision.allowed) {
          return reply
            .code(429)
            .header('retry-after', String(rateDecision.retryAfterSeconds))
            .send({ error: RATE_LIMITED_ERROR })
        }
        const body = asRecord(request.body)
        const rawFilename = typeof body.filename === 'string' ? body.filename : ''
        const safeFilename = sanitizeCadInputFilename(rawFilename)
        const format = cadExtensionToFormat(safeFilename)

        if (typeof body.dataBase64 !== 'string' || !body.dataBase64.trim()) {
          throw new BadRequestError('dataBase64 is required')
        }
        const cleanedBase64 = body.dataBase64.replace(/\s+/g, '')
        if (cleanedBase64.length === 0 || cleanedBase64.length > MAX_IMPORT_3D_BASE64_LENGTH) {
          throw new BadRequestError('3D model upload exceeds the 25 MiB limit')
        }
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleanedBase64)) {
          throw new BadRequestError('dataBase64 is not valid base64')
        }
        const rawBytes = Buffer.from(cleanedBase64, 'base64')
        if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_CAD_BLOB_BYTES) {
          throw new BadRequestError(`3D model payload must be between 1 and ${MAX_CAD_BLOB_BYTES} bytes`)
        }
        validateCadBinaryMagic(format, rawBytes)

        let engine: Model3dSourceEngine = 'external'
        if (body.engine !== undefined) {
          if (typeof body.engine !== 'string' || !IMPORT_3D_ENGINES.has(body.engine as Model3dSourceEngine)) {
            throw new BadRequestError('engine must be one of: solidworks, autodesk, openscad, sculta, external')
          }
          engine = body.engine as Model3dSourceEngine
        }

        let conversationId: string | null = null
        let projectId: string | null = null
        if (typeof body.conversationId === 'string' && body.conversationId) {
          const conversation = await requireCreatorConversationRow(
            db,
            session.org.id,
            session.user.id,
            body.conversationId,
          )
          conversationId = conversation.id
          projectId = conversation.project_id ?? null
        }
        if (typeof body.projectId === 'string' && body.projectId) {
          const project = await requireProjectRow(db, session.org.id, body.projectId, session.user.id)
          if (conversationId && projectId && project.id !== projectId) {
            throw new BadRequestError("projectId does not match the conversation's project")
          }
          projectId = project.id
        }

        const title = resolveRichArtifactTitle(
          'model3d',
          '',
          typeof body.title === 'string' && body.title.trim()
            ? body.title
            : defaultTitleFromCadFilename(safeFilename),
        )

        let output: CadRunOutput
        if (format === 'glb') {
          output = { glb: glbInMillimetres(rawBytes), parts: [] }
        } else {
          const converted = await cadRunner.convertModel({ filename: safeFilename, data: rawBytes })
          output = {
            ...converted,
            ...(format === 'step' && !converted.step ? { step: rawBytes } : {}),
            ...(format === 'stl' && !converted.stl ? { stl: rawBytes } : {}),
            ...(format === '3mf' && !converted.threemf ? { threemf: rawBytes } : {}),
          }
        }

        const created = await withTransaction(db, async (tx) => {
          const persisted = await persistModel3dOutputs(tx, {
            orgId: session.org.id,
            createdBy: session.user.id,
            title,
            source: { engine, sourcePath: safeFilename },
            output,
          })
          const rowCreated = await createRichArtifact(tx, {
            orgId: session.org.id,
            kind: 'model3d',
            title,
            content: persisted.content,
            origin: 'user',
            createdBy: session.user.id,
            conversationId,
            projectId,
          })
          if (!rowCreated) throw new Error('Failed to create model3d artifact')
          return rowCreated
        })

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.artifactCreate,
          targetType: 'artifact',
          targetId: created.id,
          metadata: { kind: 'model3d', title, imported: true, engine, format },
          ip: clientIp(request),
        })
        return reply.send(await hidePrivateProject(db, session.user.id, created))
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  // Org-internal shared artifact links (#12, #14, #29): strictly signed-in org
  // members presenting the active, non-expired token (never public/anonymous).
  // Registered before `/api/artifacts/:id`.
  app.get('/api/artifacts/shared/:token', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const params = request.params as { token?: unknown }
      const row = await requireSharedArtifactRow(db, session, params.token)
      const canSeeConversation =
        row.created_by === session.user.id ||
        !row.conversation_id ||
        (await findVisibleConversationRow(db, session.org.id, session.user.id, row.conversation_id, { thaw: false })) !== null
      const detail = await getRichArtifactDetail(db, session.org.id, row.id, {
        viewerUserId: session.user.id,
        redactConversation: !canSeeConversation,
      })
      if (!detail) throw new NotFoundError('Artifact not found')
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.artifactSharedRead,
        targetType: 'artifact',
        targetId: row.id,
        metadata: { kind: row.kind, title: row.title, via: 'shared_link' },
        ip: clientIp(request),
      })
      return reply.send(await hidePrivateProject(db, session.user.id, detail))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get(
    '/api/artifacts/shared/:token/versions/:version',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const params = request.params as { token?: unknown }
        const row = await requireSharedArtifactRow(db, session, params.token)
        const version = parseVersionParam(request)
        const found = await db.get<{ content: string; created_by: string | null; created_at: string }>(
          `SELECT content, created_by, created_at FROM rich_artifact_versions
           WHERE artifact_id = $1 AND version = $2`,
          [row.id, version],
        )
        if (!found) throw new NotFoundError('Artifact version not found')
        // Version reads through a link are reads through a link (#59).
        // Auditing only the detail and export routes left the one path
        // that walks the whole history invisible, which is exactly the
        // path an owner would want to see after disclosing a token.
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.artifactSharedRead,
          targetType: 'artifact',
          targetId: row.id,
          metadata: { kind: row.kind, title: row.title, via: 'shared_version', version },
          ip: clientIp(request),
        })
        const body: RichArtifactVersionContent = {
          artifactId: row.id,
          version,
          content: found.content,
          createdAt: found.created_at,
        }
        if (found.created_by) body.createdBy = found.created_by
        return reply.send(body)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.get(
    '/api/artifacts/shared/:token/export',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const params = request.params as { token?: unknown }
        const row = await requireSharedArtifactRow(db, session, params.token)
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.artifactSharedRead,
          targetType: 'artifact',
          targetId: row.id,
          metadata: { kind: row.kind, title: row.title, via: 'shared_export' },
          ip: clientIp(request),
        })
        return await sendArtifactExport(db, reply, row, request.query as Record<string, unknown>, session.user.id)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.get(
    '/api/artifacts/shared/:token/blobs/:blobId',
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const session = await requireSession(db, request)
        const params = request.params as { token?: unknown; blobId?: unknown }
        const blobId = typeof params.blobId === 'string' ? params.blobId.trim() : ''
        if (!blobId) throw new NotFoundError('Artifact blob not found')

        const row = await requireSharedArtifactRow(db, session, params.token)
        if (row.kind !== 'model3d') throw new NotFoundError('Artifact blob not found')

        const query = request.query as Record<string, unknown>
        let version = row.current_version
        if (typeof query.version === 'string' && query.version) {
          const parsed = Number(query.version)
          if (!Number.isInteger(parsed) || parsed < 1) {
            throw new BadRequestError('version must be a positive integer')
          }
          version = parsed
        }

        const found = await db.get<{ content: string }>(
          `SELECT content FROM rich_artifact_versions WHERE artifact_id = $1 AND version = $2`,
          [row.id, version],
        )
        if (!found) throw new NotFoundError('Artifact blob not found')

        const manifest = parseModel3dManifest(found.content)
        if (!manifest || !collectModel3dBlobIds(manifest).has(blobId)) {
          throw new NotFoundError('Artifact blob not found')
        }

        const blob = await getArtifactBlob(db, session.org.id, blobId)
        if (!blob) throw new NotFoundError('Artifact blob not found')

        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.artifactSharedRead,
          targetType: 'artifact',
          targetId: row.id,
          metadata: { kind: row.kind, title: row.title, via: 'shared_blob', version },
          ip: clientIp(request),
        })

        const safeMime = ALLOWED_BLOB_SERVE_MIMES.has(blob.mimeType)
          ? blob.mimeType
          : 'application/octet-stream'
        return reply
          .header('cache-control', 'no-store')
          .header('x-content-type-options', 'nosniff')
          .header('content-security-policy', EXPORT_SANDBOX_CSP)
          .header('content-type', safeMime)
          .send(blob.data)
      } catch (err) {
        return sendError(reply, err)
      }
    },
  )

  app.post('/api/artifacts/:id/publish', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const governance = await getOrgGovernancePolicy(db, session.org.id)
      if (!governance.allowOrgArtifactLinks) {
        throw new ForbiddenError('org artifact link sharing is disabled by workspace governance policy')
      }
      const row = await requireOwnedArtifactRow(db, session, artifactIdParam(request))
      const body = asRecord(request.body)
      const rotate = body.rotate === true
      const hasExplicitExpiry = Object.prototype.hasOwnProperty.call(body, 'expiresInDays')
      let expiresInDays = DEFAULT_ORG_SHARE_EXPIRY_DAYS
      if (hasExplicitExpiry) {
        const parsed = body.expiresInDays
        if (
          typeof parsed !== 'number' ||
          !Number.isInteger(parsed) ||
          parsed < 1 ||
          parsed > MAX_ORG_SHARE_EXPIRY_DAYS
        ) {
          throw new BadRequestError(
            `expiresInDays must be an integer between 1 and ${MAX_ORG_SHARE_EXPIRY_DAYS}`,
          )
        }
        expiresInDays = parsed
      }
      const now = nowIso()
      // NULL expiry reads as inactive here too (#59), so publishing
      // again mints a bounded link instead of handing back the
      // permanent one the read paths now refuse.
      const existingActive =
        Boolean(row.org_share_token && row.org_shared_at) &&
        Boolean(row.org_share_expires_at) &&
        row.org_share_expires_at! > now
      if (existingActive && !rotate && !hasExplicitExpiry) {
        return reply.send({
          artifactId: row.id,
          orgShareToken: row.org_share_token!,
          orgSharedAt: row.org_shared_at!,
          ...(row.org_share_expires_at ? { orgShareExpiresAt: row.org_share_expires_at } : {}),
          url: orgShareUrl(row.org_share_token!),
        })
      }
      const token =
        existingActive && !rotate && row.org_share_token
          ? row.org_share_token
          : randomBytes(24).toString('base64url')
      const expiresAt = new Date(Date.now() + expiresInDays * 24 * 60 * 60_000).toISOString()
      await db.run(
        `UPDATE rich_artifacts
            SET org_share_token = $1, org_shared_at = $2, org_share_expires_at = $3, updated_at = $4
          WHERE id = $5 AND org_id = $6`,
        [token, now, expiresAt, now, row.id, session.org.id],
      )
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.artifactPublish,
        targetType: 'artifact',
        targetId: row.id,
        metadata: { kind: row.kind, title: row.title, scope: 'org', rotate, expiresInDays },
        ip: clientIp(request),
      })
      return reply.send({
        artifactId: row.id,
        orgShareToken: token,
        orgSharedAt: now,
        orgShareExpiresAt: expiresAt,
        url: orgShareUrl(token),
      })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete('/api/artifacts/:id/publish', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireOwnedArtifactRow(db, session, artifactIdParam(request))
      if (row.org_share_token) {
        await db.run(
          `UPDATE rich_artifacts
              SET org_share_token = NULL, org_shared_at = NULL, org_share_expires_at = NULL, updated_at = $1
            WHERE id = $2 AND org_id = $3`,
          [nowIso(), row.id, session.org.id],
        )
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.artifactUnpublish,
          targetType: 'artifact',
          targetId: row.id,
          metadata: { kind: row.kind, title: row.title },
          ip: clientIp(request),
        })
      }
      return reply.send({ ok: true })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/artifacts/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireVisibleArtifactRow(db, session, artifactIdParam(request))
      const canSeeConvo = await canSeeArtifactConversation(db, session, row)
      const detail = await getRichArtifactDetail(db, session.org.id, row.id, {
        viewerUserId: session.user.id,
        redactConversation: !canSeeConvo,
      })
      if (!detail) throw new NotFoundError('Artifact not found')
      return reply.send(await hidePrivateProject(db, session.user.id, detail))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.patch('/api/artifacts/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireVisibleArtifactRow(db, session, artifactIdParam(request))
      const body = asRecord(request.body)
      const hasTitle = Object.prototype.hasOwnProperty.call(body, 'title')
      const hasOrgEditable = Object.prototype.hasOwnProperty.call(body, 'orgEditable')
      if (!hasTitle && !hasOrgEditable) {
        throw new BadRequestError('title is required')
      }

      const isCreator = row.created_by === session.user.id
      if (hasOrgEditable) {
        if (!isCreator) {
          throw new ForbiddenError('only the artifact creator can change workspace co-editing')
        }
        if (typeof body.orgEditable !== 'boolean') {
          throw new BadRequestError('orgEditable must be a boolean')
        }
      }

      let nextTitle = row.title
      if (hasTitle) {
        if (!isArtifactEditable(row, session.user.id)) {
          throw new ForbiddenError('this artifact is shared with you read-only; only its creator can edit it')
        }
        if (typeof body.title !== 'string' || !body.title.trim()) {
          throw new BadRequestError('title is required')
        }
        nextTitle = resolveRichArtifactTitle(row.kind, '', body.title)
      }

      const nextOrgEditable = hasOrgEditable ? (body.orgEditable ? 1 : 0) : row.org_editable
      const changed = await db.run(
        'UPDATE rich_artifacts SET title = $1, org_editable = $2, updated_at = $3 WHERE id = $4 AND org_id = $5',
        [nextTitle, nextOrgEditable, nowIso(), row.id, session.org.id],
      )
      // A delete landing anywhere after the existence check above makes
      // the update a not-found, never a 500 from dereferencing the
      // vanished row on the re-fetch (review round 3, Q-A9).
      if (changed === 0) throw new NotFoundError('Artifact not found')
      const updated = await getRichArtifactRow(db, session.org.id, row.id)
      if (!updated) throw new NotFoundError('Artifact not found')

      if (hasOrgEditable && nextOrgEditable !== row.org_editable) {
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.artifactCollabToggle,
          targetType: 'artifact',
          targetId: row.id,
          metadata: { kind: row.kind, orgEditable: nextOrgEditable === 1 },
          ip: clientIp(request),
        })
        await deps.collabHub?.notifyPermissionsChanged(
          session.org.id,
          row.id,
          nextOrgEditable === 1,
        )
      }
      if (hasTitle) {
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.artifactUpdate,
          targetType: 'artifact',
          targetId: row.id,
          metadata: { kind: row.kind, title: nextTitle },
          ip: clientIp(request),
        })
      }
      const canSeeConvo = await canSeeArtifactConversation(db, session, updated)
      return reply.send(
        await hidePrivateProject(
          db,
          session.user.id,
          rowToRichArtifactSummary(updated, {
            viewerUserId: session.user.id,
            redactConversation: !canSeeConvo,
          }),
        ),
      )
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.delete('/api/artifacts/:id', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireOwnedArtifactRow(db, session, artifactIdParam(request))
      // One transaction with the artifact row locked: the versions,
      // comments, and the artifact are deleted together or not at all (a partial
      // failure once left a listed artifact with all content gone),
      // and a version append racing the delete serializes on the same
      // lock append takes, so it can never leave orphan version rows
      // behind (review round 3, Q-A3). The foreign keys (ON DELETE CASCADE)
      // are the storage-level backstop for the same invariant.
      await withTransaction(db, async (tx) => {
        const locked = await tx.get<{ id: string }>(
          'SELECT id FROM rich_artifacts WHERE id = $1 AND org_id = $2 FOR UPDATE',
          [row.id, session.org.id],
        )
        if (!locked) throw new NotFoundError('Artifact not found')

        const candidateBlobIds = new Set<string>()
        if (row.kind === 'model3d') {
          const versions = await tx.all<{ content: string }>(
            'SELECT content FROM rich_artifact_versions WHERE artifact_id = $1',
            [row.id],
          )
          for (const versionRow of versions) {
            const parsed = parseModel3dManifest(versionRow.content)
            if (parsed) {
              for (const blobId of collectModel3dBlobIds(parsed)) {
                candidateBlobIds.add(blobId)
              }
            }
          }
        }

        await tx.run('DELETE FROM artifact_comments WHERE artifact_id = $1 AND org_id = $2', [
          row.id,
          session.org.id,
        ])
        await tx.run('DELETE FROM rich_artifact_versions WHERE artifact_id = $1', [row.id])
        await tx.run('DELETE FROM rich_artifacts WHERE id = $1 AND org_id = $2', [
          row.id,
          session.org.id,
        ])

        if (candidateBlobIds.size > 0) {
          const remaining = await tx.all<{ content: string }>(
            `SELECT v.content
               FROM rich_artifact_versions v
               JOIN rich_artifacts a ON a.id = v.artifact_id
              WHERE a.org_id = $1 AND a.kind = 'model3d'`,
            [session.org.id],
          )
          const stillReferenced = new Set<string>()
          for (const rem of remaining) {
            const parsed = parseModel3dManifest(rem.content)
            if (parsed) {
              for (const blobId of collectModel3dBlobIds(parsed)) {
                stillReferenced.add(blobId)
              }
            }
          }
          const unreferencedIds = [...candidateBlobIds].filter((id) => !stillReferenced.has(id))
          if (unreferencedIds.length > 0) {
            await tx.run(
              `DELETE FROM artifact_blobs
                WHERE org_id = $1 AND id = ANY($2::text[])`,
              [session.org.id, unreferencedIds],
            )
          }
        }
      })
      deps.collabHub?.notifyArtifactDeleted(session.org.id, row.id)
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.artifactDelete,
        targetType: 'artifact',
        targetId: row.id,
        metadata: { kind: row.kind, title: row.title },
        ip: clientIp(request),
      })
      return reply.send({ ok: true })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/artifacts/:id/versions', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireVisibleArtifactRow(db, session, artifactIdParam(request))
      if (!isArtifactEditable(row, session.user.id)) {
        throw new ForbiddenError(
          'this artifact is shared with you read-only; ask its creator to enable workspace co-editing',
        )
      }
      const body = asRecord(request.body)
      const content = validateRichArtifactContent(row.kind, body.content)
      if (row.kind === 'model3d') {
        await assertModel3dBlobReferencesAllowed(db, session.org.id, session.user.id, row.id, content)
      }
      // Optional optimistic-concurrency claim: the version the
      // caller's edit was based on. The library editor always sends
      // it; a mismatch is a 409 naming the current version, never a
      // silent displacement. Absent = a plain append (no claim).
      const baseVersion = body.baseVersion
      if (
        baseVersion !== undefined &&
        (typeof baseVersion !== 'number' || !Number.isInteger(baseVersion) || baseVersion < 1)
      ) {
        throw new BadRequestError('baseVersion must be a positive integer')
      }

      // Flush any dirty uncheckpointed live room edits BEFORE checking baseVersion
      // or appending a new version so teammate co-edits are never silently lost.
      const flushed = await deps.collabHub?.flushRoomIfDirty(
        session.org.id,
        row.id,
        async (dirtyContent) => {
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
        },
      )

      // When a user clicks "Save version" with the exact same content that was
      // just flushed from their live room on the same baseVersion, return the
      // flushed version cleanly instead of rejecting with a spurious 409.
      if (
        flushed?.flushedVersion !== null &&
        flushed?.flushedVersion !== undefined &&
        baseVersion !== undefined &&
        baseVersion === flushed.previousPersistedVersion &&
        content === flushed.flushedContent
      ) {
        const flushedDetail = await getRichArtifactDetail(db, session.org.id, row.id, {
          viewerUserId: session.user.id,
        })
        if (!flushedDetail) throw new NotFoundError('Artifact not found')
        const canSeeConvo = await canSeeArtifactConversation(db, session, row)
        const payload = canSeeConvo
          ? flushedDetail
          : {
              ...flushedDetail,
              conversationId: undefined,
              conversationTitle: undefined,
              sourceMessageId: undefined,
            }
        await writeAudit(db, {
          orgId: session.org.id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.artifactUpdate,
          targetType: 'artifact',
          targetId: row.id,
          metadata: { kind: row.kind, title: row.title, version: flushedDetail.currentVersion },
          ip: clientIp(request),
        })
        return reply.send(await hidePrivateProject(db, session.user.id, payload))
      }

      const updated = await appendRichArtifactVersion(
        db,
        session.org.id,
        row.id,
        content,
        session.user.id,
        baseVersion,
      )
      if (!updated) throw new NotFoundError('Artifact not found')
      const canSeeConvo = await canSeeArtifactConversation(db, session, row)
      const payload = canSeeConvo
        ? updated
        : {
            ...updated,
            conversationId: undefined,
            conversationTitle: undefined,
            sourceMessageId: undefined,
          }
      deps.collabHub?.notifyExternalVersion(
        session.org.id,
        row.id,
        updated.currentVersion,
        updated.content,
        session.user.id,
        updated.updatedAt,
      )
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.artifactUpdate,
        targetType: 'artifact',
        targetId: row.id,
        metadata: { kind: row.kind, title: row.title, version: updated.currentVersion },
        ip: clientIp(request),
      })
      return reply.send(await hidePrivateProject(db, session.user.id, payload))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/artifacts/:id/versions/:version', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireVisibleArtifactRow(db, session, artifactIdParam(request))
      const version = parseVersionParam(request)
      const found = await db.get<{ content: string; created_by: string | null; created_at: string }>(
        `SELECT content, created_by, created_at FROM rich_artifact_versions
         WHERE artifact_id = $1 AND version = $2`,
        [row.id, version],
      )
      if (!found) throw new NotFoundError('Artifact version not found')
      const body: RichArtifactVersionContent = {
        artifactId: row.id,
        version,
        content: found.content,
        createdAt: found.created_at,
      }
      if (found.created_by) body.createdBy = found.created_by
      return reply.send(body)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/artifacts/:id/blobs/:blobId', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const params = request.params as { id?: unknown; blobId?: unknown }
      const artifactId = typeof params.id === 'string' ? params.id : ''
      const blobId = typeof params.blobId === 'string' ? params.blobId.trim() : ''
      if (!blobId) throw new NotFoundError('Artifact blob not found')

      const row = await requireVisibleArtifactRow(db, session, artifactId)
      if (row.kind !== 'model3d') throw new NotFoundError('Artifact blob not found')

      const query = request.query as Record<string, unknown>
      let version = row.current_version
      if (typeof query.version === 'string' && query.version) {
        const parsed = Number(query.version)
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new BadRequestError('version must be a positive integer')
        }
        version = parsed
      }

      const found = await db.get<{ content: string }>(
        `SELECT content FROM rich_artifact_versions WHERE artifact_id = $1 AND version = $2`,
        [row.id, version],
      )
      if (!found) throw new NotFoundError('Artifact blob not found')

      const manifest = parseModel3dManifest(found.content)
      if (!manifest || !collectModel3dBlobIds(manifest).has(blobId)) {
        throw new NotFoundError('Artifact blob not found')
      }

      const blob = await getArtifactBlob(db, session.org.id, blobId)
      if (!blob) throw new NotFoundError('Artifact blob not found')

      const safeMime = ALLOWED_BLOB_SERVE_MIMES.has(blob.mimeType)
        ? blob.mimeType
        : 'application/octet-stream'
      return reply
        .header('cache-control', 'no-store')
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', EXPORT_SANDBOX_CSP)
        .header('content-type', safeMime)
        .send(blob.data)
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.post('/api/artifacts/:id/rebuild', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const rateDecision = cadWriteLimiter.check(`user:${session.user.id}|artifact.rebuild`)
      if (!rateDecision.allowed) {
        return reply
          .code(429)
          .header('retry-after', String(rateDecision.retryAfterSeconds))
          .send({ error: RATE_LIMITED_ERROR })
      }
      const row = await requireVisibleArtifactRow(db, session, artifactIdParam(request))
      if (!isArtifactEditable(row, session.user.id)) {
        throw new ForbiddenError(
          'this artifact is shared with you read-only; ask its creator to enable workspace co-editing',
        )
      }
      if (row.kind !== 'model3d') {
        throw new BadRequestError('Only model3d artifacts support parametric rebuilds')
      }

      const flushed = await deps.collabHub?.flushRoomIfDirty(
        session.org.id,
        row.id,
        async (dirtyContent) => {
          await assertModel3dBlobReferencesAllowed(
            db,
            session.org.id,
            session.user.id,
            row.id,
            dirtyContent,
          )
          const saved = await appendRichArtifactVersion(
            db,
            session.org.id,
            row.id,
            dirtyContent,
            session.user.id,
          )
          return saved ? { version: saved.currentVersion, updatedAt: saved.updatedAt } : null
        },
      )
      const effectiveCurrentVersion = flushed?.flushedVersion ?? row.current_version

      const currentVersionRow = await db.get<{ content: string }>(
        `SELECT content FROM rich_artifact_versions WHERE artifact_id = $1 AND version = $2`,
        [row.id, effectiveCurrentVersion],
      )
      if (!currentVersionRow) throw new NotFoundError('Artifact version not found')
      const currentManifest = parseModel3dManifest(currentVersionRow.content)
      if (!currentManifest) throw new BadRequestError('Current version does not contain a valid model3d manifest')
      if (currentManifest.source.engine !== 'build123d' || !currentManifest.source.script?.trim()) {
        throw new BadRequestError('This 3D model does not have a parametric build123d source script')
      }

      const body = asRecord(request.body)
      const rawParams = body.parameters
      if (
        rawParams === undefined ||
        rawParams === null ||
        typeof rawParams !== 'object' ||
        Array.isArray(rawParams)
      ) {
        throw new BadRequestError('parameters must be an object mapping parameter names to finite numbers')
      }

      const baseVersion = body.baseVersion
      if (
        baseVersion !== undefined &&
        (typeof baseVersion !== 'number' || !Number.isInteger(baseVersion) || baseVersion < 1)
      ) {
        throw new BadRequestError('baseVersion must be a positive integer')
      }
      if (baseVersion !== undefined && effectiveCurrentVersion !== baseVersion) {
        throw new ConflictError(
          `this save was based on version ${baseVersion}, but the current version is ${effectiveCurrentVersion}; reload the artifact and re-apply your edit — nothing was overwritten`,
        )
      }

      const suppliedEntries = Object.entries(rawParams as Record<string, unknown>)
      const paramValues: Record<string, number> = {}
      let updatedParameters: Model3dParameter[] | undefined

      if (currentManifest.source.parameters && currentManifest.source.parameters.length > 0) {
        const byName = new Map(currentManifest.source.parameters.map((p) => [p.name, p]))
        const updates = new Map<string, number>()
        for (const [name, rawVal] of suppliedEntries) {
          const def = byName.get(name)
          if (!def) throw new BadRequestError(`Unknown parameter "${name}"`)
          if (typeof rawVal !== 'number' || !Number.isFinite(rawVal)) {
            throw new BadRequestError(`Parameter "${name}" must be a finite number`)
          }
          if (rawVal < def.min || rawVal > def.max) {
            throw new BadRequestError(
              `Parameter "${name}" (${rawVal}) must be between ${def.min} and ${def.max}`,
            )
          }
          updates.set(name, rawVal)
        }
        updatedParameters = currentManifest.source.parameters.map((def) => {
          const nextValue = updates.has(def.name) ? updates.get(def.name)! : def.value
          paramValues[def.name] = nextValue
          return { ...def, value: nextValue }
        })
      } else {
        for (const [name, rawVal] of suppliedEntries) {
          if (!isValidModel3dParamName(name)) {
            throw new BadRequestError(`Parameter "${name}" is not a valid identifier`)
          }
          if (typeof rawVal !== 'number' || !Number.isFinite(rawVal)) {
            throw new BadRequestError(`Parameter "${name}" must be a finite number`)
          }
          paramValues[name] = rawVal
        }
      }

      let script = currentManifest.source.script
      if (body.edits !== undefined) {
        const parts = currentManifest.geometry.parts?.map((p) => p.id) ?? []
        script = appendHandEdits(script, parseHandEdits(body.edits, parts))
        if (script.length > MAX_MODEL3D_SCRIPT_LENGTH) {
          throw new BadRequestError('This model has too many saved hand edits. Ask the AI to tidy up its script.')
        }
      }

      const output = await cadRunner.runBuild123d({ script, parameters: paramValues })

      const updated = await withTransaction(db, async (tx) => {
        const persisted = await persistModel3dOutputs(tx, {
          orgId: session.org.id,
          createdBy: session.user.id,
          title: row.title,
          source: {
            engine: 'build123d',
            script,
            ...(updatedParameters ? { parameters: updatedParameters } : {}),
          },
          output,
        })
        const appended = await appendRichArtifactVersion(
          tx,
          session.org.id,
          row.id,
          persisted.content,
          session.user.id,
          baseVersion,
        )
        if (!appended) throw new NotFoundError('Artifact not found')
        return appended
      })

      const canSeeConvo = await canSeeArtifactConversation(db, session, row)
      const payload = canSeeConvo
        ? updated
        : {
            ...updated,
            conversationId: undefined,
            conversationTitle: undefined,
            sourceMessageId: undefined,
          }

      deps.collabHub?.notifyExternalVersion(
        session.org.id,
        row.id,
        updated.currentVersion,
        updated.content,
        session.user.id,
        updated.updatedAt,
      )
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.artifactUpdate,
        targetType: 'artifact',
        targetId: row.id,
        metadata: { kind: 'model3d', title: row.title, version: updated.currentVersion, rebuild: true },
        ip: clientIp(request),
      })
      return reply.send(await hidePrivateProject(db, session.user.id, payload))
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/artifacts/:id/export', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      const row = await requireVisibleArtifactRow(db, session, artifactIdParam(request))
      return await sendArtifactExport(db, reply, row, request.query as Record<string, unknown>, session.user.id)
    } catch (err) {
      return sendError(reply, err)
    }
  })
}
