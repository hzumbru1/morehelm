/** Routes behind the code tools: saving files (git and commit messages join below). */
import { posix, win32 } from 'node:path'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { AUDIT_ACTIONS } from '../audit.js'
import type { Db } from '../db.js'
import { loadDeviceForUse, writeDeviceUseAudit } from '../device-access.js'
import {
  MAX_FILE_CONTENT_BYTES,
  parseOpenTerminalConfig,
  readOpenTerminalFile,
  runOpenTerminalCommand,
  writeOpenTerminalFile,
  type OpenTerminalConfig,
} from '../device/open-terminal.js'
import { fileVersion } from '../file-version.js'
import { effectiveDeviceSandboxMode } from '../sandbox-policy.js'
import { BadRequestError, ConflictError, ForbiddenError, requireSession } from '../tenancy.js'
import { sendDeviceProxyError } from './devices.js'

/** JSON escaping can grow a control character sixfold. */
const SAVE_BODY_LIMIT = MAX_FILE_CONTENT_BYTES * 6 + 64 * 1024

export function registerCodeToolRoutes(app: FastifyInstance, db: Db): void {
  app.put<{ Params: { id: string } }>(
    '/api/devices/:id/files/content',
    { bodyLimit: SAVE_BODY_LIMIT },
    async (request, reply) => {
      try {
        const { session, device } = await requireWritableDevice(db, request)
        const config = device.kind === 'open-terminal' ? parseOpenTerminalConfig(device.config_json) : null
        if (!config) throw new BadRequestError('only open-terminal devices have editable files')
        const body = (request.body ?? {}) as { path?: unknown; content?: unknown; version?: unknown }
        const { path, content, version } = body
        if (typeof path !== 'string' || typeof content !== 'string' || typeof version !== 'string') {
          throw new BadRequestError('path, content and version are required')
        }
        const paths = /^[A-Za-z]:[\\/]/.test(path) ? win32 : posix
        if (!paths.isAbsolute(path) || /[\x00-\x1f]/.test(path)) throw new BadRequestError('path must be absolute')
        if (Buffer.byteLength(content) > MAX_FILE_CONTENT_BYTES) throw new BadRequestError('file is too large to save')
        let target = paths.normalize(path)
        if (effectiveDeviceSandboxMode(device) === 'workspace') {
          target = await insideWorkspace(db, config, device.id, target)
        }
        if (target.split(/[\\/]/).some((part) => part.toLowerCase() === '.git')) {
          throw new ForbiddenError("files inside .git can't be edited here")
        }

        const current = await readOpenTerminalFile(config, target)
        // Saving part of a file, or one that didn't decode, would destroy the rest.
        if (current.truncated || current.content.includes('\uFFFD')) {
          throw new BadRequestError("this file can't be edited here without losing part of it")
        }
        // shortcut: a write landing between this read and ours is lost; needs a compare-and-swap on the device.
        if (fileVersion(current.content) !== version) {
          throw new ConflictError('the file changed since you opened it')
        }
        await writeOpenTerminalFile(config, target, content)
        await writeDeviceUseAudit(db, {
          orgId: device.org_id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.deviceFileWrite,
          deviceId: device.id,
          ownerUserId: device.owner_user_id,
          request,
          metadata: { path: target, bytes: Buffer.byteLength(content) },
        })
        return reply.send({ version: fileVersion(content) })
      } catch (err) {
        return sendDeviceProxyError(reply, err, 'file save')
      }
    },
  )
}

/** The gate every change made by hand goes through: full access, and not a read-only sandbox. */
async function requireWritableDevice(db: Db, request: FastifyRequest) {
  const session = await requireSession(db, request)
  const { id } = request.params as { id: string }
  const device = await loadDeviceForUse(db, session.org.id, session.user.id, id, 'full')
  if (effectiveDeviceSandboxMode(device) === 'read-only') {
    throw new ForbiddenError('changes are disabled on read-only sandboxed devices')
  }
  return { session, device }
}

/** The real path of `path`, refused unless it lands inside the sandbox folder once symlinks are followed. */
async function insideWorkspace(db: Db, config: OpenTerminalConfig, deviceId: string, path: string): Promise<string> {
  const row = await db.get<{ sandbox_workspace_root: string | null }>(
    'SELECT sandbox_workspace_root FROM devices WHERE id = $1',
    [deviceId],
  )
  const root = row?.sandbox_workspace_root?.trim()
  if (!root) throw new ForbiddenError("this device's sandbox has no folder set, so nothing can be saved")
  // shortcut: needs `realpath`, so a sandboxed Windows device refuses every save.
  const run = await runOpenTerminalCommand(config, 'realpath "$MH_ROOT" "$MH_FILE"', { MH_ROOT: root, MH_FILE: path }, 10)
  const [realRoot, real] = run.output.split(/\r?\n/)
  if (run.exitCode !== 0 || !realRoot || !real || !real.startsWith(realRoot.replace(/\/$/, '') + '/')) {
    throw new ForbiddenError("the file is outside this device's sandbox folder")
  }
  return real
}
