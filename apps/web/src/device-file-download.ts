import { deviceFileDownloadUrl } from './api.js'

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

/** Trigger a browser download for any workspace file on a paired `open-terminal` device. */
export function triggerDeviceFileDownload(deviceId: string, filePath: string): void {
  const a = document.createElement('a')
  a.href = deviceFileDownloadUrl(deviceId, filePath)
  a.download = fileNameFromPath(filePath)
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  a.remove()
}
