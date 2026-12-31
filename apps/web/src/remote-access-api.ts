/**
 * Typed client for Zero-Client Remote Access (`GET/PUT /api/admin/remote-access`,
 * `POST /api/admin/remote-access/start`, `POST /api/admin/remote-access/stop`)
 * plus fresh device-health probing on connection resume.
 *
 * Uses `request()` from `./api.js` so CSRF headers, automatic CSRF retry,
 * `credentials: 'same-origin'`, and `ApiError` semantics match every other
 * hub API call verbatim.
 */
import type { DeviceAgentHealth } from '@morehelm/shared'
import { request } from './api.js'

export type RemoteAccessMode =
  | 'none'
  | 'cloudflare_named'
  | 'cloudflare_quick'
  | 'tailscale_funnel'

export type RemoteAccessRuntimeState = 'stopped' | 'starting' | 'connected' | 'error'

export type TailscaleHttpsStatus =
  | 'not_installed'
  | 'not_running'
  | 'not_logged_in'
  | 'https_disabled'
  | 'ready'

export interface RemoteAccessBinariesView {
  cloudflared: {
    installed: boolean
    hint: string
  }
  tailscale: {
    installed: boolean
    status: TailscaleHttpsStatus
    dnsName: string | null
    httpsOrigin: string | null
    summary: string
  }
}

export interface RemoteAccessStatus {
  mode: RemoteAccessMode
  enabled: boolean
  state: RemoteAccessRuntimeState
  configuredPublicUrl: string | null
  livePublicUrl: string | null
  hasCloudflareToken: boolean
  allowWithoutMfa: boolean
  mfaOrSsoReady: boolean
  binaries: RemoteAccessBinariesView
  lastError: string | null
  startedAt: string | null
  updatedAt: string | null
}

export interface RemoteAccessReauth {
  password?: string
  totpCode?: string
}

export interface RemoteAccessUpdatePayload extends RemoteAccessReauth {
  mode?: RemoteAccessMode
  publicUrl?: string | null
  enabled?: boolean
  allowWithoutMfa?: boolean
  /** Omit to keep existing saved token, pass a string to replace, or `null` to clear. */
  cloudflareToken?: string | null
}

/** `GET /api/admin/remote-access` — instance-admin remote ingress status and binary probes. */
export function getRemoteAccessStatus(): Promise<RemoteAccessStatus> {
  return request<RemoteAccessStatus>('/api/admin/remote-access')
}

/** `PUT /api/admin/remote-access` — save configuration (and apply/start if enabled). */
export function updateRemoteAccessConfig(
  payload: RemoteAccessUpdatePayload,
): Promise<RemoteAccessStatus> {
  return request<RemoteAccessStatus>('/api/admin/remote-access', {
    method: 'PUT',
    body: JSON.stringify(payload),
  })
}

/** `POST /api/admin/remote-access/start` — start the configured managed tunnel. */
export function startRemoteAccess(reauth: RemoteAccessReauth = {}): Promise<RemoteAccessStatus> {
  return request<RemoteAccessStatus>('/api/admin/remote-access/start', {
    method: 'POST',
    body: JSON.stringify(reauth),
  })
}

/** `POST /api/admin/remote-access/stop` — stop any running managed tunnel and disable auto-start. */
export function stopRemoteAccess(reauth: RemoteAccessReauth = {}): Promise<RemoteAccessStatus> {
  return request<RemoteAccessStatus>('/api/admin/remote-access/stop', {
    method: 'POST',
    body: JSON.stringify(reauth),
  })
}

/** `GET /api/devices/:deviceId/health?fresh=1` — bypass server probe cache right after sleep/wake recovery. */
export function getFreshDeviceHealth(
  deviceId: string,
  signal?: AbortSignal,
): Promise<DeviceAgentHealth> {
  return request<DeviceAgentHealth>(
    `/api/devices/${encodeURIComponent(deviceId)}/health?fresh=1`,
    { signal },
  )
}
