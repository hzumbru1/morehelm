/** Calls behind the code tools. */
import { request } from './api.js'

const device = (id: string) => `/api/devices/${encodeURIComponent(id)}`

export function saveDeviceFile(
  deviceId: string,
  input: { path: string; content: string; version: string },
): Promise<{ version: string }> {
  return request(`${device(deviceId)}/files/content`, { method: 'PUT', body: JSON.stringify(input) })
}
