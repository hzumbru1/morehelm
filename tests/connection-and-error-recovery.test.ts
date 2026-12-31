import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  CONNECTION_RESUMED_EVENT,
  HEALTH_CHECK_TIMEOUT_MS,
  HEALTH_CHECK_URL,
  HIDDEN_RETURN_THRESHOLD_MS,
  WAKE_GAP_THRESHOLD_MS,
  WALL_CLOCK_TICK_MS,
  computeReconnectBackoffMs,
  detectWallClockWakeGap,
  dispatchConnectionResumed,
  nextRecoveryStateFromProbe,
  onConnectionResumed,
  probeHubHealth,
  shouldResumeAfterHidden,
} from '../apps/web/src/connection-recovery.ts'
import { classifyActionableError } from '../apps/web/src/error-recovery.ts'
import {
  composerDeviceReadiness,
  deviceKindLabel,
  isHubLocalDevice,
} from '../apps/web/src/device-state.ts'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function readWeb(relPath: string): string {
  return readFileSync(resolve(REPO_ROOT, 'apps/web/src', relPath), 'utf8')
}

/* ------------------------------------------------------------------------- */
/* Connection recovery pure engine                                           */
/* ------------------------------------------------------------------------- */

test('connection-recovery exports canonical wake, visibility, timeout, and event constants', () => {
  assert.equal(WALL_CLOCK_TICK_MS, 5_000)
  assert.equal(WAKE_GAP_THRESHOLD_MS, 15_000)
  assert.equal(HIDDEN_RETURN_THRESHOLD_MS, 10_000)
  assert.equal(HEALTH_CHECK_URL, '/api/health')
  assert.equal(HEALTH_CHECK_TIMEOUT_MS, 2_500)
  assert.equal(CONNECTION_RESUMED_EVENT, 'morehelm:connection-resumed')
})

test('detectWallClockWakeGap flags elapsed gaps > 15s on a 5s monotonic tick', () => {
  assert.equal(detectWallClockWakeGap(10_000, 15_000), false)
  assert.equal(detectWallClockWakeGap(10_000, 25_000), false)
  assert.equal(detectWallClockWakeGap(10_000, 25_001), true)
  assert.equal(detectWallClockWakeGap(10_000, 120_000), true)
  // Clock skew backwards must never trigger a spurious wake event.
  assert.equal(detectWallClockWakeGap(20_000, 19_000), false)
})

test('shouldResumeAfterHidden triggers only after > 10s hidden', () => {
  assert.equal(shouldResumeAfterHidden(null, 20_000), false)
  assert.equal(shouldResumeAfterHidden(10_000, 19_999), false)
  assert.equal(shouldResumeAfterHidden(10_000, 20_000), false)
  assert.equal(shouldResumeAfterHidden(10_000, 20_001), true)
})

test('computeReconnectBackoffMs follows 1s -> 2s -> 4s -> 8s -> 15s cap with jitter', () => {
  // Midpoint random (0.5) yields exact canonical schedule.
  assert.equal(computeReconnectBackoffMs(0, () => 0.5), 1_000)
  assert.equal(computeReconnectBackoffMs(1, () => 0.5), 2_000)
  assert.equal(computeReconnectBackoffMs(2, () => 0.5), 4_000)
  assert.equal(computeReconnectBackoffMs(3, () => 0.5), 8_000)
  assert.equal(computeReconnectBackoffMs(4, () => 0.5), 15_000)
  assert.equal(computeReconnectBackoffMs(9, () => 0.5), 15_000)

  // Jitter spreads delays around base while never exceeding the 15s cap.
  const low = computeReconnectBackoffMs(2, () => 0)
  const high = computeReconnectBackoffMs(2, () => 1)
  assert.ok(low < 4_000 && low >= 3_000, `expected jittered low in [3000, 4000), got ${low}`)
  assert.ok(high > 4_000 && high <= 5_000, `expected jittered high in (4000, 5000], got ${high}`)
  assert.ok(computeReconnectBackoffMs(10, () => 1) <= 15_000, 'capped backoff must never exceed 15s')
})

test('probeHubHealth returns structured ok / auth_required / unreachable results and stops retrying on 401/403', async () => {
  let seenUrl = ''
  const ok = await probeHubHealth({
    fetchFn: (async (input: RequestInfo | URL) => {
      seenUrl = String(input)
      return new Response('{"ok":true}', { status: 200 })
    }) as typeof fetch,
  })
  assert.equal(ok, 'ok')
  assert.equal(seenUrl, '/api/health')

  const unauthorized = await probeHubHealth({
    fetchFn: (async () => new Response('unauthorized', { status: 401 })) as typeof fetch,
  })
  assert.equal(unauthorized, 'auth_required')

  const forbidden = await probeHubHealth({
    fetchFn: (async () => new Response('forbidden', { status: 403 })) as typeof fetch,
  })
  assert.equal(forbidden, 'auth_required')

  const badStatus = await probeHubHealth({
    fetchFn: (async () => new Response('down', { status: 503 })) as typeof fetch,
  })
  assert.equal(badStatus, 'unreachable')

  const networkError = await probeHubHealth({
    fetchFn: (async () => {
      throw new TypeError('fetch failed')
    }) as typeof fetch,
  })
  assert.equal(networkError, 'unreachable')

  const timedOut = await probeHubHealth({
    timeoutMs: 30,
    fetchFn: ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'))
        })
      })) as typeof fetch,
  })
  assert.equal(timedOut, 'unreachable')

  // State machine must stop automatic backoff loops on auth_required (401/403).
  assert.deepEqual(nextRecoveryStateFromProbe('ok', 3, false), {
    status: 'connected',
    nextAttempt: 0,
    shouldRetry: false,
  })
  assert.deepEqual(nextRecoveryStateFromProbe('auth_required', 2, false), {
    status: 'auth_required',
    nextAttempt: 0,
    shouldRetry: false,
  })
  assert.deepEqual(nextRecoveryStateFromProbe('unreachable', 0, false), {
    status: 'reconnecting',
    nextAttempt: 1,
    shouldRetry: true,
  })
  assert.deepEqual(nextRecoveryStateFromProbe('unreachable', 1, true), {
    status: 'offline',
    nextAttempt: 2,
    shouldRetry: true,
  })
})

test('dispatchConnectionResumed and onConnectionResumed deliver typed events and clean up', () => {
  const bus = new EventTarget()
  const received: Array<{ reason: string; timestamp: number }> = []
  const off = onConnectionResumed((detail) => received.push(detail), bus)

  dispatchConnectionResumed('wake', bus)
  dispatchConnectionResumed('online', bus)
  off()
  dispatchConnectionResumed('focus', bus)

  assert.equal(received.length, 2)
  assert.equal(received[0]?.reason, 'wake')
  assert.equal(received[1]?.reason, 'online')
  assert.ok(typeof received[0]?.timestamp === 'number' && received[0].timestamp > 0)
})

/* ------------------------------------------------------------------------- */
/* Actionable plain-English error classifier                                 */
/* ------------------------------------------------------------------------- */

test('classifyActionableError maps bare Internal error and CLI auth failures to Open Subscriptions + Retry', () => {
  const bare = classifyActionableError('Internal error', { deviceName: 'Workstation' })
  assert.match(bare.title, /Claude \(or Codex\/Gemini\) returned an error or isn't signed in on Workstation/i)
  assert.equal(bare.primaryAction?.kind, 'open_subscriptions')
  assert.equal(bare.primaryAction?.label, 'Open Subscriptions')
  assert.equal(bare.secondaryAction?.kind, 'retry')
  assert.equal(bare.secondaryAction?.label, 'Retry')
  assert.equal(bare.technicalDetails, 'Internal error')

  const codexAuth = classifyActionableError(
    'CLI exited with code 1: OAuth token expired — run `codex login` to sign in again',
    { deviceName: 'Studio', harness: 'codex' },
  )
  assert.match(codexAuth.title, /Codex returned an error or isn't signed in on Studio/i)
  assert.equal(codexAuth.primaryAction?.kind, 'open_subscriptions')
  assert.equal(codexAuth.secondaryAction?.kind, 'retry')
  assert.match(codexAuth.technicalDetails, /codex login/i)

  const geminiAuth = classifyActionableError('401 Unauthorized: Gemini credentials invalid', {
    deviceName: 'Lab Mac',
    harness: 'gemini',
  })
  assert.match(geminiAuth.title, /Gemini returned an error or isn't signed in on Lab Mac/i)
  assert.equal(geminiAuth.primaryAction?.kind, 'open_subscriptions')
})

test('classifyActionableError maps Unsloth/Ollama/LM Studio unloaded models to Retry + Check Models', () => {
  for (const sample of [
    'Upstream HTTP 400: {"error":{"code":"model_not_loaded","message":"No models loaded"}}',
    'LM Studio model was ejected from memory (HTTP 502 Bad Gateway)',
    'Ollama returned 400: model not loaded on this computer',
    'Unsloth endpoint returned 502 Bad Gateway',
  ]) {
    const classified = classifyActionableError(sample, {
      deviceName: 'GPU Box',
      model: 'local/llama-3',
    })
    assert.equal(classified.title, "This local model isn't loaded right now.")
    assert.equal(classified.primaryAction?.kind, 'retry')
    assert.equal(classified.primaryAction?.label, 'Retry')
    assert.equal(classified.secondaryAction?.kind, 'open_models')
    assert.equal(classified.secondaryAction?.label, 'Check Models')
    assert.equal(classified.technicalDetails, sample)
  }
})

test('classifyActionableError maps unreachable remote devices and PUBLIC_URL loopback errors cleanly', () => {
  const unreachable = classifyActionableError(
    'open-terminal is unreachable: connect ECONNREFUSED 100.64.0.1:8000',
    { deviceName: 'Office PC' },
  )
  assert.match(unreachable.title, /Office PC/)
  assert.doesNotMatch(unreachable.title, /ECONNREFUSED|100\.64/)
  assert.doesNotMatch(unreachable.detail, /ECONNREFUSED|100\.64/)
  assert.equal(unreachable.primaryAction?.kind, 'retry')
  assert.equal(unreachable.secondaryAction?.kind, 'open_devices')
  assert.equal(unreachable.secondaryAction?.label, 'Check Computer')
  assert.match(unreachable.technicalDetails, /ECONNREFUSED/)

  const loopback = classifyActionableError(
    'PUBLIC_URL is set to http://127.0.0.1:3000 (loopback) and cannot be reached by remote devices',
  )
  assert.equal(loopback.primaryAction?.kind, 'open_remote_access')
  assert.equal(loopback.secondaryAction?.kind, 'retry')
})

test('classifyActionableError respects role permissions and omits admin-only buttons for non-admins', () => {
  const memberSub = classifyActionableError('Internal error', {
    deviceName: 'Workstation',
    canManageProviders: false,
  })
  assert.equal(memberSub.primaryAction?.kind, 'retry')
  assert.equal(memberSub.secondaryAction, undefined)
  assert.match(memberSub.detail, /ask a workspace admin/i)

  const memberModel = classifyActionableError('Ollama returned 400: model not loaded', {
    deviceName: 'GPU Box',
    model: 'local/llama-3',
    canManageProviders: false,
  })
  assert.equal(memberModel.primaryAction?.kind, 'retry')
  assert.equal(memberModel.secondaryAction, undefined)
  assert.match(memberModel.detail, /ask a workspace admin/i)

  const nonInstanceRemote = classifyActionableError(
    'PUBLIC_URL is set to http://127.0.0.1:3000 (loopback) and cannot be reached by remote devices',
    { canManageRemoteAccess: false },
  )
  assert.equal(nonInstanceRemote.primaryAction?.kind, 'retry')
  assert.equal(nonInstanceRemote.secondaryAction, undefined)
  assert.match(nonInstanceRemote.detail, /ask a server admin/i)

  // Every user can still check their own devices.
  const memberDevice = classifyActionableError(
    'open-terminal is unreachable: connect ECONNREFUSED 100.64.0.1:8000',
    { deviceName: 'Office PC', canManageProviders: false, canManageRemoteAccess: false },
  )
  assert.equal(memberDevice.primaryAction?.kind, 'retry')
  assert.equal(memberDevice.secondaryAction?.kind, 'open_devices')
})

test('classifyActionableError keeps stack traces inside technicalDetails instead of dumping them into title', () => {
  const stackErr =
    'Unexpected upstream failure\n    at Socket.onError (/app/server/net.js:42:11)\n    at processTicksAndRejections'
  const classified = classifyActionableError(stackErr)
  assert.doesNotMatch(classified.title, /at Socket\.onError/)
  assert.doesNotMatch(classified.detail, /at Socket\.onError/)
  assert.equal(classified.technicalDetails, stackErr)
  assert.equal(classified.primaryAction?.kind, 'retry')
})

/* ------------------------------------------------------------------------- */
/* Device kind labels & pre-send readiness helpers                           */
/* ------------------------------------------------------------------------- */

test('device-state exposes plain-English "This hub" vs "Paired computer" labels and composer readiness', () => {
  const hubDevice = { id: 'd1', name: 'Main Hub', kind: 'local' as const, status: 'online' as const, isHubLocal: true }
  const pairedDevice = {
    id: 'd2',
    name: 'Laptop',
    kind: 'open-terminal' as const,
    status: 'online' as const,
    isHubLocal: false,
  }

  assert.equal(isHubLocalDevice(hubDevice), true)
  assert.equal(isHubLocalDevice(pairedDevice), false)
  assert.equal(deviceKindLabel(hubDevice), 'This hub')
  assert.equal(deviceKindLabel(pairedDevice), 'Paired computer')

  const ready = composerDeviceReadiness(hubDevice)
  assert.equal(ready.state, 'ready')
  assert.equal(ready.label, 'Ready')
  assert.match(ready.detail, /This hub/)

  const offline = composerDeviceReadiness(
    { ...pairedDevice, status: 'offline' },
    { agentAvailable: false, reachable: false, error: 'open-terminal is unreachable: ETIMEDOUT' },
  )
  assert.equal(offline.state, 'offline')
  assert.equal(offline.label, 'Offline')
  assert.match(offline.detail, /Paired computer/)
  assert.doesNotMatch(offline.detail, /ETIMEDOUT/)
})

/* ------------------------------------------------------------------------- */
/* Structural UI wiring guards                                               */
/* ------------------------------------------------------------------------- */

test('Chat.tsx wires classifyActionableError with role flags, listens to connection-resumed without duplicate heartbeat, and retries optimistic local-user-* cleanly', () => {
  const src = readWeb('components/Chat.tsx')
  assert.match(src, /classifyActionableError/, 'Chat.tsx must classify errors with classifyActionableError')
  assert.match(src, /Technical details/, 'Chat.tsx must offer collapsible Technical details disclosure')
  assert.match(
    src,
    /onConnectionResumed|CONNECTION_RESUMED_EVENT/,
    'Chat.tsx must listen for morehelm:connection-resumed to immediately re-attach runs',
  )
  assert.doesNotMatch(
    src,
    /\buseConnectionRecovery\b/,
    'Chat.tsx must NOT mount a duplicate useConnectionRecovery() heartbeat; App.tsx owns the single global hook',
  )
  assert.match(src, /composerDeviceReadiness/, 'Chat.tsx must pass pre-send readiness into ComposerControls')
  assert.match(
    src,
    /canManageProviders/,
    'Chat.tsx must accept and pass canManageProviders into classifyActionableError',
  )
  assert.match(
    src,
    /canManageRemoteAccess/,
    'Chat.tsx must accept and pass canManageRemoteAccess into classifyActionableError',
  )
  assert.match(
    src,
    /lastUser\.id\.startsWith\('local-user-'\)[\s\S]*?submitPromptText\(/,
    'Chat.tsx retry must re-submit optimistic local-user-* content directly instead of calling regenerateConversationMessage',
  )
  assert.match(
    src,
    /err instanceof ApiError && err\.status === 404[\s\S]*?submitPromptText\(/,
    'Chat.tsx retry must fall back to submitPromptText if regenerateConversationMessage returns 404',
  )
  assert.match(
    src,
    /status:\s*composerReadiness\.state/,
    'Chat.tsx must reflect composerReadiness.state on ComposerSetup computer selector dot',
  )
})

test('App.tsx owns the single useConnectionRecovery mount, renders auth_required reload banner, and passes role-aware recovery callbacks', () => {
  const src = readWeb('App.tsx')
  assert.match(src, /useConnectionRecovery\(/, 'App.tsx must mount the single global useConnectionRecovery hook')
  assert.match(
    src,
    /status === 'auth_required'/,
    'ConnectionRecoveryBanner must handle auth_required cleanly',
  )
  assert.match(
    src,
    /Your session needs to be refreshed\./,
    'ConnectionRecoveryBanner must show calm session-refresh copy on 401/403',
  )
  assert.match(
    src,
    /Reload to sign in/,
    'ConnectionRecoveryBanner must offer a 1-click Reload to sign in button on 401/403',
  )
  assert.match(
    src,
    /canManageProviders=\{canViewAudit\}/,
    'App.tsx must pass canManageProviders={canViewAudit} to Chat',
  )
  assert.match(
    src,
    /canManageRemoteAccess=\{session\.instanceAdmin === true\}/,
    'App.tsx must pass canManageRemoteAccess={session.instanceAdmin === true} to Chat',
  )
  assert.doesNotMatch(
    src,
    /onOpenSubscriptions=\{\(\) => openSettingsTab\(canViewAudit \? 'providers' : 'account'\)\}/,
    'App.tsx must not silently dump non-admins onto Account from Open Subscriptions',
  )
  assert.doesNotMatch(
    src,
    /onOpenModels=\{\(\) => openSettingsTab\(canViewAudit \? 'providers' : 'account'\)\}/,
    'App.tsx must not silently dump non-admins onto Account from Check Models',
  )
  assert.doesNotMatch(
    src,
    /onOpenRemoteAccess=\{\(\) =>\s*openSettingsTab\(session\.instanceAdmin === true \? 'remote' : 'account'\)/,
    'App.tsx must not silently dump non-instance-admins onto Account from Open Remote Access',
  )
})

test('ComposerControls.tsx renders a pre-send readiness StatusDot wrapped in Tooltip only when not ready', () => {
  const src = readWeb('components/ComposerControls.tsx')
  assert.match(src, /StatusDot/, 'ComposerControls.tsx must compose ui/StatusDot')
  assert.match(src, /Tooltip/, 'ComposerControls.tsx must wrap readiness indicator in ui/Tooltip')
  assert.match(src, /readiness\.state !== 'ready'/, 'ComposerControls.tsx must avoid a duplicate unlabelled green dot when Ready')
})

test('DesktopLive.tsx enforces an 8s connection stall timer with calm Windows service guidance, Use Screenshots instead, Retry, and connection-resumed auto-retry', () => {
  const src = readWeb('components/DesktopLive.tsx')
  assert.match(src, /FIRST_FRAME_TIMEOUT_MS\s*=\s*8_000/, 'DesktopLive.tsx must set the stall timer to 8_000 ms')
  assert.match(
    src,
    /Live desktop is taking too long to connect.*background services cannot capture the desktop screen/i,
    'DesktopLive.tsx must show calm Windows background-service stall copy',
  )
  assert.match(src, /Use Screenshots instead/, 'DesktopLive.tsx stall card must offer Use Screenshots instead CTA')
  assert.match(
    src,
    /onConnectionResumed|CONNECTION_RESUMED_EVENT/,
    'DesktopLive.tsx must auto-retry cleanly on morehelm:connection-resumed',
  )
})
