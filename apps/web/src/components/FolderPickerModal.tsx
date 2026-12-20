import { useEffect, useState } from 'react'
import { errorMessage, listDeviceDirs, type DeviceDirsResponse } from '../api.js'
import { Banner, Button, Dialog, ListRow } from '../ui/index.js'

interface FolderPickerModalProps {
  deviceId: string
  initialPath?: string
  onSelect: (path: string) => void
  onClose: () => void
}

function FolderGlyph() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3 7a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z" />
    </svg>
  )
}

/**
 * Interactive directory browser modal for choosing a conversation's working
 * directory on a local or open-terminal device.
 */
export function FolderPickerModal({
  deviceId,
  initialPath,
  onSelect,
  onClose,
}: FolderPickerModalProps) {
  const [listing, setListing] = useState<DeviceDirsResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  async function loadDir(path?: string) {
    setLoading(true)
    setError('')
    try {
      const result = await listDeviceDirs(deviceId, path)
      setListing(result)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void loadDir(initialPath || undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceId])

  return (
    <Dialog
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose()
      }}
      title="Choose working directory"
      ariaLabel="Choose working directory"
      size="md"
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!listing || loading}
            onClick={() => {
              if (listing) onSelect(listing.path)
            }}
          >
            Select this folder
          </Button>
        </>
      }
    >
      <div className="folder-picker-body">
        <div className="folder-picker-path">
          {listing?.path ?? (loading ? 'Loading…' : 'Unavailable')}
        </div>

        {error ? (
          <Banner tone="danger" role="alert">
            {error}
          </Banner>
        ) : null}

        <div className="folder-picker-list">
          {listing?.parent ? (
            <ListRow disabled={loading} onClick={() => void loadDir(listing.parent!)}>
              <span className="folder-picker-row-name">↑ .. (parent folder)</span>
            </ListRow>
          ) : null}
          {loading ? (
            <p className="muted small folder-picker-status">Loading folders…</p>
          ) : listing && listing.directories.length === 0 ? (
            <p className="muted small folder-picker-status">No subdirectories here.</p>
          ) : (
            (listing?.directories ?? []).map((dir) => (
              <ListRow key={dir.path} onClick={() => void loadDir(dir.path)}>
                <span className="folder-picker-row-name">
                  <FolderGlyph />
                  <span>{dir.name}</span>
                </span>
              </ListRow>
            ))
          )}
        </div>
      </div>
    </Dialog>
  )
}
