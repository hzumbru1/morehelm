/** Client helpers for uploading, creating folders, renaming, deleting, and filtering device files. */
import { request } from './api.js'
import type { DeviceFileEntry } from './api.js'

/** Must match the server's `MAX_DEVICE_FILE_UPLOAD_BYTES` (10 MiB). */
export const MAX_DEVICE_FILE_UPLOAD_BYTES = 10 * 1024 * 1024

/** Encode an ArrayBuffer to base64 in chunks so multi-megabyte files never overflow the call stack. */
export function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  const chunkSize = 0x8000
  const parts: string[] = []
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length))
    parts.push(String.fromCharCode(...slice))
  }
  return btoa(parts.join(''))
}

/** Case-insensitive substring filter for a directory listing. */
export function filterDeviceEntries(
  entries: readonly DeviceFileEntry[],
  query: string,
): DeviceFileEntry[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...entries]
  return entries.filter((entry) => entry.name.toLowerCase().includes(needle))
}

/** `POST /api/devices/:id/files/upload` — upload a bounded file into `directory`. */
export async function uploadDeviceFile(
  deviceId: string,
  directory: string,
  file: File,
): Promise<{ path: string; bytes: number }> {
  if (file.size > MAX_DEVICE_FILE_UPLOAD_BYTES) {
    const limitMb = Math.floor(MAX_DEVICE_FILE_UPLOAD_BYTES / (1024 * 1024))
    throw new Error(`"${file.name}" exceeds the ${limitMb} MiB upload limit.`)
  }
  const buffer = await file.arrayBuffer()
  const contentBase64 = arrayBufferToBase64(buffer)
  return request<{ path: string; bytes: number }>(
    `/api/devices/${encodeURIComponent(deviceId)}/files/upload`,
    {
      method: 'POST',
      body: JSON.stringify({
        directory,
        filename: file.name,
        contentBase64,
      }),
    },
  )
}

/** `POST /api/devices/:id/files/mkdir` — create a new folder inside `directory`. */
export function createDeviceFolder(
  deviceId: string,
  directory: string,
  name: string,
): Promise<{ path: string }> {
  return request<{ path: string }>(
    `/api/devices/${encodeURIComponent(deviceId)}/files/mkdir`,
    {
      method: 'POST',
      body: JSON.stringify({ directory, name }),
    },
  )
}

/** `POST /api/devices/:id/files/rename` — rename an item within its parent directory. */
export function renameDeviceItem(
  deviceId: string,
  path: string,
  newName: string,
): Promise<{ path: string }> {
  return request<{ path: string }>(
    `/api/devices/${encodeURIComponent(deviceId)}/files/rename`,
    {
      method: 'POST',
      body: JSON.stringify({ path, newName }),
    },
  )
}

/** `DELETE /api/devices/:id/files?path=...` — delete a file or (recursively) a folder. */
export function deleteDeviceItem(
  deviceId: string,
  path: string,
  recursive = false,
): Promise<{ deleted: boolean; path: string }> {
  const params = new URLSearchParams({ path })
  if (recursive) params.set('recursive', '1')
  return request<{ deleted: boolean; path: string }>(
    `/api/devices/${encodeURIComponent(deviceId)}/files?${params.toString()}`,
    { method: 'DELETE' },
  )
}
