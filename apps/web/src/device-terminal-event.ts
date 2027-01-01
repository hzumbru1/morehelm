/**
 * Safe window-event bridge for opening a device's Terminal pane from Settings
 * with an allowlisted setup command (`opencode` only — never arbitrary shell
 * text or secrets).
 */

export const OPEN_DEVICE_TERMINAL_EVENT = 'morehelm:open-device-terminal'

export interface OpenDeviceTerminalDetail {
  deviceId: string
  command: 'opencode'
}

interface PendingTerminalLaunch extends OpenDeviceTerminalDetail {
  at: number
}

let pendingLaunch: PendingTerminalLaunch | null = null
const listeners = new Set<() => void>()

/** Strictly validate the payload of an `OPEN_DEVICE_TERMINAL_EVENT` window event. */
export function parseOpenDeviceTerminalDetail(detail: unknown): OpenDeviceTerminalDetail | null {
  if (!detail || typeof detail !== 'object') return null
  const rec = detail as Record<string, unknown>
  const deviceId = typeof rec.deviceId === 'string' ? rec.deviceId.trim() : ''
  const command = rec.command
  if (!deviceId || command !== 'opencode') return null
  return { deviceId, command }
}

/** Ask the app shell to open a device's workspace Terminal with `opencode` ready. */
export function dispatchOpenDeviceTerminal(deviceId: string): boolean {
  if (typeof window === 'undefined' || !deviceId.trim()) return false
  const event = new CustomEvent<OpenDeviceTerminalDetail>(OPEN_DEVICE_TERMINAL_EVENT, {
    detail: { deviceId: deviceId.trim(), command: 'opencode' },
    cancelable: true,
  })
  return !window.dispatchEvent(event)
}

/** Queue a pending launch for the device's Chat terminal pane and notify active panes. */
export function queuePendingTerminalLaunch(detail: OpenDeviceTerminalDetail): void {
  pendingLaunch = { ...detail, at: Date.now() }
  for (const listener of listeners) listener()
}

/** Consume a pending launch if it targets `deviceId` (within 30 seconds). */
export function consumePendingTerminalLaunch(deviceId: string): OpenDeviceTerminalDetail | null {
  if (!pendingLaunch) return null
  if (Date.now() - pendingLaunch.at > 30_000) {
    pendingLaunch = null
    return null
  }
  if (pendingLaunch.deviceId !== deviceId) return null
  const result: OpenDeviceTerminalDetail = {
    deviceId: pendingLaunch.deviceId,
    command: pendingLaunch.command,
  }
  pendingLaunch = null
  return result
}

/** Subscribe to newly queued terminal launches (for an already-mounted Chat pane). */
export function subscribePendingTerminalLaunch(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
