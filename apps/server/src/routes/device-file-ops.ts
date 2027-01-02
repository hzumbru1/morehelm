/**
 * Bounded, sandbox-enforced, audited file-management routes for `open-terminal`
 * devices: upload, create folder (mkdir), rename, and delete.
 */
import { posix, win32 } from 'node:path'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { AUDIT_ACTIONS } from '../audit.js'
import type { Db } from '../db.js'
import {
  loadDeviceForUse,
  writeDeviceUseAudit,
  type DeviceAccessRow,
} from '../device-access.js'
import {
  assertSafeUnsandboxedRecursiveDelete,
  buildMkdirCommand,
  buildRecursiveDeleteCommand,
  buildRenameCommand,
  buildSandboxDirResolveCommand,
  buildSandboxTargetCheckCommand,
  buildSymlinkCheckCommand,
  isCanonicalInsideRoot,
  normalizeCanonicalPath,
} from '../device/file-ops-shell.js'
import {
  deleteOpenTerminalFile,
  listOpenTerminalFiles,
  parseOpenTerminalConfig,
  runOpenTerminalCommand,
  uploadOpenTerminalFile,
  type OpenTerminalConfig,
} from '../device/open-terminal.js'
import { detectOpenTerminalIsWindows } from '../device/remote-scan.js'
import { enforceUserRateLimit } from '../rate-limit.js'
import { effectiveDeviceSandboxMode } from '../sandbox-policy.js'
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  HttpError,
  NotFoundError,
  requireSession,
} from '../tenancy.js'

/** Maximum decoded byte size accepted for a single uploaded file (10 MiB). */
export const MAX_DEVICE_FILE_UPLOAD_BYTES = 10 * 1024 * 1024
/** JSON + base64 (~4/3) wire body limit with headroom for metadata fields. */
const UPLOAD_BODY_LIMIT = Math.ceil(MAX_DEVICE_FILE_UPLOAD_BYTES * 1.4) + 64 * 1024
const MAX_ENTRY_NAME_BYTES = 255
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const WINDOWS_ABS_RE = /^[A-Za-z]:[\\/]/

export interface DeviceFileOpsDeps {
  readPathQuery: (request: FastifyRequest, opts: { required: true }) => string
  sendDeviceProxyError: (reply: FastifyReply, err: unknown, label: string) => unknown
}

function pathApi(rawPath: string) {
  return WINDOWS_ABS_RE.test(rawPath) ? win32 : posix
}

function hasDotGitSegment(filePath: string): boolean {
  return filePath.split(/[\\/]/).some((segment) => segment.toLowerCase() === '.git')
}

function isRootPath(normalizedPath: string): boolean {
  if (normalizedPath === '/' || normalizedPath === '\\') return true
  if (/^[A-Za-z]:[\\/]?$/.test(normalizedPath)) return true
  return false
}

/** Validate and normalize an absolute path; rejects control chars, `..`, and `.git`. */
export function validateAbsoluteDevicePath(raw: unknown, label = 'path'): string {
  if (typeof raw !== 'string') throw new BadRequestError(`${label} is required`)
  const trimmed = raw.trim()
  if (!trimmed) throw new BadRequestError(`${label} is required`)
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new BadRequestError(`${label} contains an invalid character`)
  }
  const api = pathApi(trimmed)
  if (!api.isAbsolute(trimmed)) {
    throw new BadRequestError(`${label} must be an absolute path`)
  }
  const rawSegments = trimmed.split(/[\\/]/)
  if (rawSegments.includes('..')) {
    throw new BadRequestError(`${label} must not contain parent directory traversal`)
  }
  let normalized = api.normalize(trimmed)
  if (normalized.length > 1 && (normalized.endsWith('/') || normalized.endsWith('\\'))) {
    if (!isRootPath(normalized)) {
      normalized = normalized.slice(0, -1)
    }
  }
  if (hasDotGitSegment(normalized)) {
    throw new ForbiddenError("items inside .git can't be modified here")
  }
  return normalized
}

/** Validate a single file or folder basename (no slashes, traversal, control chars, or `.git`). */
export function validateEntryName(raw: unknown, label = 'name'): string {
  if (typeof raw !== 'string') throw new BadRequestError(`${label} is required`)
  const trimmed = raw.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..') {
    throw new BadRequestError(`${label} is invalid`)
  }
  if (CONTROL_CHAR_RE.test(trimmed) || trimmed.includes('/') || trimmed.includes('\\')) {
    throw new BadRequestError(`${label} must be a single file or folder name`)
  }
  if (Buffer.byteLength(trimmed, 'utf8') > MAX_ENTRY_NAME_BYTES) {
    throw new BadRequestError(`${label} is too long`)
  }
  if (trimmed.toLowerCase() === '.git') {
    throw new ForbiddenError("items named .git can't be modified here")
  }
  return trimmed
}

function decodeBoundedBase64(raw: unknown, maxBytes: number): Buffer {
  if (typeof raw !== 'string') {
    throw new BadRequestError('contentBase64 is required')
  }
  const cleaned = raw.replace(/\s+/g, '')
  if (cleaned.length > 0 && !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    throw new BadRequestError('contentBase64 must be valid base64')
  }
  // Quick pre-decode upper-bound check before allocating the decoded buffer.
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4)
  if (estimatedBytes > maxBytes + 3) {
    throw new HttpError(413, `file exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB upload limit`)
  }
  const bytes = Buffer.from(cleaned, 'base64')
  if (bytes.byteLength > maxBytes) {
    throw new HttpError(413, `file exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB upload limit`)
  }
  return bytes
}

function assertWritableOpenTerminal(device: DeviceAccessRow): OpenTerminalConfig {
  if (effectiveDeviceSandboxMode(device) === 'read-only') {
    throw new ForbiddenError('changes are disabled on read-only sandboxed devices')
  }
  if (device.kind !== 'open-terminal') {
    throw new BadRequestError('device does not support files: only open-terminal devices do')
  }
  const config = parseOpenTerminalConfig(device.config_json)
  if (!config) throw new BadRequestError('device has no baseUrl configured')
  return config
}

function requireSandboxRoot(device: DeviceAccessRow): string {
  const root = device.sandbox_workspace_root?.trim()
  if (!root) {
    throw new ForbiddenError("this device's sandbox has no folder set, so changes are disabled")
  }
  return root
}

/**
 * Resolve `dirPath` on the device and ensure it is equal to or inside the
 * device's `sandbox_workspace_root` (following symlinks).
 */
async function resolveDirectoryInSandbox(
  config: OpenTerminalConfig,
  device: DeviceAccessRow,
  dirPath: string,
  isWindows: boolean,
): Promise<{ realRoot: string; realDir: string }> {
  const root = requireSandboxRoot(device)
  const run = await runOpenTerminalCommand(
    config,
    buildSandboxDirResolveCommand(isWindows),
    { MH_ROOT: root, MH_DIR: dirPath },
    10,
  )
  const [rawRoot, rawDir] = run.output.split(/\r?\n/)
  const realRoot = normalizeCanonicalPath(rawRoot ?? '', isWindows)
  const realDir = normalizeCanonicalPath(rawDir ?? '', isWindows)
  if (
    run.exitCode !== 0 ||
    !realRoot ||
    !realDir ||
    !isCanonicalInsideRoot(realDir, realRoot, isWindows)
  ) {
    throw new ForbiddenError("the path is outside this device's sandbox folder")
  }
  // A link inside the sandbox can point into `.git`, so check where it really leads.
  if (hasDotGitSegment(realDir)) throw new ForbiddenError("items inside .git can't be modified here")
  return { realRoot, realDir }
}

/**
 * Ensure an existing item (`targetPath`) lives strictly inside the device's
 * `sandbox_workspace_root` (never the root itself, and never via a symlink
 * parent escaping the root).
 */
async function resolveExistingTargetInSandbox(
  config: OpenTerminalConfig,
  device: DeviceAccessRow,
  targetPath: string,
  isWindows: boolean,
): Promise<string> {
  const api = isWindows ? win32 : pathApi(targetPath)
  const parent = api.dirname(targetPath)
  const base = api.basename(targetPath)
  if (!base || base === '.' || base === '..') {
    throw new BadRequestError('path must name an item inside a directory')
  }
  const { realRoot, realDir: realParent } = await resolveDirectoryInSandbox(config, device, parent, isWindows)
  const resolved = api.join(realParent, base)
  if (
    (isWindows ? resolved.toLowerCase() === realRoot.toLowerCase() : resolved === realRoot) ||
    !isCanonicalInsideRoot(resolved, realRoot, isWindows)
  ) {
    throw new ForbiddenError("the path is outside this device's sandbox folder")
  }
  // If the target is not a symlink itself, verify its canonical path also stays inside root.
  const check = await runOpenTerminalCommand(
    config,
    buildSandboxTargetCheckCommand(isWindows),
    { MH_TARGET: resolved },
    10,
  )
  const realTarget = normalizeCanonicalPath(check.output.split(/\r?\n/)[0] ?? '', isWindows)
  if (check.exitCode !== 0 || !realTarget) {
    throw new NotFoundError('path not found')
  }
  if (
    (isWindows ? realTarget.toLowerCase() === realRoot.toLowerCase() : realTarget === realRoot) ||
    !isCanonicalInsideRoot(realTarget, realRoot, isWindows)
  ) {
    throw new ForbiddenError("the path is outside this device's sandbox folder")
  }
  if (hasDotGitSegment(realTarget)) throw new ForbiddenError("items inside .git can't be modified here")
  return resolved
}

export function registerDeviceFileOpsRoutes(
  app: FastifyInstance,
  db: Db,
  deps: DeviceFileOpsDeps,
): void {
  app.post<{ Params: { id: string } }>(
    '/api/devices/:id/files/upload',
    { bodyLimit: UPLOAD_BODY_LIMIT },
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        if (enforceUserRateLimit(request, reply, 'device.file_upload', session.user.id)) return reply
        const deviceId = request.params.id
        if (typeof deviceId !== 'string' || deviceId.length === 0) {
          throw new BadRequestError('device id is required')
        }
        const device = await loadDeviceForUse(db, session.org.id, session.user.id, deviceId, 'full')
        const config = assertWritableOpenTerminal(device)

        const body = (request.body ?? {}) as {
          directory?: unknown
          filename?: unknown
          contentBase64?: unknown
        }
        const directory = validateAbsoluteDevicePath(body.directory, 'directory')
        const filename = validateEntryName(body.filename, 'filename')
        const bytes = decodeBoundedBase64(body.contentBase64, MAX_DEVICE_FILE_UPLOAD_BYTES)

        let targetDir = directory
        if (effectiveDeviceSandboxMode(device) === 'workspace') {
          const isWindows = await detectOpenTerminalIsWindows(config)
          const { realDir } = await resolveDirectoryInSandbox(config, device, directory, isWindows)
          targetDir = realDir
          // Refuse overwriting a symlink at the destination so uploads cannot escape the sandbox.
          const symApi = isWindows ? win32 : pathApi(targetDir)
          const symCheck = await runOpenTerminalCommand(
            config,
            buildSymlinkCheckCommand(isWindows),
            { MH_TARGET: symApi.join(targetDir, filename) },
            10,
          )
          if (symCheck.exitCode === 18) {
            throw new ForbiddenError("cannot overwrite a symbolic link inside a sandboxed workspace")
          }
          if (symCheck.exitCode !== 0) {
            throw new ForbiddenError('could not verify destination safety inside sandboxed workspace')
          }
        }
        const api = pathApi(targetDir)
        const targetPath = api.join(targetDir, filename)

        // The device's upload replaces silently. A listing works on every OS, unlike a shell test.
        const listing = await listOpenTerminalFiles(config, targetDir)
        if (listing.entries.some((entry) => entry.name === filename)) {
          throw new ConflictError('a file with that name already exists; rename or delete it first')
        }
        await uploadOpenTerminalFile(config, targetPath, bytes)
        await writeDeviceUseAudit(db, {
          orgId: device.org_id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.deviceFileWrite,
          deviceId: device.id,
          ownerUserId: device.owner_user_id,
          request,
          metadata: { op: 'upload', path: targetPath, bytes: bytes.byteLength },
        })
        return reply.code(201).send({ path: targetPath, bytes: bytes.byteLength })
      } catch (err) {
        return deps.sendDeviceProxyError(reply, err, 'file upload')
      }
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/devices/:id/files/mkdir',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        if (enforceUserRateLimit(request, reply, 'device.file_ops', session.user.id)) return reply
        const deviceId = request.params.id
        if (typeof deviceId !== 'string' || deviceId.length === 0) {
          throw new BadRequestError('device id is required')
        }
        const device = await loadDeviceForUse(db, session.org.id, session.user.id, deviceId, 'full')
        const config = assertWritableOpenTerminal(device)

        const body = (request.body ?? {}) as { directory?: unknown; name?: unknown }
        const directory = validateAbsoluteDevicePath(body.directory, 'directory')
        const name = validateEntryName(body.name, 'folder name')

        const isWindows = await detectOpenTerminalIsWindows(config)
        let targetDir = directory
        if (effectiveDeviceSandboxMode(device) === 'workspace') {
          const { realDir } = await resolveDirectoryInSandbox(config, device, directory, isWindows)
          targetDir = realDir
        }
        const api = isWindows ? win32 : pathApi(targetDir)
        const targetPath = api.join(targetDir, name)

        const run = await runOpenTerminalCommand(
          config,
          buildMkdirCommand(isWindows),
          { MH_TARGET: targetPath },
          10,
        )
        if (run.exitCode === 17) {
          throw new ConflictError('an item with that name already exists')
        }
        if (run.exitCode !== 0) {
          throw new BadRequestError(run.output.trim() || 'could not create folder')
        }

        await writeDeviceUseAudit(db, {
          orgId: device.org_id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.deviceFileWrite,
          deviceId: device.id,
          ownerUserId: device.owner_user_id,
          request,
          metadata: { op: 'mkdir', path: targetPath },
        })
        return reply.code(201).send({ path: targetPath })
      } catch (err) {
        return deps.sendDeviceProxyError(reply, err, 'folder creation')
      }
    },
  )

  app.post<{ Params: { id: string } }>(
    '/api/devices/:id/files/rename',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        if (enforceUserRateLimit(request, reply, 'device.file_ops', session.user.id)) return reply
        const deviceId = request.params.id
        if (typeof deviceId !== 'string' || deviceId.length === 0) {
          throw new BadRequestError('device id is required')
        }
        const device = await loadDeviceForUse(db, session.org.id, session.user.id, deviceId, 'full')
        const config = assertWritableOpenTerminal(device)

        const body = (request.body ?? {}) as { path?: unknown; newName?: unknown }
        const normalizedSource = validateAbsoluteDevicePath(body.path, 'path')
        if (isRootPath(normalizedSource)) {
          throw new BadRequestError('cannot rename the root directory')
        }
        const newName = validateEntryName(body.newName, 'new name')

        const isWindows = await detectOpenTerminalIsWindows(config)
        let sourcePath = normalizedSource
        if (effectiveDeviceSandboxMode(device) === 'workspace') {
          sourcePath = await resolveExistingTargetInSandbox(config, device, normalizedSource, isWindows)
        }
        const api = isWindows ? win32 : pathApi(sourcePath)
        const destPath = api.join(api.dirname(sourcePath), newName)
        if (destPath === sourcePath) {
          throw new BadRequestError('new name must differ from current name')
        }

        const run = await runOpenTerminalCommand(
          config,
          buildRenameCommand(isWindows),
          { MH_SRC: sourcePath, MH_DST: destPath },
          10,
        )
        if (run.exitCode === 44) throw new NotFoundError('path not found')
        if (run.exitCode === 17) throw new ConflictError('an item with that name already exists')
        if (run.exitCode !== 0) {
          throw new BadRequestError(run.output.trim() || 'could not rename item')
        }

        await writeDeviceUseAudit(db, {
          orgId: device.org_id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.deviceFileWrite,
          deviceId: device.id,
          ownerUserId: device.owner_user_id,
          request,
          metadata: { op: 'rename', from: sourcePath, to: destPath },
        })
        return reply.send({ path: destPath })
      } catch (err) {
        return deps.sendDeviceProxyError(reply, err, 'file rename')
      }
    },
  )

  app.delete<{ Params: { id: string }; Querystring: { path?: string; recursive?: string } }>(
    '/api/devices/:id/files',
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        if (enforceUserRateLimit(request, reply, 'device.file_ops', session.user.id)) return reply
        const deviceId = request.params.id
        if (typeof deviceId !== 'string' || deviceId.length === 0) {
          throw new BadRequestError('device id is required')
        }
        const device = await loadDeviceForUse(db, session.org.id, session.user.id, deviceId, 'full')
        const config = assertWritableOpenTerminal(device)

        const rawPath = deps.readPathQuery(request, { required: true })
        const normalizedTarget = validateAbsoluteDevicePath(rawPath, 'path')
        if (isRootPath(normalizedTarget)) {
          throw new BadRequestError('cannot delete the root directory')
        }
        const recursive = request.query?.recursive === '1' || request.query?.recursive === 'true'

        const needsShell = effectiveDeviceSandboxMode(device) === 'workspace' || recursive
        const isWindows = needsShell ? await detectOpenTerminalIsWindows(config) : false
        let targetPath = normalizedTarget
        if (effectiveDeviceSandboxMode(device) === 'workspace') {
          targetPath = await resolveExistingTargetInSandbox(config, device, normalizedTarget, isWindows)
        } else if (recursive) {
          assertSafeUnsandboxedRecursiveDelete(targetPath, isWindows)
        }

        if (recursive) {
          const run = await runOpenTerminalCommand(
            config,
            buildRecursiveDeleteCommand(isWindows),
            { MH_TARGET: targetPath },
            15,
          )
          if (run.exitCode === 44) throw new NotFoundError('path not found')
          if (run.exitCode !== 0) {
            throw new BadRequestError(run.output.trim() || 'could not delete item')
          }
        } else {
          const deleted = await deleteOpenTerminalFile(config, targetPath)
          if (!deleted) throw new NotFoundError('path not found')
        }

        await writeDeviceUseAudit(db, {
          orgId: device.org_id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.deviceFileWrite,
          deviceId: device.id,
          ownerUserId: device.owner_user_id,
          request,
          metadata: { op: 'delete', path: targetPath, recursive },
        })
        return reply.send({ deleted: true, path: targetPath })
      } catch (err) {
        return deps.sendDeviceProxyError(reply, err, 'file delete')
      }
    },
  )
}
