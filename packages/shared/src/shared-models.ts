import type { LocalProviderKind, SharedModelVisibility } from './index.js'

/** Fixed loopback port allowlist for device-bound org-shared model endpoints. */
export const SHARED_MODEL_SOURCE_PORTS = [8080, 8888, 11434, 1234, 8000] as const
export type SharedModelSourcePort = (typeof SHARED_MODEL_SOURCE_PORTS)[number]

/** Check whether a value is one of the allowed source-device loopback model ports. */
export function isAllowedSharedModelSourcePort(value: unknown): value is SharedModelSourcePort {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    (SHARED_MODEL_SOURCE_PORTS as readonly number[]).includes(value)
  )
}

/** Hosting-device metadata for a device-bound workspace-shared model endpoint. */
export interface SharedModelSourceDevice {
  deviceId: string
  /** Display name of the hosting computer (e.g. "Workstation-01"), or null if removed. */
  deviceName: string | null
  port: SharedModelSourcePort
  transport: 'tunnel' | 'direct'
  /** Live reachability: connected tunnel (or direct) and not severed by its owner. */
  online: boolean
  /** True when the hosting computer was severed by its owner or removed. */
  disconnected: boolean
}

/** Request body for `PUT /api/shared-models/:slug`. */
export interface SaveSharedModelInput {
  name: string
  kind: LocalProviderKind
  baseUrl?: string
  models: string[]
  apiKey?: string | null
  visibility: SharedModelVisibility
  allowedGroupIds?: string[]
  enabled?: boolean
  /** Optional paired device ID that hosts this model server (must be owned by caller). */
  sourceDeviceId?: string | null
  /** Loopback port on `sourceDeviceId` (must be in `SHARED_MODEL_SOURCE_PORTS`). */
  sourcePort?: SharedModelSourcePort | number | null
}
