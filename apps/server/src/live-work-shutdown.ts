/** Stops agents and runs on server close while the connections they are stopped through still exist. */
import type { FastifyInstance } from 'fastify'
import type { NodeTunnelManager } from './device/node-tunnel-manager.js'
import { drainThenDisconnect } from './device/tunnel-drain.js'
import type { CancelAllResult } from './runs.js'

/**
 * Must be called before the websocket plugin is registered: that plugin's own
 * `preClose` drops every socket, and agents on tunneled devices are stopped
 * through the tunnel.
 */
export function registerLiveWorkShutdown(
  app: FastifyInstance,
  nodeTunnels: NodeTunnelManager,
  deps: {
    /** Runs first so no new run can start while the live ones are cancelled. */
    stopSchedulers: () => void
    cancelRuns: () => Promise<CancelAllResult> | undefined
    disposeSessions: () => Promise<unknown>
  },
): void {
  app.addHook('preClose', async () => {
    deps.stopSchedulers()
    await drainThenDisconnect({
      work: async () => {
        const { cancelled, settled } = (await deps.cancelRuns()) ?? { cancelled: 0, settled: 0 }
        // Log whenever anything happened — including cancels delivered
        // whose teardowns did not settle within the grace (settled: 0),
        // which the settled count alone would hide.
        if (cancelled > 0 || settled > 0) {
          app.log.info(
            { cancelledRuns: cancelled, settledRuns: settled },
            'live run teardown awaited on close',
          )
        }
        await deps.disposeSessions()
      },
      disconnect: () => nodeTunnels.closeAllConnections(1001, 'server shutdown'),
    })
  })
}
