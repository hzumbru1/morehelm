/**
 * Stops everything still running on a device that was just deleted or
 * disconnected, then closes its outbound tunnel (see `device/tunnel-drain.ts`).
 */
import type { DeviceGrantDeps } from './device-grants.js'
import { formatTunnelBaseUrl } from './device/node-tunnel-protocol.js'
import { drainThenDisconnect } from './device/tunnel-drain.js'

export async function endLiveDeviceWork(
  deps: DeviceGrantDeps,
  input: {
    orgId: string
    deviceId: string
    /** Owner and grantees whose runs and ephemeral sessions may target the device. */
    userIds: readonly string[]
    /** Remote browser-tab cleanup, which also needs the tunnel. */
    closeBrowserSessions: () => Promise<unknown>
    disconnectTunnel: () => unknown
  },
): Promise<void> {
  const { orgId, deviceId } = input
  await drainThenDisconnect({
    baseUrl: formatTunnelBaseUrl(deviceId),
    disconnect: input.disconnectTunnel,
    work: async () => {
      await Promise.allSettled([
        deps.disposeAcpForDevice?.(orgId, deviceId),
        ...input.userIds.map(async (userId) => {
          await deps.runs
            ?.cancelForUserOnDevice(orgId, userId, deviceId, deps.cancelGraceMs ?? 5_000, 'offboarded')
            .catch(() => undefined)
          await deps.disposeEphemeralForUserOnDevice?.(orgId, userId, deviceId)
        }),
      ])
      await input.closeBrowserSessions()
    },
  })
}
