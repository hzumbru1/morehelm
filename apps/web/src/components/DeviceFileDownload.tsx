import { useState } from 'react'
import { downloadDeviceFile } from '../device-file-download.js'
import { Banner, Button } from '../ui/index.js'

/** A download button that shows why a download failed. Key it by path so the message resets. */
export function DeviceFileDownload({
  deviceId,
  path,
  label = 'Download',
  primary = false,
}: {
  deviceId: string
  path: string
  label?: string
  primary?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return (
    <>
      <Button
        variant={primary ? 'primary' : 'ghost'}
        size={primary ? 'md' : 'sm'}
        disabled={busy}
        onClick={() => {
          setBusy(true)
          setError('')
          downloadDeviceFile(deviceId, path)
            .catch((err: unknown) => setError(err instanceof Error ? err.message : 'download failed'))
            .finally(() => setBusy(false))
        }}
      >
        {busy ? 'Downloading…' : label}
      </Button>
      {error ? <Banner tone="danger">{error}</Banner> : null}
    </>
  )
}
