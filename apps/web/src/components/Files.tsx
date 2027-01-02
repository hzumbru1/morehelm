import { useEffect, useState } from 'react'
import type { CSSProperties, FormEvent, ReactNode } from 'react'
import type { Device } from '@morehelm/shared'
import { ApiError, errorMessage, listDeviceFiles, readDeviceFile, settleWithin } from '../api.js'
import type { DeviceFileContent, DeviceFileEntry } from '../api.js'
import { FileView } from './FileView.js'
import { fileNameFromPath, isBinaryFilePreviewError, triggerDeviceFileDownload } from '../device-file-download.js'
import { Banner, Button, EmptyState, ResizeHandle, Tag, useResizablePane } from '../ui/index.js'

/** How long the pane waits for a listing before offering a retry. */
const LISTING_TIMEOUT_MS = 30_000

interface FilesPanelProps {
  device: Device
  /** Tab buttons rendered by the shell at the start of the pane header. */
  tabs?: ReactNode
  onClose: () => void
}

/**
 * Files browser for an `open-terminal` device.
 *
 * Lists the selected directory via `GET /api/devices/:id/files?path=` and shows
 * a text file via `GET /api/devices/:id/files/content?path=`. Errors from the
 * server (unknown/foreign device, not open-terminal, upstream failure, too
 * large) are surfaced in the pane instead of breaking it.
 */
export function FilesPanel({ device, tabs, onClose }: FilesPanelProps) {
  const [currentPath, setCurrentPath] = useState('/')
  const [pathInput, setPathInput] = useState('/')
  const [entries, setEntries] = useState<DeviceFileEntry[]>([])
  const [listingLoading, setListingLoading] = useState(false)
  const [listingError, setListingError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)

  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [file, setFile] = useState<DeviceFileContent | null>(null)
  const [fileLoading, setFileLoading] = useState(false)
  const [fileError, setFileError] = useState('')
  const [fileReloadKey, setFileReloadKey] = useState(0)
  const listPane = useResizablePane({
    storageKey: 'morehelm-pane-files',
    defaultWidth: 260,
    minWidth: 180,
    maxWidth: 520,
    direction: 'left',
    maxViewportRatio: 0.55,
  })

  // Start at the root whenever the pane is pointed at a different device.
  useEffect(() => {
    setCurrentPath('/')
    setPathInput('/')
    setEntries([])
    setListingError('')
    setSelectedPath(null)
    setFile(null)
    setFileError('')
  }, [device.id])

  // Load the directory listing (and on explicit refresh).
  useEffect(() => {
    let cancelled = false
    setListingLoading(true)
    setListingError('')
    // Omit `path` at the root: the server defaults the listing to the remote home.
    // The deadline matters because Refresh is disabled while a load is in
    // flight: a fetch that never settles (a suspended page, a wedged
    // connection) would otherwise leave the pane stuck on the loading state
    // forever with no way to retry.
    settleWithin(
      listDeviceFiles(device.id, currentPath === '/' ? undefined : currentPath),
      LISTING_TIMEOUT_MS,
      'The device did not answer in time. Check the device connection, then use Refresh to retry.',
    )
      .then((listing) => {
        if (cancelled) return
        setEntries(sortEntries(listing.entries))
        // Trust the server's canonical path for the input, but keep the listing
        // keyed on `currentPath` so a normalized reply cannot cause a fetch loop.
        setPathInput(listing.path)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setEntries([])
        setListingError(filesErrorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setListingLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [device.id, currentPath, reloadKey])

  // Load the selected file's text.
  useEffect(() => {
    if (!selectedPath) {
      setFile(null)
      setFileError('')
      return
    }
    let cancelled = false
    setFileLoading(true)
    setFileError('')
    setFile(null)
    readDeviceFile(device.id, selectedPath)
      .then((content) => {
        if (!cancelled) setFile(content)
      })
      .catch((err: unknown) => {
        if (!cancelled) setFileError(filesErrorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setFileLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [device.id, selectedPath, fileReloadKey])

  function navigate(path: string) {
    const normalized = normalizePath(path)
    setCurrentPath(normalized)
    setPathInput(normalized)
    setSelectedPath(null)
    setFile(null)
    setFileError('')
  }

  function handlePathSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    navigate(pathInput)
  }

  function handleRefresh() {
    setReloadKey((key) => key + 1)
    if (selectedPath) setFileReloadKey((key) => key + 1)
  }

  function handleEntry(entry: DeviceFileEntry) {
    if (entry.type === 'directory') {
      navigate(entry.path)
      return
    }
    setSelectedPath(entry.path)
    setFile(null)
    setFileError('')
  }

  const atRoot = currentPath === '/'

  return (
    <div className="drawer files-drawer">
      <div className="drawer-header">
        {tabs}
        <strong>Files</strong>
        <span className="muted small">{device.name}</span>
        <span className="spacer" />
        <button type="button" className="ghost" onClick={handleRefresh} disabled={listingLoading}>
          Refresh
        </button>
        <button type="button" className="ghost" onClick={onClose}>
          Close
        </button>
      </div>

      <div className="files-toolbar">
        <button
          type="button"
          className="ghost"
          aria-label="Parent directory"
          title="Parent directory"
          disabled={atRoot}
          onClick={() => navigate(parentPath(currentPath))}
        >
          ↑
        </button>
        <form className="path-form" onSubmit={handlePathSubmit}>
          <input
            aria-label="Directory path"
            className="path-input"
            value={pathInput}
            spellCheck={false}
            autoComplete="off"
            placeholder="/"
            onChange={(event) => setPathInput(event.target.value)}
          />
          <button type="submit" className="ghost" disabled={listingLoading}>
            Go
          </button>
        </form>
      </div>

      <div
        className="files-body"
        style={{ '--files-list-width': `${listPane.width}px` } as CSSProperties}
      >
        <div className="file-list" role="listbox" aria-label="Files">
          {listingError ? <Banner tone="danger">{listingError}</Banner> : null}
          {!listingError && listingLoading && entries.length === 0 ? (
            <p className="empty-hint">Loading…</p>
          ) : null}
          {!listingError && !listingLoading && entries.length === 0 ? (
            <EmptyState title="Empty directory" className="compact-empty" />
          ) : null}
          {entries.map((entry) => {
            const entryClass = [
              'file-entry',
              entry.type === 'directory' ? 'directory' : 'file',
              entry.path === selectedPath ? 'selected' : '',
            ]
              .filter(Boolean)
              .join(' ')
            return (
              <button
                key={entry.path}
                type="button"
                role="option"
                aria-selected={entry.path === selectedPath}
                className={entryClass}
                title={entry.path}
                onClick={() => handleEntry(entry)}
              >
                <span className="file-icon" aria-hidden="true">
                  {entry.type === 'directory' ? '▸' : '·'}
                </span>
                <span className="file-name">{entry.name}</span>
                <span className="file-size">
                  {entry.type === 'directory' ? 'dir' : entry.size !== undefined ? formatSize(entry.size) : ''}
                </span>
              </button>
            )
          })}
        </div>
        <ResizeHandle label="Resize file list" handleProps={listPane.handleProps} />

        <div className="file-preview" aria-live="polite">
          {selectedPath ? (
            <>
              <div className="file-preview-path">
                <span className="file-path" title={selectedPath}>
                  {selectedPath}
                </span>
                {file?.truncated ? <Tag tone="warn">truncated</Tag> : null}
                <span className="spacer" />
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => triggerDeviceFileDownload(device.id, selectedPath)}
                >
                  Download
                </Button>
              </div>
              {fileError && isBinaryFilePreviewError(fileError) ? (
                <EmptyState
                  title="Binary file"
                  description="Preview isn't available for this file type, but you can download it directly to this computer."
                  action={
                    <Button
                      variant="primary"
                      onClick={() => triggerDeviceFileDownload(device.id, selectedPath)}
                    >
                      Download {fileNameFromPath(selectedPath)}
                    </Button>
                  }
                  className="compact-empty"
                />
              ) : fileError ? (
                <Banner tone="danger">{fileError}</Banner>
              ) : null}
              {!fileError && fileLoading ? <p className="empty-hint">Loading…</p> : null}
              {!fileError && !fileLoading && file ? (
                <FileView key={file.path} deviceId={device.id} file={file} onSaved={setFile} onReload={() => setFileReloadKey((key) => key + 1)} />
              ) : null}
            </>
          ) : (
            <EmptyState
              title="No file selected"
              description="Select a file to view its text."
              className="compact-empty"
            />
          )}
        </div>
      </div>
    </div>
  )
}

function sortEntries(entries: DeviceFileEntry[]): DeviceFileEntry[] {
  return [...entries].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  })
}

function normalizePath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, '/')
  if (!trimmed) return '/'
  let path = trimmed.startsWith('/') || trimmed.startsWith('~') ? trimmed : `/${trimmed}`
  path = path.replace(/\/{2,}/g, '/')
  if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)
  return path
}

function parentPath(path: string): string {
  if (path === '/' || path.length === 0) return '/'
  const index = path.lastIndexOf('/')
  return index <= 0 ? '/' : path.slice(0, index)
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Show the server's error text plus a hint for the common remote failures. */
function filesErrorMessage(err: unknown): string {
  const message = errorMessage(err)
  if (err instanceof ApiError) {
    if (err.status === 502) {
      return `${message} — the Open Terminal device did not answer; check its base URL and token.`
    }
    if (err.status === 400 && /open-terminal/i.test(message)) {
      return `${message} — files are only available for open-terminal devices.`
    }
    if (err.status === 404) {
      return `${message} — the device or path was not found.`
    }
  }
  return message
}
