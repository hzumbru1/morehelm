/**
 * Per-device serialization for OpenCode config deliveries.
 *
 * Every delivery surface — provider credentials (`credentials.ts`),
 * MCP servers (`mcp.ts`) and local providers (`local-providers.ts`) —
 * updates the device's `opencode.json` the same way: read the file
 * over Open Terminal, merge one entry in memory, write the whole file
 * back. Two deliveries to the SAME device that overlap therefore
 * merge from the same snapshot, and the second write silently drops
 * the first delivery's entry — while both report success ("merged").
 * The hub cannot make the device-side write atomic, so it serializes
 * its own deliveries instead: everything that read-modify-writes a
 * device's config goes through {@link withDeviceConfigLock}, keyed by
 * the device's Open Terminal origin, so deliveries to one device run
 * one at a time (across all three surfaces, removals included) while
 * deliveries to different devices still proceed in parallel.
 *
 * The lock is a promise chain per key, held only in memory: the hub
 * is a single process, and a crashed delivery releases the chain when
 * its promise settles, so no stale lock can wedge a device.
 */
import type { OpenTerminalConfig } from './open-terminal.js'

/** Tail promise of each device's delivery queue; absent when idle. */
const tails = new Map<string, Promise<void>>()

function deviceKey(config: OpenTerminalConfig): string {
  return config.baseUrl.replace(/\/+$/, '')
}

/**
 * Run `fn` while holding the delivery lock for the device `config`
 * points at. Waiters run in arrival order; a rejection in `fn`
 * propagates to its caller and does not break the queue behind it.
 */
export async function withDeviceConfigLock<T>(
  config: OpenTerminalConfig,
  fn: () => Promise<T>,
): Promise<T> {
  const key = deviceKey(config)
  const previous = tails.get(key) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  const tail = previous.then(() => current)
  tails.set(key, tail)
  await previous
  try {
    return await fn()
  } finally {
    release()
    if (tails.get(key) === tail) tails.delete(key)
  }
}
