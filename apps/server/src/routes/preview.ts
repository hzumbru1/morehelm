/**
 * Dev-server preview port discovery & safe-stop routes (Wave 5A):
 *   - GET  /api/devices/:id/preview/ports
 *   - POST /api/devices/:id/preview/ports/stop
 */
import type { FastifyInstance } from 'fastify'
import { AUDIT_ACTIONS } from '../audit.js'
import type { Db } from '../db.js'
import {
  loadDeviceForUse,
  writeCoalescedDeviceReadAudit,
  writeDeviceUseAudit,
} from '../device-access.js'
import { isLocalExecutionAllowed, LOCAL_EXECUTION_DISABLED } from '../device/local.js'
import { parseOpenTerminalConfig } from '../device/open-terminal.js'
import {
  discoverLocalDevPorts,
  discoverOpenTerminalDevPorts,
  stopLocalDevServer,
  stopOpenTerminalDevServer,
  type PortScannerOptions,
} from '../preview/port-scanner.js'
import { effectiveDeviceSandboxMode } from '../sandbox-policy.js'
import { BadRequestError, ForbiddenError, requireSession } from '../tenancy.js'
import { sendDeviceProxyError } from './devices.js'

export interface PreviewRouteDeps {
  portScanner?: PortScannerOptions
}

export function registerPreviewRoutes(
  app: FastifyInstance,
  db: Db,
  deps: PreviewRouteDeps = {},
): void {
  app.get(
    '/api/devices/:id/preview/ports',
    { config: { rateLimit: { max: 60, timeWindow: 60_000 } } },
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        const { id } = request.params as { id: string }
        const device = await loadDeviceForUse(db, session.org.id, session.user.id, id, 'read')
        const query = (request.query ?? {}) as { path?: unknown }
        const workspacePath =
          typeof query.path === 'string' && query.path.trim() ? query.path.trim() : undefined

        let ports
        if (device.kind === 'local') {
          if (!isLocalExecutionAllowed({ instanceAdmin: session.instanceAdmin })) {
            throw new ForbiddenError(LOCAL_EXECUTION_DISABLED)
          }
          ports = await discoverLocalDevPorts({
            ...deps.portScanner,
            workspacePath,
          })
        } else if (device.kind === 'open-terminal') {
          const config = parseOpenTerminalConfig(device.config_json)
          if (!config) throw new BadRequestError('open-terminal device is missing baseUrl or token')
          ports = await discoverOpenTerminalDevPorts(config, { workspacePath })
        } else {
          throw new BadRequestError('preview port discovery needs a local or open-terminal device')
        }

        await writeCoalescedDeviceReadAudit(db, {
          orgId: device.org_id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.devicePreviewPortsList,
          deviceId: device.id,
          ownerUserId: device.owner_user_id,
          request,
          coalesceKey: workspacePath ?? '',
          metadata: { path: workspacePath ?? null, count: ports.length },
        })
        return reply.send({ ports })
      } catch (err) {
        return sendDeviceProxyError(reply, err, 'preview port discovery')
      }
    },
  )

  app.post(
    '/api/devices/:id/preview/ports/stop',
    { config: { rateLimit: { max: 30, timeWindow: 60_000 } } },
    async (request, reply) => {
      try {
        const session = await requireSession(db, request)
        const { id } = request.params as { id: string }
        const device = await loadDeviceForUse(db, session.org.id, session.user.id, id, 'full')
        if (effectiveDeviceSandboxMode(device) === 'read-only') {
          throw new ForbiddenError('stopping dev servers is disabled on read-only sandboxed devices')
        }
        const body = (request.body ?? {}) as {
          pid?: unknown
          port?: unknown
          path?: unknown
        }
        const pid = typeof body.pid === 'number' ? body.pid : Number.NaN
        const port = typeof body.port === 'number' ? body.port : Number.NaN
        const workspacePath =
          typeof body.path === 'string' && body.path.trim() ? body.path.trim() : undefined

        let result
        if (device.kind === 'local') {
          if (!isLocalExecutionAllowed({ instanceAdmin: session.instanceAdmin })) {
            throw new ForbiddenError(LOCAL_EXECUTION_DISABLED)
          }
          result = await stopLocalDevServer({
            ...deps.portScanner,
            pid,
            port,
            workspacePath,
          })
        } else if (device.kind === 'open-terminal') {
          const config = parseOpenTerminalConfig(device.config_json)
          if (!config) throw new BadRequestError('open-terminal device is missing baseUrl or token')
          result = await stopOpenTerminalDevServer(config, { pid, port, workspacePath })
        } else {
          throw new BadRequestError('stopping dev servers needs a local or open-terminal device')
        }

        await writeDeviceUseAudit(db, {
          orgId: device.org_id,
          actorUserId: session.user.id,
          action: AUDIT_ACTIONS.devicePreviewPortStop,
          deviceId: device.id,
          ownerUserId: device.owner_user_id,
          request,
          metadata: {
            pid: result.pid,
            port: result.port,
            command: result.command,
            signaledProcessGroup: result.signaledProcessGroup,
          },
        })
        return reply.send(result)
      } catch (err) {
        return sendDeviceProxyError(reply, err, 'preview port stop')
      }
    },
  )
}
