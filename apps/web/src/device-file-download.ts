/** Saving a file from a paired device to this computer. No imports, so tests can load it. */

export function deviceFileDownloadUrl(deviceId: string, path: string): string {
  return `/api/devices/${encodeURIComponent(deviceId)}/files/download?path=${encodeURIComponent(path)}`
}

/** Extract a clean display filename from a POSIX or Windows file path. */
export function fileNameFromPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/g, '')
  const base = normalized.split('/').pop() ?? ''
  return base || 'download'
}

/** True when a `/files/content` text-preview error indicates a binary file that should be downloaded instead. */
export function isBinaryFilePreviewError(message: string): boolean {
  const lower = message.toLowerCase()
  return (
    lower.includes('unsupported binary file') ||
    lower.includes('binary file type') ||
    lower.includes('application/octet-stream') ||
    lower.includes('cannot preview binary')
  )
}

/** The file's bytes, or an error carrying the hub's message. */
export async function fetchDeviceFile(url: string, fetchImpl: typeof fetch = fetch): Promise<Blob> {
  const response = await fetchImpl(url, { credentials: 'same-origin' })
  if (response.ok) return response.blob()
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null
  throw new Error(typeof body?.error === 'string' ? body.error : `download failed (${response.status})`)
}

export async function downloadDeviceFile(deviceId: string, filePath: string): Promise<void> {
  const blob = await fetchDeviceFile(deviceFileDownloadUrl(deviceId, filePath))
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileNameFromPath(filePath)
  document.body.appendChild(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}
