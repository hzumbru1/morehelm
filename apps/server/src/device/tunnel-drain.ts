/**
 * Ordered teardown for outbound tunnels.
 *
 * An agent session on a tunneled device is stopped by a `DELETE` that travels
 * through the tunnel itself, so the tunnel must outlive that request. Callers
 * hand their teardown work to {@link drainThenDisconnect}, which closes the
 * tunnel once the remote deletes have landed, or when the budget runs out:
 * revocation is delayed by at most {@link TUNNEL_DRAIN_BUDGET_MS}, never blocked.
 */
import { formatTunnelBaseUrl } from './node-tunnel-protocol.js'

export const TUNNEL_DRAIN_BUDGET_MS = 2_000

/** In-flight remote agent-session deletes, by the device base URL they target. */
const pendingDeletions = new Map<Promise<void>, string>()

/** Record a best-effort remote session delete. `deletion` must never reject. */
export function trackRemoteAgentDeletion(baseUrl: string, deletion: Promise<void>): void {
  pendingDeletions.set(deletion, baseUrl)
  void deletion.then(() => pendingDeletions.delete(deletion))
}

async function settleTunnelDeletions(baseUrl: string | undefined): Promise<void> {
  await Promise.all(
    [...pendingDeletions]
      .filter(([, target]) => (baseUrl ? target === baseUrl : target.startsWith(formatTunnelBaseUrl(''))))
      .map(([deletion]) => deletion),
  )
}

interface TunnelDrain {
  /** Stops agents, runs and sessions. Failures are ignored: the tunnel closes regardless. */
  work: () => Promise<unknown>
  disconnect: () => unknown
  /** Wait only for deletes aimed at this device; omit to wait for every tunneled device. */
  baseUrl?: string
  budgetMs?: number
}

/**
 * {@link drainThenDisconnect} for callers that may not block for long:
 * `disconnected` settles within the budget, `drained` once all the work is done.
 */
export function startTunnelDrain(input: TunnelDrain): {
  disconnected: Promise<void>
  drained: Promise<void>
} {
  const drained = (async () => {
    await input.work()
  })()
    .catch(() => undefined)
    .then(() => settleTunnelDeletions(input.baseUrl))
  let timer: ReturnType<typeof setTimeout> | undefined
  const budget = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, input.budgetMs ?? TUNNEL_DRAIN_BUDGET_MS)
  })
  const disconnected = Promise.race([drained, budget]).then(() => {
    clearTimeout(timer)
    input.disconnect()
  })
  return { disconnected, drained }
}

export async function drainThenDisconnect(input: TunnelDrain): Promise<void> {
  const { disconnected, drained } = startTunnelDrain(input)
  await disconnected
  await drained
}
