import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeEvent, CSSProperties, FormEvent, ReactNode } from 'react'
import type { Device } from '@morehelm/shared'
import { ApiError, errorMessage, listDeviceFiles, readDeviceFile, settleWithin } from '../api.js'
import type { DeviceFileContent, DeviceFileEntry } from '../api.js'
import { FileView } from './FileView.js'
import { fileNameFromPath, isBinaryFilePreviewError } from '../device-file-download.js'
import { filterDeviceEntries, uploadDeviceFile } from '../device-file-ops.js'
import { DeviceFileDownload } from './DeviceFileDownload.js'
import { FilesActionDialogs, type FileDialogState } from './FilesActionDialogs.js'
import { Banner, Button, EmptyState, Icon, Input, ResizeHandle, Tag, useResizablePane } from '../ui/index.js'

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
 * a text file via `GET /api/devices/:id/files/content?path=`. Supports quick
 * filename filtering plus bounded upload, folder creation, rename, and delete.
 */
export function FilesPanel({ device, tabs, onClose }: FilesPanelProps) {
  const [currentPath, setCurrentPath] = useState('/')
  const [resolvedPath, setResolvedPath] = useState('/')
  const [pathInput, setPathInput] = useState('/')
  const [filterQuery, setFilterQuery] = useState('')
  const [entries, setEntries] = useState<DeviceFileEntry[]>([])
  const [listingLoading, setListingLoading] = useState(false)
  const [listingError, setListingError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)

  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [file, setFile] = useState<DeviceFileContent | null>(null)
  const [fileLoading, setFileLoading] = useState(false)
  const [fileError, setFileError] = useState('')
  const [fileReloadKey, setFileReloadKey] = useState(0)

  const [uploading, setUploading] = useState(false)
  const [opError, setOpError] = useState('')
  const [dialog, setDialog] = useState<FileDialogState>(null)
  const uploadInputRef = useRef<HTMLInputElement | null>(null)

  const listPane = useResizablePane({
    storageKey: 'morehelm-pane-files',
    defaultWidth: 260,
    minWidth: 180,
    maxWidth: 520,
    direction: 'left',
    maxViewportRatio: 0.55,
  })

  const readOnly = device.sandbox?.mode === 'read-only' || device.accessLevel === 'read'
  const filteredEntries = useMemo(
    () => filterDeviceEntries(entries, filterQuery),
    [entries, filterQuery],
  )

  // Start at the root whenever the pane is pointed at a different device.
  useEffect(() => {
    setCurrentPath('/')
    setResolvedPath('/')
    setPathInput('/')
    setFilterQuery('')
    setEntries([])
    setListingError('')
    setOpError('')
    setDialog(null)
    setSelectedPath(null)
    setFile(null)
    setFileError('')
  }, [device.id])

  // Load the directory listing (and on explicit refresh).
  useEffect(() => {
    let cancelled = false
    setListingLoading(true)
    setListingError('')
    settleWithin(
      listDeviceFiles(device.id, currentPath === '/' ? undefined : currentPath),
      LISTING_TIMEOUT_MS,
      'The device did not answer in time. Check the device connection, then use Refresh to retry.',
    )
      .then((listing) => {
        if (cancelled) return
        setEntries(sortEntries(listing.entries))
        setResolvedPath(listing.path)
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
    setFilterQuery('')
    setOpError('')
    setSelectedPath(null)
    setFile(null)
    setFileError('')
  }

  function handlePathSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    navigate(pathInput)
  }

  function handleRefresh() {
    setOpError('')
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

  async function handleFileUploadChange(event: ChangeEvent<HTMLInputElement>) {
    const chosen = event.target.files?.[0]
    event.target.value = ''
    if (!chosen) return
    setUploading(true)
    setOpError('')
    try {
      const uploaded = await uploadDeviceFile(device.id, resolvedPath || currentPath, chosen)
      setReloadKey((key) => key + 1)
      setSelectedPath(uploaded.path)
      setFileReloadKey((key) => key + 1)
    } catch (err: unknown) {
      setOpError(filesErrorMessage(err))
    } finally {
      setUploading(false)
    }
  }

  function handleRenamed(fromPath: string, toPath: string) {
    if (selectedPath === fromPath) {
      setSelectedPath(toPath)
      setFileReloadKey((key) => key + 1)
    }
    setReloadKey((key) => key + 1)
  }

  function handleDeleted(deletedPath: string) {
    if (
      selectedPath &&
      (selectedPath === deletedPath || selectedPath.startsWith(`${deletedPath.replace(/\/+$/, '')}/`))
    ) {
      setSelectedPath(null)
      setFile(null)
      setFileError('')
    }
    setReloadKey((key) => key + 1)
  }

  const atRoot = currentPath === '/'
  const activeDirectory = resolvedPath || currentPath
  const writeDisabledReason = readOnly ? 'Changes are disabled on read-only sandboxed devices' : undefined

  return (
    <div className="drawer files-drawer">
      <div className="drawer-header">
        {tabs}
        <strong>Files</strong>
        <span className="muted small">{device.name}</span>
        <span className="spacer" />
        <Button variant="ghost" size="sm" onClick={handleRefresh} disabled={listingLoading}>
          Refresh
        </Button>
        <Button variant="ghost" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>

      <div className="files-toolbar">
        <Button
          variant="ghost"
          size="sm"
          aria-label="Parent directory"
          title="Parent directory"
          disabled={atRoot}
          onClick={() => navigate(parentPath(currentPath))}
        >
          ↑
        </Button>
        <form className="path-form" onSubmit={handlePathSubmit}>
          <Input
            aria-label="Directory path"
            className="path-input"
            value={pathInput}
            spellCheck={false}
            autoComplete="off"
            placeholder="/"
            onChange={(event) => setPathInput(event.target.value)}
          />
          <Button type="submit" variant="ghost" size="sm" disabled={listingLoading}>
            Go
          </Button>
        </form>
        <div className="files-toolbar-actions">
          <input
            ref={uploadInputRef}
            type="file"
            className="sr-only"
            aria-label="Choose file to upload"
            onChange={handleFileUploadChange}
            disabled={readOnly || uploading}
          />
          <Button
            variant="secondary"
            size="sm"
            disabled={readOnly || uploading || listingLoading}
            title={writeDisabledReason ?? 'Upload a file into this directory'}
            onClick={() => uploadInputRef.current?.click()}
          >
            <Icon name="upload" size={14} />
            {uploading ? 'Uploading…' : 'Upload'}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={readOnly || listingLoading}
            title={writeDisabledReason ?? 'Create a new folder in this directory'}
            onClick={() => {
              setOpError('')
              setDialog({ kind: 'mkdir' })
            }}
          >
            <Icon name="folder" size={14} />
            New folder
          </Button>
        </div>
      </div>

      {opError ? (
        <div className="files-op-banner">
          <Banner tone="danger">{opError}</Banner>
        </div>
      ) : null}

      <div
        className="files-body"
        style={{ '--files-list-width': `${listPane.width}px` } as CSSProperties}
      >
        <div className="file-list" role="listbox" aria-label="Files">
          <div className="files-filter-bar">
            <Input
              aria-label="Filter files"
              className="files-filter-input"
              value={filterQuery}
              placeholder="Filter by name…"
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setFilterQuery(event.target.value)}
            />
            {filterQuery ? (
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                aria-label="Clear filter"
                title="Clear filter"
                onClick={() => setFilterQuery('')}
              >
                <Icon name="x" size={14} />
              </Button>
            ) : null}
          </div>
          {listingError ? <Banner tone="danger">{listingError}</Banner> : null}
          {!listingError && listingLoading && entries.length === 0 ? (
            <p className="empty-hint">Loading…</p>
          ) : null}
          {!listingError && !listingLoading && entries.length === 0 ? (
            <EmptyState title="Empty directory" className="compact-empty" />
          ) : null}
          {!listingError && !listingLoading && entries.length > 0 && filteredEntries.length === 0 ? (
            <EmptyState
              title="No matching items"
              description={`No items match "${filterQuery.trim()}".`}
              action={
                <Button variant="ghost" size="sm" onClick={() => setFilterQuery('')}>
                  Clear filter
                </Button>
              }
              className="compact-empty"
            />
          ) : null}
          {filteredEntries.map((entry) => {
            const isSelected = entry.path === selectedPath
            const entryClass = [
              'file-entry',
              entry.type === 'directory' ? 'directory' : 'file',
              isSelected ? 'selected' : '',
            ]
              .filter(Boolean)
              .join(' ')
            const rowClass = ['file-entry-row', isSelected ? 'selected' : ''].filter(Boolean).join(' ')
            return (
              <div key={entry.path} className={rowClass}>
                <button
                  type="button"
                  role="option"
                  aria-selected={isSelected}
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
                {!readOnly ? (
                  <div className="file-entry-actions">
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      aria-label={`Rename ${entry.name}`}
                      title={`Rename ${entry.name}`}
                      onClick={() => {
                        setOpError('')
                        setDialog({ kind: 'rename', entry })
                      }}
                    >
                      <Icon name="edit" size={14} />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      iconOnly
                      aria-label={`Delete ${entry.name}`}
                      title={`Delete ${entry.name}`}
                      onClick={() => {
                        setOpError('')
                        setDialog({ kind: 'delete', entry })
                      }}
                    >
                      <Icon name="trash" size={14} />
                    </Button>
                  </div>
                ) : null}
              </div>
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
                <DeviceFileDownload key={selectedPath} deviceId={device.id} path={selectedPath} />
              </div>
              {fileError && isBinaryFilePreviewError(fileError) ? (
                <EmptyState
                  title="Binary file"
                  description="Preview isn't available for this file type, but you can download it directly to this computer."
                  action={
                    <DeviceFileDownload
                      key={selectedPath}
                      primary
                      deviceId={device.id}
                      path={selectedPath}
                      label={`Download ${fileNameFromPath(selectedPath)}`}
                    />
                  }
                  className="compact-empty"
                />
              ) : fileError ? (
                <Banner tone="danger">{fileError}</Banner>
              ) : null}
              {!fileError && fileLoading ? <p className="empty-hint">Loading…</p> : null}
              {!fileError && !fileLoading && file ? (
                <FileView
                  key={file.path}
                  deviceId={device.id}
                  file={file}
                  onSaved={setFile}
                  onReload={() => setFileReloadKey((key) => key + 1)}
                />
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

      <FilesActionDialogs
        deviceId={device.id}
        currentDirectory={activeDirectory}
        dialog={dialog}
        onClose={() => setDialog(null)}
        onCreatedFolder={() => setReloadKey((key) => key + 1)}
        onRenamed={handleRenamed}
        onDeleted={handleDeleted}
      />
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
