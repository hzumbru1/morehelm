import type { Device, DeviceAgentHealth } from '@morehelm/shared'

export interface DeviceState {
  /** Class of the status dot. */
  dot: 'online' | 'offline' | 'unknown'
  label: string
  /** What is wrong, if anything, and what to do next. Reads after "<name> is offline." too. */
  next: string
  /** The app's own action for it, when there is one. */
  action?: 'chat' | 'token' | 'models'
}

const RERUN = 'Run the setup command on it again.'

/** What the hub's raw error text means, in plain words. Null when it is not one we know. */
function agentProblem(error: string): Pick<DeviceState, 'next' | 'action'> | null {
  if (/rejected the device token/i.test(error)) {
    return { next: 'It is online, but its token was refused. Edit it in Devices and paste the new token.', action: 'token' }
  }
  if (/not installed/i.test(error)) return { next: `It is online, but the agent is not installed. ${RERUN}` }
  if (/no models are available/i.test(error)) {
    return { next: 'It is online, but it has no AI models yet. Sign in to a provider on it, or share models in Settings.', action: 'models' }
  }
  if (/does not support agent discovery/i.test(error)) return { next: `It is online, but its software is too old. ${RERUN}` }
  return null
}

/**
 * The one state shown for a computer. `health` is absent while the check runs,
 * when it failed, and for computers this person may not check; then the status
 * the hub last saved is all there is.
 */
export function deviceState(
  device: Pick<Device, 'kind' | 'status' | 'disconnectedAt'>,
  health?: Pick<DeviceAgentHealth, 'agentAvailable' | 'reachable' | 'error'>,
): DeviceState {
  if (device.disconnectedAt) {
    return { dot: 'offline', label: 'Disconnected', next: 'MoreHelm does not use it until its owner reconnects it.' }
  }
  const ready: DeviceState = { dot: 'online', label: 'Ready', next: 'You can start a chat on it.', action: 'chat' }
  if (health?.agentAvailable) return ready
  // The hub counts a refused token as unreachable, so the reason comes first.
  const problem = health && agentProblem(health.error ?? '')
  if (problem) return { dot: 'unknown', label: 'Needs attention', ...problem }
  if (health ? !(health.reachable ?? device.status !== 'offline') : device.status === 'offline') {
    return { dot: 'offline', label: 'Offline', next: 'Turn it on and check that it is connected to the network.' }
  }
  if (health) {
    return { dot: 'unknown', label: 'Needs attention', next: 'It is online, but the agent could not start. Details in Devices shows why.' }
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
  device: Pick<Device, 'name' | 'kind'>,
  listed: {
    providers: readonly {
      id: string
      available: boolean
      error?: string
      models: readonly unknown[]
    }[]
    error?: string
  } | null,
): { text: string; fix: 'device' | 'models' } | null {
  if (!listed) return null
  const agent = listed.providers.find((provider) => provider.id === 'opencode')
  const reason = listed.error ?? (agent?.available === false ? (agent.error ?? 'OpenCode is not available') : null)
  if (reason) {
    // A paired computer that fails the listing itself did not answer; the hub's own always does.
    const reachable = !listed.error || device.kind === 'local'
    const state = deviceState({ kind: device.kind, status: 'unknown' }, { agentAvailable: false, reachable, error: reason })
    return {
      text: state.dot === 'offline' ? `${device.name} is offline. ${state.next}` : `${device.name} needs attention. ${state.next}`,
      fix: state.action === 'models' ? 'models' : 'device',
    }
  }
  if (listed.providers.some((provider) => provider.models.length > 0)) return null
  return {
    text: `${device.name} has no models yet. Sign in to a provider on it, or share models from another computer in Settings.`,
    fix: 'models',
  }
}

/** Whether only the computer running the hub can open this address. */
export function onlyThisComputer(url: string): boolean {
  return /^(https?:\/\/)?(localhost|[^/:]+\.localhost|127(\.\d+){3}|\[::1\])(:\d+)?(\/|$)/i.test(url.trim())
}
