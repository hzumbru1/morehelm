import type { Device, DeviceAgentHealth, DeviceTunnelTelemetry } from '@morehelm/shared'
import type { StatusDotState } from './ui/StatusDot.js'

function formatRelativeAgo(iso: string, nowMs: number): string | null {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return null
  const sec = Math.max(0, Math.round((nowMs - ts) / 1000))
  if (sec < 60) return `${sec}s ago`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m ago`
  const hrs = Math.floor(min / 60)
  if (hrs < 24) return `${hrs}h ago`
  return `${Math.floor(hrs / 24)}d ago`
}

function formatClockTime(iso: string): string | null {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return null
  return new Date(ts).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

export function describeDisconnectReason(
  code: number | null | undefined,
  reason: string | null | undefined,
): string {
  const r = (reason ?? '').trim().toLowerCase()
  if (code === 4003 || r.includes('revok') || r.includes('rotated') || r.includes('offboard')) {
    return 'tunnel key revoked'
  }
  if (code === 4004 || r.includes('disconnected') || r.includes('terms')) {
    return r || 'paused by hub'
  }
  if (code === 1001 || r === 'shutdown' || r === 'backup restore') {
    return r === 'backup restore' ? 'hub backup restore' : 'hub restarted'
  }
  if (r.includes('heartbeat')) return 'heartbeat timeout'
  if (r && r !== 'socket closed') return reason!.trim()
  if (code === 1006) return 'connection lost'
  return code ? `closed (${code})` : 'connection dropped'
}

export function formatPlatformLabel(platform: string | null | undefined): string | null {
  if (!platform) return null
  if (platform === 'win32') return 'Windows'
  if (platform === 'darwin') return 'macOS'
  if (platform === 'linux') return 'Linux'
  return platform
}

/**
 * Honest single-line summary for an offline tunneled device, e.g.:
 * "Tunnel dropped 12s ago (hub restarted) · last heartbeat 2:14 PM · reconnecting"
 */
export function formatTunnelOfflineSummary(
  telemetry: DeviceTunnelTelemetry | undefined,
  nowMs: number = Date.now(),
): string {
  if (!telemetry || !telemetry.lastDisconnectedAt) {
    return 'Its outbound tunnel is disconnected. Check that the computer is on and the MoreHelm service is running.'
  }
  const ago = formatRelativeAgo(telemetry.lastDisconnectedAt, nowMs)
  const why = describeDisconnectReason(telemetry.lastDisconnectCode, telemetry.lastDisconnectReason)
  const parts: string[] = [ago ? `Tunnel dropped ${ago} (${why})` : `Tunnel dropped (${why})`]
  if (telemetry.lastHeartbeatAt) {
    const hb = formatClockTime(telemetry.lastHeartbeatAt)
    if (hb) parts.push(`last heartbeat ${hb}`)
  }
  parts.push(
    telemetry.lastDisconnectCode === 4003 ? 'rotate tunnel key to reconnect' : 'reconnecting',
  )
  return parts.join(' · ')
}

export function formatTunnelDetailsLine(telemetry: DeviceTunnelTelemetry): string {
  const parts: string[] = []
  const os = formatPlatformLabel(telemetry.platform)
  if (os) parts.push(os)
  if (telemetry.clientVersion) parts.push(`v${telemetry.clientVersion}`)
  else if (telemetry.protocolVersion) parts.push(`protocol v${telemetry.protocolVersion}`)
  if (telemetry.lastHeartbeatAt) {
    const hb = formatClockTime(telemetry.lastHeartbeatAt)
    if (hb) parts.push(`last heartbeat ${hb}`)
  }
  if (!telemetry.connected && telemetry.lastDisconnectedAt) {
    const why = describeDisconnectReason(telemetry.lastDisconnectCode, telemetry.lastDisconnectReason)
    parts.push(`last drop: ${why}`)
  }
  return parts.join(' · ') || 'No telemetry yet'
}

export function tunnelFixHintCommand(platform: string | null | undefined): string | null {
  if (platform === 'win32') {
    return "Start-ScheduledTask -TaskName 'MoreHelm Open Terminal'; Start-ScheduledTask -TaskName 'MoreHelm Node Tunnel'"
  }
  if (platform === 'darwin') {
    return 'launchctl kickstart -k gui/$(id -u)/dev.morehelm.open-terminal && launchctl kickstart -k gui/$(id -u)/dev.morehelm.node-tunnel'
  }
  if (platform === 'linux') {
    return 'systemctl --user restart morehelm-open-terminal.service morehelm-node-tunnel.service'
  }
  return null
}

export interface DeviceState {
  /** Class of the status dot. */
  dot: 'online' | 'offline' | 'unknown'
  label: string
  /** What is wrong, if anything, and what to do next. Reads after "<name> is offline." too. */
  next: string
  /** The app's own action for it, when there is one. */
  action?: 'chat' | 'token' | 'models' | 'setup'
}

const NOT_WORKING = 'It is online, but its agent is not working'

/** The hub counts every failed check but a 404 as unreachable. These errors prove the computer answered. */
const ANSWERED = /\(HTTP \d+\)|exceeded \d+ byte limit|^open-terminal (agent discovery failed|returned )/i

/** What the hub's raw error text means, in plain words. Null when it is not one we know. */
function agentProblem(error: string, mine: boolean): Pick<DeviceState, 'next' | 'action'> | null {
  const rerun = mine ? 'Run the setup command on it again.' : 'Ask its owner to run the setup command on it again.'
  if (/rejected the device token/i.test(error)) {
    const fix = mine ? 'Edit it in Devices and paste the new token.' : 'Ask its owner to add the new token.'
    return { next: `It is online, but its token was refused. ${fix}`, action: 'token' }
  }
  if (/not installed/i.test(error)) {
    return { next: `It is online, but the agent is not installed. ${rerun}`, ...(mine ? { action: 'setup' as const } : {}) }
  }
  if (/no models are available/i.test(error)) {
    return {
      next: 'It is online, but it has no AI models yet. Sign in to a provider on it. Admins can also share models in Settings.',
      action: 'models',
    }
  }
  if (/does not support agent discovery/i.test(error)) return { next: `It is online, but its software is too old. ${rerun}` }
  return null
}

/**
 * The one state shown for a computer. `health` is absent while the check runs,
 * when it failed, and for computers this person may not check; then the status
 * the hub last saved is all there is.
 */
export function deviceState(
  device: Pick<
    Device,
    'kind' | 'status' | 'disconnectedAt' | 'accessLevel' | 'transport' | 'tunnelConnected' | 'tunnelTelemetry'
  >,
  health?: Pick<DeviceAgentHealth, 'agentAvailable' | 'reachable' | 'error'>,
): DeviceState {
  const mine = !device.accessLevel
  if (device.disconnectedAt) {
    return {
      dot: 'offline',
      label: 'Disconnected',
      next: mine ? 'Reconnect it to use it again.' : 'MoreHelm does not use it until its owner reconnects it.',
    }
  }
  const ready: DeviceState = { dot: 'online', label: 'Ready', next: 'You can start a chat on it.', action: 'chat' }
  if (health?.agentAvailable) return ready
  const error = health?.error ?? ''
  const problem = agentProblem(error, mine)
  if (problem) return { dot: 'unknown', label: 'Needs attention', ...problem }
  if (
    (device.transport === 'tunnel' && device.tunnelConnected === false) ||
    (health ? !ANSWERED.test(error) && !(health.reachable ?? device.status !== 'offline') : device.status === 'offline')
  ) {
    const offlineNext =
      device.transport === 'tunnel'
        ? formatTunnelOfflineSummary(device.tunnelTelemetry)
        : 'MoreHelm can’t reach it. Check that it is on, connected, and that its firewall lets the hub in.'
    return { dot: 'offline', label: 'Offline', next: offlineNext }
  }
  if (health) {
    return { dot: 'unknown', label: 'Needs attention', next: `${NOT_WORKING}. Open Details to see why.` }
  }
  if (device.kind === 'local') return ready
  return device.status === 'online'
    ? { dot: 'online', label: 'Online', next: '' }
    : { dot: 'unknown', label: 'Not checked yet', next: '' }
}

/**
 * Why a computer offers no agent models, and where to fix it. Null when there
 * is nothing to explain: still loading, or its agent has models.
 */
export function modelListNote(
  device: Pick<Device, 'name' | 'kind' | 'accessLevel'>,
  listed: {
    providers: readonly {
      id: string
      name?: string
      available: boolean
      error?: string
      models: readonly unknown[]
    }[]
    error?: string
  } | null,
): { text: string; fix: 'device' | 'models'; dot: DeviceState['dot'] } | null {
  if (!listed) return null
  // A Claude or Codex list has that one row, and the hub words its problem.
  const own = listed.providers.find((provider) => provider.id === 'claude' || provider.id === 'codex')
  if (own) {
    if (own.available && own.models.length > 0) return null
    return { text: `${own.name} is not working on ${device.name}. ${own.error ?? ''}`.trim(), fix: 'device', dot: 'unknown' }
  }
  const agent = listed.providers.find((provider) => provider.id === 'opencode')
  const reason = listed.error ?? (agent?.available === false ? (agent.error ?? 'OpenCode is not available') : null)
  if (reason) {
    // A paired computer that fails the listing may not have answered; the hub's own always does.
    const reachable = !listed.error || device.kind === 'local'
    const state = deviceState(
      { kind: device.kind, accessLevel: device.accessLevel, status: 'unknown' },
      { agentAvailable: false, reachable, error: reason },
    )
    // There is no Details here, so a reason we have no words for is shown as it is.
    const next = state.next.startsWith(NOT_WORKING) ? `${NOT_WORKING}: ${reason}` : state.next
    return {
      text: `${device.name} ${state.dot === 'offline' ? 'is offline' : 'needs attention'}. ${next}`,
      fix: state.action === 'models' ? 'models' : 'device',
      dot: state.dot,
    }
  }
  if (listed.providers.some((provider) => provider.models.length > 0)) return null
  return {
    text: `${device.name} has no models yet. Sign in to a provider on it. Admins can also share models from another computer in Settings.`,
    fix: 'models',
    dot: 'unknown',
  }
}

/** Whether only the computer running the hub can open this address. */
export function onlyThisComputer(url: string): boolean {
  return /^(https?:\/\/)?(localhost|[^/:]+\.localhost|127(\.\d+){3}|\[::1\])(:\d+)?(\/|$)/i.test(url.trim())
}

/**
 * The programs setup still has to install before this computer can run agents.
 * A container sandbox brings its own, so it needs none on the host.
 */
export function missingPrograms(
  status: { openTerminal: { installed: boolean }; opencode: { installed: boolean } },
  onHost: boolean,
): string[] {
  if (!onHost) return []
  return [
    ...(status.openTerminal.installed ? [] : ['Open Terminal']),
    ...(status.opencode.installed ? [] : ['OpenCode']),
  ]
}

export interface SidebarComputerSummary {
  dot: DeviceState['dot']
  label: string
  clickAction: 'chat' | 'devices'
}

/**
 * Compact plain-word state and click target for the sidebar Computers strip.
 * Ready/online runnable computers start a chat on click; anything needing
 * setup, attention, reconnection, or read-only opens Devices.
 */
export function sidebarComputerSummary(
  device: Pick<Device, 'kind' | 'status' | 'disconnectedAt' | 'accessLevel' | 'transport' | 'tunnelConnected'>,
  health: Pick<DeviceAgentHealth, 'agentAvailable' | 'reachable' | 'error'> | undefined,
  runnable: boolean,
): SidebarComputerSummary {
  const state = deviceState(device, health)
  const label =
    state.action === 'setup'
      ? 'Setup needed'
      : state.action === 'token'
        ? 'Token needed'
        : state.action === 'models'
          ? 'No models'
          : state.label
  return {
    dot: state.dot,
    label,
    clickAction: runnable && state.dot === 'online' ? 'chat' : 'devices',
  }
}

/** Map legacy dot strings or device states to the canonical `<StatusDot>` state. */
export function dotToStatusDotState(dot: string | undefined): StatusDotState {
  switch (dot) {
    case 'online':
    case 'ready':
      return 'ready'
    case 'offline':
    case 'error':
      return 'offline'
    case 'working':
      return 'working'
    case 'unknown':
    case 'waiting':
      return 'waiting'
    default:
      return 'idle'
  }
}

/**
 * Single canonical device-to-`<StatusDot>` truth shared across Sidebar, Chat topbar,
 * and Composer device chips so one computer never shows conflicting dot colors.
 */
export function deviceStatusDotState(
  device: Pick<Device, 'kind' | 'status' | 'disconnectedAt' | 'accessLevel' | 'transport' | 'tunnelConnected'>,
  health?: Pick<DeviceAgentHealth, 'agentAvailable' | 'reachable' | 'error'>,
): StatusDotState {
  return dotToStatusDotState(deviceState(device, health).dot)
}

/** Live ready/total count and issue flag for the sidebar Devices nav & Settings warning dot. */
export function countReadyDevices(
  devices: readonly Pick<Device, 'id' | 'kind' | 'status' | 'disconnectedAt' | 'accessLevel' | 'transport' | 'tunnelConnected'>[],
  healthById: Readonly<Record<string, Pick<DeviceAgentHealth, 'agentAvailable' | 'reachable' | 'error'> | undefined>>,
): { ready: number; total: number; hasIssues: boolean } {
  let ready = 0
  let hasIssues = false
  for (const device of devices) {
    const state = deviceStatusDotState(device, healthById[device.id])
    if (state === 'ready') ready += 1
    else if (state === 'offline' || state === 'waiting') hasIssues = true
  }
  return { ready, total: devices.length, hasIssues }
}

export type DeviceKindHint = Pick<Device, 'kind'> & { isHubLocal?: boolean }

/** True when a device represents the hub machine itself rather than a paired computer. */
export function isHubLocalDevice(device: DeviceKindHint): boolean {
  return typeof device.isHubLocal === 'boolean' ? device.isHubLocal : device.kind === 'local'
}

/** Plain-English origin label distinguishing the hub itself from paired computers. */
export function deviceKindLabel(device: DeviceKindHint): 'This hub' | 'Paired computer' {
  return isHubLocalDevice(device) ? 'This hub' : 'Paired computer'
}

export interface ComposerDeviceReadiness {
  state: StatusDotState
  label: string
  detail: string
  kindLabel: 'This hub' | 'Paired computer'
}

/**
 * Concise pre-send readiness summary shown by the composer's `<StatusDot>` +
 * `<Tooltip>` so users see connection or model readiness before hitting Send.
 */
export function composerDeviceReadiness(
  device: (Pick<Device, 'name' | 'kind' | 'status' | 'disconnectedAt' | 'accessLevel' | 'transport' | 'tunnelConnected'> & {
    isHubLocal?: boolean
  }) | null,
  health?: Pick<DeviceAgentHealth, 'agentAvailable' | 'reachable' | 'error'>,
  modelWarning?: string | null,
): ComposerDeviceReadiness {
  if (!device) {
    return {
      state: 'offline',
      label: 'No computer',
      detail: 'Choose a computer before sending a message.',
      kindLabel: 'Paired computer',
    }
  }
  const kindLabel = deviceKindLabel(device)
  const state = deviceState(device, health)
  const dot = dotToStatusDotState(state.dot)
  if (dot === 'ready' && modelWarning?.trim()) {
    return {
      state: 'waiting',
      label: 'Needs attention',
      detail: `${device.name} (${kindLabel}): ${modelWarning.trim()}`,
      kindLabel,
    }
  }
  if (dot === 'ready') {
    return {
      state: 'ready',
      label: 'Ready',
      detail: `${device.name} (${kindLabel}) is connected and ready.`,
      kindLabel,
    }
  }
  if (dot === 'offline') {
    return {
      state: 'offline',
      label: state.label,
      detail: `${device.name} (${kindLabel}) is offline. ${state.next}`,
      kindLabel,
    }
  }
  return {
    state: 'waiting',
    label: state.label,
    detail: state.next
      ? `${device.name} (${kindLabel}): ${state.next}`
      : `${device.name} (${kindLabel}) has not been checked yet.`,
    kindLabel,
  }
}
