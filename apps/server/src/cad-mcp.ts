/**
 * Hub 3D CAD MCP Bridge (`morehelm-cad`):
 *
 * Mirrors `computer-use.ts` and `browser-bridge.ts`: issues short-lived,
 * run-scoped bearer grants (stored strictly as SHA-256 hashes) bound to
 * `(orgId, userId, deviceId, conversationId, projectId, runId)` for the
 * hub's Streamable HTTP MCP endpoint (`/api/cad/mcp`).
 *
 * Exposes three tools to agent runs:
 * - `cad_run_build123d`: executes a parametric `build123d` Python script
 *   inside the hardened `--network=none` CAD runner container and creates or
 *   updates a live interactive `model3d` artifact.
 * - `cad_ingest_model`: downloads a `.step`/`.stp`/`.stl`/`.3mf`/`.glb` file
 *   from the paired Open Terminal device (e.g. exported by SolidWorks or
 *   Autodesk MCP servers), converts it to GLB when needed, and creates or
 *   updates a live interactive `model3d` artifact.
 * - `cad_get_model`: reads a stored model's current script, parameters and
 *   part sizes, so the agent changes what the person now has.
 */
import { createHash, randomBytes } from 'node:crypto'
import { acceptLeasedGrantToken } from './acp/session-grant-lease.js'
import { MAX_MODEL3D_SCRIPT_LENGTH, MAX_RICH_ARTIFACT_TITLE_LENGTH } from '@morehelm/shared'

export const CAD_MCP_PATH = '/api/cad/mcp'
export const CAD_MCP_SERVER_NAME = 'morehelm-cad'
export const DEFAULT_CAD_MCP_GRANT_TTL_MS = 2 * 60 * 60_000

export type CadMcpToolName = 'cad_run_build123d' | 'cad_ingest_model' | 'cad_get_model'

export interface CadMcpToolDefinition {
  name: CadMcpToolName
  description: string
  inputSchema: Record<string, unknown>
}

export const CAD_MCP_PROMPT_GUIDANCE = [
  '3D CAD design tools from "morehelm-cad" are available for this conversation:',
  '- cad_run_build123d: execute a parametric build123d Python script in an isolated --network=none sandbox to generate a live interactive 3D model artifact (.glb, .step, .stl, .3mf). Bind the final solid/part/compound to `result` and read numeric inputs from `PARAMS` so the user can adjust parameters with live sliders.',
  '- cad_ingest_model: load an existing .step, .stp, .stl, .3mf, or .glb file from the paired device (including models exported by SolidWorks, Autodesk Fusion/Inventor/AutoCAD, OpenSCAD, or organic/sculptural Sculta workflows) into the interactive 3D viewer.',
  '- cad_get_model: read a model\'s current script, settings and part sizes. Call it before changing an existing model: the person may have changed a size since you last built it.',
  'After a build or import, read the result: overlaps lists parts that share volume (fix them unless one is meant to sit inside the other) and the picture shows the model from four sides. "not checked" and "none" mean exactly that, so do not claim you checked.',
  'If the model really moves (a lid on a hinge, a drawer on a slide), set `JOINTS` in the script so the person can play it, e.g. JOINTS = [{"name": "Lid", "type": "hinge", "parts": ["lid"], "origin": (0, D/2, H), "axis": (-1, 0, 0), "min": 0, "max": 110}]. Hinge limits are degrees, slide limits mm, 0 is the pose as modelled, and the first part is the main one. Check the direction: a positive hinge angle follows the right-hand rule around the axis. The viewer only shows the movement; it does not check for collisions along the way.',
  'The result of a build also carries `printCheck` (thin walls, overhangs, pieces off the bed) and `cutList` (smallest rectangular blank per piece), measured from the mesh. Call cad_get_model with printerMm = [width, depth, height] to check the person\'s printer. Quote these as measured and say what they cannot detect; they are not a slicer or a strength check.',
  'For furniture or anything assembled by hand, set `STEPS` in the script so the person can step through the build, e.g. STEPS = [{"name": "Glue the sides to the base", "parts": ["base", "left", "right"]}]. Each part appears in one step, in assembly order.',
  'No strength, load or stress analysis is available here. Do not present a strength figure as measured or simulated.',
  'Give each part of an assembly a short name with `part.label = "lid"`, so the person can point at it.',
  'Prefer parametric build123d designs with clear dimensions (in millimeters), named parts, and sensible parameter ranges when designing from scratch. Pass `artifactId` when iterating on an existing 3D model so changes append cleanly to its version history.',
].join('\n')

export const CAD_MCP_TOOLS: readonly CadMcpToolDefinition[] = [
  {
    name: 'cad_run_build123d',
    description:
      'Execute a parametric build123d Python script inside an isolated --network=none CAD sandbox, export GLB/STEP/STL/3MF geometry, and create or update a live interactive model3d artifact.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_RICH_ARTIFACT_TITLE_LENGTH,
          description: 'Human-readable title for the 3D model artifact.',
        },
        script: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_MODEL3D_SCRIPT_LENGTH,
          description:
            'Parametric build123d Python script assigning the final geometry (Part, Compound, BuildPart, Shape, or Solid) to `result`. Read adjustable dimensions from the injected `PARAMS` dict.',
        },
        parameters: {
          type: 'array',
          description:
            'Optional interactive slider parameters exposed in the 3D viewer for live parametric rebuilds.',
          items: {
            type: 'object',
            properties: {
              name: {
                type: 'string',
                minLength: 1,
                maxLength: 64,
                pattern: '^[A-Za-z][A-Za-z0-9_]{0,63}$',
                description:
                  'Parameter identifier exposed inside PARAMS (letters, digits, underscores; starts with a letter; max 64 chars).',
              },
              label: {
                type: 'string',
                minLength: 1,
                maxLength: 120,
                description: 'Human-readable slider label.',
              },
              value: {
                type: 'number',
                description: 'Current finite numeric value (must satisfy min <= value <= max).',
              },
              min: {
                type: 'number',
                description: 'Minimum finite numeric slider value.',
              },
              max: {
                type: 'number',
                description: 'Maximum finite numeric slider value.',
              },
              step: {
                type: 'number',
                exclusiveMinimum: 0,
                description: 'Positive finite slider step increment.',
              },
              unit: {
                type: 'string',
                maxLength: 24,
                description: 'Optional display unit (e.g. "mm", "deg").',
              },
            },
            required: ['name', 'label', 'value', 'min', 'max', 'step'],
            additionalProperties: false,
          },
        },
        artifactId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description:
            'Optional existing model3d artifact ID to append a new version to instead of creating a new artifact.',
        },
      },
      required: ['title', 'script'],
      additionalProperties: false,
    },
  },
  {
    name: 'cad_ingest_model',
    description:
      'Read a 3D CAD model (.step, .stp, .stl, .3mf, or .glb) from the paired Open Terminal device (such as an export from SolidWorks or Autodesk MCP), convert it to GLB when needed, and create or update a live interactive model3d artifact.',
    inputSchema: {
      type: 'object',
      properties: {
        devicePath: {
          type: 'string',
          minLength: 1,
          maxLength: 2048,
          description:
            'Path to the .step, .stp, .stl, .3mf, or .glb file on the paired device (POSIX or Windows paths supported).',
        },
        title: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_RICH_ARTIFACT_TITLE_LENGTH,
          description: 'Optional title for the 3D model artifact (defaults to the file basename).',
        },
        engine: {
          type: 'string',
          enum: ['solidworks', 'autodesk', 'openscad', 'sculta', 'external'],
          description:
            'Source 3D/CAD engine that produced the file (default: external; use sculta for organic/sculptural meshes).',
        },
        artifactId: {
          type: 'string',
          minLength: 1,
          maxLength: 128,
          description:
            'Optional existing model3d artifact ID to append a new version to instead of creating a new artifact.',
        },
      },
      required: ['devicePath'],
      additionalProperties: false,
    },
  },
  {
    name: 'cad_get_model',
    description:
      'Read a stored 3D model: its current version, build123d script, parameter values, part sizes and movements. Use it before changing an existing model. A block headed "Hand edits" holds changes the person made themselves: keep their effect.',
    inputSchema: {
      type: 'object',
      properties: {
        printerMm: {
          type: 'array',
          items: { type: 'number', exclusiveMinimum: 0 },
          minItems: 3,
          maxItems: 3,
          description: 'Printer width, depth and height in mm, to check whether the model fits.',
        },
        minWallMm: { type: 'number', exclusiveMinimum: 0, description: 'Thinnest acceptable wall in mm (default 0.8).' },
        artifactId: { type: 'string', minLength: 1, maxLength: 128, description: 'The model3d artifact ID.' },
      },
      required: ['artifactId'],
      additionalProperties: false,
    },
  },
]

export interface CadMcpGrantInput {
  orgId: string
  userId: string
  deviceId?: string | null
  conversationId: string
  projectId?: string | null
  runId: string
  ip?: string | null
  ttlMs?: number
  token?: string
}

export interface CadMcpGrant {
  orgId: string
  userId: string
  deviceId: string | null
  conversationId: string
  projectId: string | null
  runId: string
  ip: string | null
  expiresAt: number
}

export interface IssuedCadMcpGrant {
  token: string
  revoke(): void
}

export interface CadMcpRegistry {
  issueGrant(input: CadMcpGrantInput): IssuedCadMcpGrant
  resolveGrant(token: string): CadMcpGrant | null
  revokeGrant(token: string): boolean
  revokeForUser(orgId: string, userId: string): number
  revokeForOrg(orgId: string): number
  revokeForConversation(orgId: string, conversationId: string): number
  revokeForDevice(orgId: string, deviceId: string): number
  activeCount(): number
  revokeAll(): void
}

function hashCadMcpToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

/** Strictly linear Bearer token parser (no backtracking regexes). */
export function readCadMcpBearerToken(authHeader: string | undefined): string | null {
  if (typeof authHeader !== 'string') return null
  const trimmed = authHeader.trim()
  if (trimmed.length <= 7) return null
  if (trimmed.slice(0, 6).toLowerCase() !== 'bearer') return null
  const sep = trimmed.charCodeAt(6)
  if (sep !== 32 && sep !== 9) return null
  const token = trimmed.slice(7).trim()
  if (token.length < 16 || token.length > 256) return null
  for (let i = 0; i < token.length; i += 1) {
    const code = token.charCodeAt(i)
    if (code <= 32 || code >= 127) return null
  }
  return token
}

const liveRegistries = new Set<WeakRef<CadMcpRegistry>>()

function forEachLiveRegistry(fn: (registry: CadMcpRegistry) => number): number {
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

/** Revoke all active CAD MCP grants held by `userId` in `orgId` across live registries. */
export function revokeCadMcpGrantsForUser(orgId: string, userId: string): number {
  return forEachLiveRegistry((reg) => reg.revokeForUser(orgId, userId))
}

/** Revoke all active CAD MCP grants in `orgId` across live registries. */
export function revokeCadMcpGrantsForOrg(orgId: string): number {
  return forEachLiveRegistry((reg) => reg.revokeForOrg(orgId))
}

/** Revoke all active CAD MCP grants bound to `conversationId` in `orgId` across live registries. */
export function revokeCadMcpGrantsForConversation(orgId: string, conversationId: string): number {
  return forEachLiveRegistry((reg) => reg.revokeForConversation(orgId, conversationId))
}

/** Revoke all active CAD MCP grants targeting `deviceId` in `orgId` across live registries. */
export function revokeCadMcpGrantsForDevice(orgId: string, deviceId: string): number {
  return forEachLiveRegistry((reg) => reg.revokeForDevice(orgId, deviceId))
}

/** Revoke every active CAD MCP grant across all live registries. */
export function revokeAllCadMcpGrants(): void {
  forEachLiveRegistry((reg) => {
    reg.revokeAll()
    return 1
  })
}

export function createCadMcpRegistry(options: { now?: () => number } = {}): CadMcpRegistry {
  const grants = new Map<string, CadMcpGrant>()
  const now = options.now ?? Date.now

  function pruneExpired(at: number): void {
    for (const [key, grant] of grants) {
      if (grant.expiresAt <= at) grants.delete(key)
    }
  }

  function dropMatching(predicate: (grant: CadMcpGrant) => boolean): number {
    let removed = 0
    for (const [key, grant] of [...grants]) {
      if (predicate(grant) && grants.delete(key)) removed += 1
    }
    return removed
  }

  const registry: CadMcpRegistry = {
    issueGrant(input) {
      const issuedAt = now()
      pruneExpired(issuedAt)
      const token = acceptLeasedGrantToken(input.token) ?? randomBytes(32).toString('base64url')
      const key = hashCadMcpToken(token)
      const ttl = input.ttlMs ?? DEFAULT_CAD_MCP_GRANT_TTL_MS
      grants.set(key, {
        orgId: input.orgId,
        userId: input.userId,
        deviceId: input.deviceId ?? null,
        conversationId: input.conversationId,
        projectId: input.projectId ?? null,
        runId: input.runId,
        ip: input.ip ?? null,
        expiresAt: issuedAt + ttl,
      })
      let revoked = false
      return {
        token,
        revoke() {
          if (revoked) return
          revoked = true
          grants.delete(key)
        },
      }
    },

    resolveGrant(token) {
      if (!token) return null
      const key = hashCadMcpToken(token)
      const grant = grants.get(key)
      if (!grant) return null
      if (grant.expiresAt <= now()) {
        grants.delete(key)
        return null
      }
      return grant
    },

    revokeGrant(token) {
      if (!token) return false
      return grants.delete(hashCadMcpToken(token))
    },

    revokeForUser(orgId, userId) {
      return dropMatching((g) => g.orgId === orgId && g.userId === userId)
    },

    revokeForOrg(orgId) {
      return dropMatching((g) => g.orgId === orgId)
    },

    revokeForConversation(orgId, conversationId) {
      return dropMatching((g) => g.orgId === orgId && g.conversationId === conversationId)
    },

    revokeForDevice(orgId, deviceId) {
      return dropMatching((g) => g.orgId === orgId && g.deviceId === deviceId)
    },

    activeCount() {
      pruneExpired(now())
      return grants.size
    },

    revokeAll() {
      grants.clear()
    },
  }

  liveRegistries.add(new WeakRef(registry))
  return registry
}
