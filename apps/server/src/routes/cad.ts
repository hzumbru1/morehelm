/**
 * Streamable HTTP MCP endpoint for Hub 3D CAD (`morehelm-cad`):
 *
 *   POST   /api/cad/mcp   JSON-RPC 2.0 MCP endpoint (run-scoped Bearer grant)
 *   DELETE /api/cad/mcp   204 session close & grant revocation
 *
 * Exposes `cad_run_build123d` (parametric `build123d` execution inside the
 * `--network=none` sandboxed CAD runner) and `cad_ingest_model` (binary read
 * of `.step`/`.stp`/`.stl`/`.3mf`/`.glb` from the paired Open Terminal device,
 * such as exports from SolidWorks or Autodesk MCP servers, with conversion to
 * GLB and storage as a live `model3d` rich artifact).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  MAX_MODEL3D_SCRIPT_LENGTH,
  MAX_RICH_ARTIFACT_TITLE_LENGTH,
  isValidModel3dParamName,
  model3dAgentReport,
  parseModel3dManifest,
  type Model3dManifest,
  type Model3dParameter,
  type Model3dSourceEngine,
} from '@morehelm/shared'
import type { Db } from '../db.js'
import { withTransaction } from '../db.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../audit.js'
import { hasPendingRecovery } from '../account-recovery.js'
import { hasAcceptedCurrentTerms, legalAcceptanceEnforcedByDefault } from '../legal-acceptance.js'
import { enforceRateLimit, enforceUserRateLimit } from '../rate-limit.js'
import {
  appendRichArtifactVersion,
  createRichArtifact,
  getArtifactBlob,
  getRichArtifactDetail,
} from '../rich-artifacts.js'
import { loadDeviceForUse, writeDeviceUseAudit } from '../device-access.js'
import {
  OpenTerminalRequestError,
  parseOpenTerminalConfig,
  readOpenTerminalBinaryFile,
} from '../device/open-terminal.js'
import {
  CAD_MCP_PATH,
  CAD_MCP_SERVER_NAME,
  CAD_MCP_TOOLS,
  readCadMcpBearerToken,
  type CadMcpGrant,
  type CadMcpRegistry,
} from '../cad-mcp.js'
import {
  CadRunnerError,
  MAX_CAD_BLOB_BYTES,
  createCadRunner,
  sanitizeCadInputFilename,
  validateCadBinaryMagic,
  type CadRunOutput,
  type CadRunner,
} from '../cad-runner.js'
import type { ArtifactCollabHub } from '../artifact-collab.js'
import {
  cadExtensionToFormat,
  defaultTitleFromCadFilename,
  isArtifactEditable,
  persistModel3dOutputs,
  type PersistedModel3dManifest,
  requireVisibleArtifactRow,
  glbInMillimetres,
} from './artifacts.js'

const MCP_PROTOCOL_VERSION = '2025-03-26'
const MAX_PARAMETERS = 200
const MAX_DEVICE_PATH_LENGTH = 2_048

const INGEST_ENGINES: ReadonlySet<Model3dSourceEngine> = new Set([
  'solidworks',
  'autodesk',
  'openscad',
  'sculta',
  'external',
])

export interface CadRouteOptions {
  cadRunner?: CadRunner
  enforceLegalAcceptance?: boolean
  collabHub?: ArtifactCollabHub
}

interface JsonRpcRequest {
  jsonrpc?: string
  id?: string | number | null
  method?: string
  params?: unknown
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

function rpcOk(reply: FastifyReply, id: string | number | null | undefined, result: unknown) {
  return reply.code(200).header('cache-control', 'no-store').send({
    jsonrpc: '2.0',
    id: id ?? null,
    result,
  })
}

function rpcError(
  reply: FastifyReply,
  id: string | number | null | undefined,
  code: number,
  message: string,
) {
  return reply.code(200).header('cache-control', 'no-store').send({
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message },
  })
}

function toolError(message: string) {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
  }
}

interface LiveCadConversation {
  id: string
  projectId: string | null
  deviceId: string | null
}

type LiveCadCheckResult =
  | { ok: true; conversation: LiveCadConversation }
  | { ok: false; error: ReturnType<typeof toolError> }

async function runLiveCadChecks(
  db: Db,
  registry: CadMcpRegistry,
  token: string,
  grant: CadMcpGrant,
  enforceLegalAcceptance: boolean,
): Promise<LiveCadCheckResult> {
  const membership = await db.get<{ role: string }>(
    'SELECT role FROM memberships WHERE org_id = $1 AND user_id = $2',
    [grant.orgId, grant.userId],
  )
  if (!membership) {
    registry.revokeGrant(token)
    return {
      ok: false,
      error: toolError('Your workspace membership is no longer active; CAD tool access revoked.'),
    }
  }
  if (await hasPendingRecovery(db, grant.userId)) {
    registry.revokeGrant(token)
    return {
      ok: false,
      error: toolError('Account has a pending recovery hold; CAD tool access revoked.'),
    }
  }
  if (enforceLegalAcceptance && !(await hasAcceptedCurrentTerms(db, grant.userId))) {
    registry.revokeGrant(token)
    return {
      ok: false,
      error: toolError('Current terms must be accepted; CAD tool access revoked.'),
    }
  }
  const conversation = await db.get<{
    id: string
    project_id: string | null
    device_id: string | null
    archived_at: string | null
  }>(
    `SELECT id, project_id, device_id, archived_at
       FROM conversations
      WHERE id = $1 AND org_id = $2 AND user_id = $3`,
    [grant.conversationId, grant.orgId, grant.userId],
  )
  if (!conversation || conversation.archived_at) {
    registry.revokeGrant(token)
    return {
      ok: false,
      error: toolError('Conversation is no longer active; CAD tool access revoked.'),
    }
  }
  return {
    ok: true,
    conversation: {
      id: conversation.id,
      projectId: conversation.project_id ?? grant.projectId,
      deviceId: grant.deviceId ?? conversation.device_id,
    },
  }
}

function parseParameterDefs(
  raw: unknown,
): { parameters?: Model3dParameter[]; values: Record<string, number> } {
  if (raw === undefined || raw === null) return { values: {} }
  if (!Array.isArray(raw)) throw new Error('parameters must be an array of parameter definitions')
  if (raw.length > MAX_PARAMETERS) throw new Error(`at most ${MAX_PARAMETERS} parameters are allowed`)

  const parameters: Model3dParameter[] = []
  const values: Record<string, number> = {}
  const seen = new Set<string>()
  for (const item of raw) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('each parameter must be an object')
    }
    const rec = item as Record<string, unknown>
    const name = typeof rec.name === 'string' ? rec.name.trim() : ''
    const label = typeof rec.label === 'string' ? rec.label.trim() : ''
    if (!isValidModel3dParamName(name)) {
      throw new Error(
        'each parameter name must start with a letter and contain only letters, digits, or underscores (max 64 chars)',
      )
    }
    if (seen.has(name)) throw new Error(`duplicate parameter name "${name}"`)
    if (!label || label.length > 120 || hasControlChar(label)) {
      throw new Error(`parameter "${name}" requires a valid label`)
    }
    const { value, min, max, step } = rec
    if (
      typeof value !== 'number' ||
      typeof min !== 'number' ||
      typeof max !== 'number' ||
      typeof step !== 'number' ||
      !Number.isFinite(value) ||
      !Number.isFinite(min) ||
      !Number.isFinite(max) ||
      !Number.isFinite(step)
    ) {
      throw new Error(`parameter "${name}" value, min, max, and step must be finite numbers`)
    }
    if (min > max || value < min || value > max || step <= 0) {
      throw new Error(`parameter "${name}" must satisfy min <= value <= max and step > 0`)
    }
    const def: Model3dParameter = { name, label, value, min, max, step }
    if (rec.unit !== undefined) {
      if (typeof rec.unit !== 'string') throw new Error(`parameter "${name}" unit must be a string`)
      const unit = rec.unit.trim()
      if (unit.length > 24 || hasControlChar(unit)) {
        throw new Error(`parameter "${name}" unit is invalid`)
      }
      if (unit) def.unit = unit
    }
    seen.add(name)
    parameters.push(def)
    values[name] = value
  }
  return {
    ...(parameters.length > 0 ? { parameters } : {}),
    values,
  }
}

function parseOptionalArtifactId(rawArtifactId: unknown): string | null {
  if (rawArtifactId === undefined || rawArtifactId === null || rawArtifactId === '') return null
  if (typeof rawArtifactId !== 'string') throw new Error('artifactId must be a string')
  const artifactId = rawArtifactId.trim()
  return artifactId || null
}

/** CAD exports are Z-up; a lone uploaded GLB is Y-up. The viewer decides the same way. */
function upAxis({ source, geometry }: Model3dManifest): 'y' | 'z' {
  return source.engine === 'build123d' || geometry.stepBlobId || geometry.stlBlobId || geometry.threemfBlobId ? 'z' : 'y'
}

function parsePrinterMm(raw: unknown): [number, number, number] | undefined {
  if (!Array.isArray(raw) || raw.length !== 3 || !raw.every((v) => typeof v === 'number' && v > 0 && v <= 100_000)) {
    return undefined
  }
  return raw as [number, number, number]
}

/** What the agent gets back: what was made, what was measured, and a picture when there is one. */
function modelResult(
  artifact: { id: string; currentVersion: number; title: string },
  persisted: PersistedModel3dManifest,
  output: CadRunOutput,
  extra: Record<string, unknown> = {},
) {
  const { geometry } = persisted.manifest
  const review = output.review
  const report = {
    artifactId: artifact.id,
    version: artifact.currentVersion,
    title: artifact.title,
    ...extra,
    boundsMm: geometry.boundsMm ?? null,
    parts: geometry.parts ?? [],
    triangleCount: geometry.triangleCount ?? null,
    exports: persisted.exports,
    ...(review?.parts ? { partPositionsMm: review.parts } : {}),
    movement: output.joints ?? 'not read',
    overlaps: review?.overlaps ?? 'not checked',
    ...(review?.overlapPairsSkipped ? { overlapPairsNotChecked: review.overlapPairsSkipped } : {}),
    ...model3dAgentReport(output.glb, upAxis(persisted.manifest)),
    picture: output.preview
      ? {
          views: 'top-left isometric, top-right front, bottom-left top, bottom-right right side',
          colours: review?.colours ?? [],
        }
      : 'none',
  }
  return {
    content: [
      { type: 'text', text: JSON.stringify(report) },
      ...(output.preview
        ? [{ type: 'image', mimeType: 'image/png', data: output.preview.toString('base64') }]
        : []),
    ],
  }
}

export function registerCadRoutes(
  app: FastifyInstance,
  db: Db,
  registry: CadMcpRegistry,
  options: CadRouteOptions = {},
): void {
  const cadRunner = options.cadRunner ?? createCadRunner()
  const enforceLegalAcceptance =
    options.enforceLegalAcceptance ?? legalAcceptanceEnforcedByDefault()

  app.delete(CAD_MCP_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    if (enforceRateLimit(request, reply, 'cad.mcp.delete')) return reply
    const token = readCadMcpBearerToken(request.headers.authorization)
    const grant = token ? registry.resolveGrant(token) : null
    if (!token || !grant) {
      return reply.code(401).header('cache-control', 'no-store').send({ error: 'unauthorized' })
    }
    registry.revokeGrant(token)
    return reply.code(204).header('cache-control', 'no-store').send()
  })

  app.post(CAD_MCP_PATH, async (request: FastifyRequest, reply: FastifyReply) => {
    if (enforceRateLimit(request, reply, 'cad.mcp.ip')) return reply
    const token = readCadMcpBearerToken(request.headers.authorization)
    const grant = token ? registry.resolveGrant(token) : null
    if (!token || !grant) {
      return reply.code(401).header('cache-control', 'no-store').send({ error: 'unauthorized' })
    }
    if (enforceUserRateLimit(request, reply, 'cad.mcp', grant.userId)) return reply

    const body = asRecord(request.body) as JsonRpcRequest
    const method = typeof body.method === 'string' ? body.method : ''
    const id = body.id
    if (!method) return rpcError(reply, id, -32600, 'Invalid Request: missing method')

    const live = await runLiveCadChecks(db, registry, token, grant, enforceLegalAcceptance)
    if (!live.ok) return rpcOk(reply, id, live.error)

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return reply.code(202).header('cache-control', 'no-store').send()
    }

    switch (method) {
      case 'initialize':
        return rpcOk(reply, id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: CAD_MCP_SERVER_NAME, version: '0.15.1' },
        })

      case 'ping':
        return rpcOk(reply, id, {})

      case 'tools/list':
        return rpcOk(reply, id, {
          tools: CAD_MCP_TOOLS.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        })

      case 'tools/call': {
        const params = asRecord(body.params)
        const toolName = typeof params.name === 'string' ? params.name.trim() : ''
        if (!toolName) {
          return rpcError(reply, id, -32602, 'Invalid params: tool name is required')
        }
        const args = asRecord(params.arguments)

        if (toolName === 'cad_run_build123d') {
          try {
            const rawTitle = typeof args.title === 'string' ? args.title.trim() : ''
            if (!rawTitle || rawTitle.length > MAX_RICH_ARTIFACT_TITLE_LENGTH || hasControlChar(rawTitle)) {
              return rpcOk(
                reply,
                id,
                toolError(`title is required and must be at most ${MAX_RICH_ARTIFACT_TITLE_LENGTH} characters`),
              )
            }
            const script = typeof args.script === 'string' ? args.script : ''
            if (!script.trim()) {
              return rpcOk(reply, id, toolError('script must be a non-empty Python build123d script'))
            }
            if (script.length > MAX_MODEL3D_SCRIPT_LENGTH) {
              return rpcOk(
                reply,
                id,
                toolError(`script exceeds the ${MAX_MODEL3D_SCRIPT_LENGTH} character limit`),
              )
            }
            const parsedParams = parseParameterDefs(args.parameters)
            const requestedArtifactId = parseOptionalArtifactId(args.artifactId)
            const target = requestedArtifactId
              ? await requireVisibleArtifactRow(
                  db,
                  { org: { id: grant.orgId }, user: { id: grant.userId } },
                  requestedArtifactId,
                )
              : null
            if (target) {
              if (!isArtifactEditable(target, grant.userId)) {
                return rpcOk(reply, id, toolError('Target artifact is read-only and cannot be updated'))
              }
              if (target.kind !== 'model3d') {
                return rpcOk(reply, id, toolError('Target artifact is not a model3d artifact'))
              }
            }

            const output = await cadRunner.runBuild123d({
              script,
              parameters: parsedParams.values,
            })

            if (target) {
              await options.collabHub?.flushRoomIfDirty(
                grant.orgId,
                target.id,
                async (dirtyContent) => {
                  const saved = await appendRichArtifactVersion(
                    db,
                    grant.orgId,
                    target.id,
                    dirtyContent,
                    grant.userId,
                  )
                  return saved ? { version: saved.currentVersion, updatedAt: saved.updatedAt } : null
                },
              )
            }

            const effectiveTitle = target ? target.title : rawTitle
            const { persisted, artifact } = await withTransaction(db, async (tx) => {
              const nextPersisted = await persistModel3dOutputs(tx, {
                orgId: grant.orgId,
                createdBy: grant.userId,
                title: effectiveTitle,
                source: {
                  engine: 'build123d',
                  script,
                  ...(parsedParams.parameters ? { parameters: parsedParams.parameters } : {}),
                },
                output,
              })
              if (target) {
                const updated = await appendRichArtifactVersion(
                  tx,
                  grant.orgId,
                  target.id,
                  nextPersisted.content,
                  grant.userId,
                )
                if (!updated) throw new Error('Target artifact not found')
                return { persisted: nextPersisted, artifact: updated }
              }
              const created = await createRichArtifact(tx, {
                orgId: grant.orgId,
                kind: 'model3d',
                title: effectiveTitle,
                content: nextPersisted.content,
                origin: 'run',
                createdBy: grant.userId,
                conversationId: live.conversation.id,
                projectId: live.conversation.projectId,
              })
              if (!created) throw new Error('Failed to create model3d artifact')
              return { persisted: nextPersisted, artifact: created }
            })

            if (target) {
              options.collabHub?.notifyExternalVersion(
                grant.orgId,
                artifact.id,
                artifact.currentVersion,
                artifact.content,
                grant.userId,
                artifact.updatedAt,
              )
              await writeAudit(db, {
                orgId: grant.orgId,
                actorUserId: grant.userId,
                action: AUDIT_ACTIONS.artifactUpdate,
                targetType: 'artifact',
                targetId: artifact.id,
                metadata: {
                  kind: 'model3d',
                  title: artifact.title,
                  version: artifact.currentVersion,
                  tool: 'cad_run_build123d',
                  runId: grant.runId,
                },
                ip: clientIp(request),
              })
            } else {
              await writeAudit(db, {
                orgId: grant.orgId,
                actorUserId: grant.userId,
                action: AUDIT_ACTIONS.artifactCreate,
                targetType: 'artifact',
                targetId: artifact.id,
                metadata: {
                  kind: 'model3d',
                  title: artifact.title,
                  version: artifact.currentVersion,
                  tool: 'cad_run_build123d',
                  runId: grant.runId,
                },
                ip: clientIp(request),
              })
            }

            return rpcOk(reply, id, modelResult(artifact, persisted, output))
          } catch (err) {
            const msg =
              err instanceof CadRunnerError || err instanceof Error
                ? err.message
                : 'Failed to execute build123d script'
            return rpcOk(reply, id, toolError(msg))
          }
        }

        if (toolName === 'cad_ingest_model') {
          try {
            const devicePath = typeof args.devicePath === 'string' ? args.devicePath.trim() : ''
            if (
              !devicePath ||
              devicePath.length > MAX_DEVICE_PATH_LENGTH ||
              hasControlChar(devicePath)
            ) {
              return rpcOk(
                reply,
                id,
                toolError(`devicePath is required and must be at most ${MAX_DEVICE_PATH_LENGTH} characters`),
              )
            }
            const safeFilename = sanitizeCadInputFilename(devicePath)
            const format = cadExtensionToFormat(safeFilename)

            let engine: Model3dSourceEngine = 'external'
            if (args.engine !== undefined) {
              if (typeof args.engine !== 'string' || !INGEST_ENGINES.has(args.engine as Model3dSourceEngine)) {
                return rpcOk(
                  reply,
                  id,
                  toolError('engine must be one of: solidworks, autodesk, openscad, sculta, external'),
                )
              }
              engine = args.engine as Model3dSourceEngine
            }

            let rawTitle = defaultTitleFromCadFilename(safeFilename)
            if (args.title !== undefined && args.title !== null && args.title !== '') {
              if (typeof args.title !== 'string') {
                return rpcOk(reply, id, toolError('title must be a string'))
              }
              const trimmed = args.title.trim()
              if (!trimmed || trimmed.length > MAX_RICH_ARTIFACT_TITLE_LENGTH || hasControlChar(trimmed)) {
                return rpcOk(
                  reply,
                  id,
                  toolError(`title must be between 1 and ${MAX_RICH_ARTIFACT_TITLE_LENGTH} characters`),
                )
              }
              rawTitle = trimmed
            }

            const requestedArtifactId = parseOptionalArtifactId(args.artifactId)
            const target = requestedArtifactId
              ? await requireVisibleArtifactRow(
                  db,
                  { org: { id: grant.orgId }, user: { id: grant.userId } },
                  requestedArtifactId,
                )
              : null
            if (target) {
              if (!isArtifactEditable(target, grant.userId)) {
                return rpcOk(reply, id, toolError('Target artifact is read-only and cannot be updated'))
              }
              if (target.kind !== 'model3d') {
                return rpcOk(reply, id, toolError('Target artifact is not a model3d artifact'))
              }
            }

            const deviceId = live.conversation.deviceId
            if (!deviceId) {
              return rpcOk(reply, id, toolError('No paired device is attached to this conversation.'))
            }

            const device = await loadDeviceForUse(db, grant.orgId, grant.userId, deviceId, 'read')
            if (device.kind !== 'open-terminal') {
              return rpcOk(
                reply,
                id,
                toolError('cad_ingest_model requires a paired Open Terminal device.'),
              )
            }
            const otConfig = parseOpenTerminalConfig(device.config_json)
            if (!otConfig) {
              return rpcOk(
                reply,
                id,
                toolError('Paired Open Terminal device is not configured or its token is unavailable.'),
              )
            }

            const rawBytes = await readOpenTerminalBinaryFile(otConfig, devicePath, MAX_CAD_BLOB_BYTES)
            await writeDeviceUseAudit(db, {
              orgId: grant.orgId,
              actorUserId: grant.userId,
              action: AUDIT_ACTIONS.deviceFileRead,
              deviceId: device.id,
              ownerUserId: device.owner_user_id,
              request,
              metadata: { via: 'cad_ingest_model', filename: safeFilename, runId: grant.runId },
            })

            validateCadBinaryMagic(format, rawBytes)

            let output: CadRunOutput
            if (format === 'glb') {
              output = { glb: glbInMillimetres(rawBytes), parts: [] }
            } else {
              const converted = await cadRunner.convertModel({
                filename: safeFilename,
                data: rawBytes,
              })
              output = {
                ...converted,
                ...(format === 'step' && !converted.step ? { step: rawBytes } : {}),
                ...(format === 'stl' && !converted.stl ? { stl: rawBytes } : {}),
                ...(format === '3mf' && !converted.threemf ? { threemf: rawBytes } : {}),
              }
            }

            if (target) {
              await options.collabHub?.flushRoomIfDirty(
                grant.orgId,
                target.id,
                async (dirtyContent) => {
                  const saved = await appendRichArtifactVersion(
                    db,
                    grant.orgId,
                    target.id,
                    dirtyContent,
                    grant.userId,
                  )
                  return saved ? { version: saved.currentVersion, updatedAt: saved.updatedAt } : null
                },
              )
            }

            const effectiveTitle = target ? target.title : rawTitle
            const { persisted, artifact } = await withTransaction(db, async (tx) => {
              const nextPersisted = await persistModel3dOutputs(tx, {
                orgId: grant.orgId,
                createdBy: grant.userId,
                title: effectiveTitle,
                source: { engine, sourcePath: devicePath },
                output,
              })
              if (target) {
                const updated = await appendRichArtifactVersion(
                  tx,
                  grant.orgId,
                  target.id,
                  nextPersisted.content,
                  grant.userId,
                )
                if (!updated) throw new Error('Target artifact not found')
                return { persisted: nextPersisted, artifact: updated }
              }
              const created = await createRichArtifact(tx, {
                orgId: grant.orgId,
                kind: 'model3d',
                title: effectiveTitle,
                content: nextPersisted.content,
                origin: 'run',
                createdBy: grant.userId,
                conversationId: live.conversation.id,
                projectId: live.conversation.projectId,
              })
              if (!created) throw new Error('Failed to create model3d artifact')
              return { persisted: nextPersisted, artifact: created }
            })

            if (target) {
              options.collabHub?.notifyExternalVersion(
                grant.orgId,
                artifact.id,
                artifact.currentVersion,
                artifact.content,
                grant.userId,
                artifact.updatedAt,
              )
              await writeAudit(db, {
                orgId: grant.orgId,
                actorUserId: grant.userId,
                action: AUDIT_ACTIONS.artifactUpdate,
                targetType: 'artifact',
                targetId: artifact.id,
                metadata: {
                  kind: 'model3d',
                  title: artifact.title,
                  version: artifact.currentVersion,
                  tool: 'cad_ingest_model',
                  engine,
                  format,
                  runId: grant.runId,
                },
                ip: clientIp(request),
              })
            } else {
              await writeAudit(db, {
                orgId: grant.orgId,
                actorUserId: grant.userId,
                action: AUDIT_ACTIONS.artifactCreate,
                targetType: 'artifact',
                targetId: artifact.id,
                metadata: {
                  kind: 'model3d',
                  title: artifact.title,
                  version: artifact.currentVersion,
                  tool: 'cad_ingest_model',
                  engine,
                  format,
                  runId: grant.runId,
                },
                ip: clientIp(request),
              })
            }

            return rpcOk(reply, id, modelResult(artifact, persisted, output, { engine }))
          } catch (err) {
            const msg =
              err instanceof OpenTerminalRequestError || err instanceof CadRunnerError || err instanceof Error
                ? err.message
                : 'Failed to ingest 3D model from device'
            return rpcOk(reply, id, toolError(msg))
          }
        }

        if (toolName === 'cad_get_model') {
          try {
            const artifactId = parseOptionalArtifactId(args.artifactId)
            if (!artifactId) return rpcOk(reply, id, toolError('artifactId is required'))
            const row = await requireVisibleArtifactRow(
              db,
              { org: { id: grant.orgId }, user: { id: grant.userId } },
              artifactId,
            )
            const detail =
              row.kind === 'model3d' ? await getRichArtifactDetail(db, grant.orgId, row.id) : null
            const manifest = detail ? parseModel3dManifest(detail.content) : null
            if (!manifest) return rpcOk(reply, id, toolError('That artifact is not a 3D model'))
            const { source, geometry } = manifest
            const glb = await getArtifactBlob(db, grant.orgId, geometry.glbBlobId)
            const wall = typeof args.minWallMm === 'number' && args.minWallMm > 0 ? args.minWallMm : undefined
            return rpcOk(reply, id, {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    artifactId: row.id,
                    version: detail!.currentVersion,
                    title: row.title,
                    editable: isArtifactEditable(row, grant.userId),
                    engine: source.engine,
                    parameters: source.parameters ?? [],
                    boundsMm: geometry.boundsMm ?? null,
                    parts: geometry.parts ?? [],
                    movement: geometry.joints ?? [],
                    steps: geometry.steps ?? [],
                    ...(glb
                      ? model3dAgentReport(glb.data, upAxis(manifest), parsePrinterMm(args.printerMm), wall)
                      : {}),
                    script: source.script ?? null,
                  }),
                },
              ],
            })
          } catch (err) {
            return rpcOk(reply, id, toolError(err instanceof Error ? err.message : 'Failed to read the model'))
          }
        }

        return rpcOk(reply, id, toolError(`Unknown CAD MCP tool: ${toolName}`))
      }

      default:
        return rpcError(reply, id, -32601, `Method not found: ${method}`)
    }
  })
}
