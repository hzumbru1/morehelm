import { useEffect, useState } from 'react'
import type { Device, GitStatus } from '@morehelm/shared'
import {
  ApiError,
  errorMessage,
  getDeviceGitStatus,
  listDeviceFiles,
  readDeviceFile,
} from '../api.js'
import type { DeviceFileContent, DeviceFileEntry } from '../api.js'
import { FileView } from './FileView.js'
import { fileNameFromPath, isBinaryFilePreviewError, triggerDeviceFileDownload } from '../device-file-download.js'
import { Banner, Button, EmptyState, Tag } from '../ui/index.js'

/**
 * File tree for one conversation's workspace, scoped to the conversation's
 * working directory on its device.
 *
 * The tree is rooted at the conversation's `cwd` (or the device user's home
 * when none is set) and only ever expands downwards from there — it cannot
 * browse above the workspace the agent works in. Directories load lazily on
 * expand via the existing device files API (`GET /api/devices/:id/files`),
 * and a file opens in the preview below the tree
 * (`GET /api/devices/:id/files/content`). Only open-terminal devices offer
 * the files API; other devices show a graceful note instead of the tree.
 *
 * The git bar above the tree shows `GET /api/devices/:id/git` for the same
 * root (branch, ahead/behind, changed files). Git is read-only here: no
 * commits from MoreHelm in this slice.
 */

interface ConversationFilesProps {
  device: Device
  /** Conversation working directory on the device; absent means device home. */
  rootPath?: string
  /** Bump to reload the tree and git status (e.g. after a run finishes). */
  refreshKey: number
  onClose: () => void
  /** Omit duplicate pane title and Close button when hosted inside the right workspace panel. */
  embedded?: boolean
}

export function ConversationFiles({
  device,
  rootPath,
  refreshKey,
  onClose,
  embedded = false,
}: ConversationFilesProps) {
  const [root, setRoot] = useState<string>(rootPath ?? '')
  const [rootError, setRootError] = useState('')
  const [rootLoading, setRootLoading] = useState(false)
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [file, setFile] = useState<DeviceFileContent | null>(null)
  const [fileLoading, setFileLoading] = useState(false)
  const [fileError, setFileError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const [fileReloadKey, setFileReloadKey] = useState(0)

  const canBrowse = device.kind === 'open-terminal'

  // Resolve the root label once per device/root (the server returns the
  // device-resolved canonical path).
  useEffect(() => {
    if (!canBrowse) return
    let cancelled = false
    setRootLoading(true)
    setRootError('')
    listDeviceFiles(device.id, rootPath)
      .then((listing) => {
        if (!cancelled) setRoot(listing.path)
      })
      .catch((err: unknown) => {
        if (!cancelled) setRootError(errorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setRootLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [device.id, rootPath, refreshKey, canBrowse])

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
        if (!cancelled) setFileError(errorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setFileLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [device.id, selectedPath, fileReloadKey])

  function handleRefresh() {
    setReloadKey((key) => key + 1)
  }

  if (!canBrowse) {
    return (
      <aside className="cowork-pane" aria-label="Workspace files">
        {!embedded ? (
          <div className="cowork-header">
            <strong>Files</strong>
            <span className="spacer" />
            <button type="button" className="ghost" onClick={onClose}>
              Close
            </button>
          </div>
        ) : null}
        <div className="cowork-pane-empty">
          <EmptyState
            title="Files unavailable"
            description="File browsing is only available for open-terminal devices."
            className="compact-empty"
          />
        </div>
      </aside>
    )
  }

  return (
    <aside className="cowork-pane" aria-label="Workspace files">
      {!embedded ? (
        <div className="cowork-header">
          <strong>Files</strong>
          <span className="muted small" title={root}>
            {rootLoading ? 'Loading…' : root || 'Device home'}
          </span>
          <span className="spacer" />
          <button type="button" className="ghost" onClick={handleRefresh} disabled={rootLoading}>
            Refresh
          </button>
          <button type="button" className="ghost" onClick={onClose}>
            Close
          </button>
        </div>
      ) : root ? (
        <div className="cowork-path-strip">
          <span className="muted small" title={root}>
            {rootLoading ? 'Loading…' : root}
          </span>
        </div>
      ) : null}

      <GitStatusBar
        device={device}
        rootPath={rootPath}
        refreshKey={refreshKey + reloadKey}
        onOpenFile={setSelectedPath}
      />

      {rootError ? (
        <div className="cowork-pane-empty">
          <Banner tone="danger">{rootError}</Banner>
        </div>
      ) : (
        <div className="cowork-tree" role="tree" aria-label="Workspace files">
          <TreeNode
            device={device}
            path={rootPath}
            name={root || 'workspace'}
            depth={0}
            defaultOpen
            refreshKey={refreshKey + reloadKey}
            selectedPath={selectedPath}
            onSelectFile={setSelectedPath}
          />
        </div>
      )}

      <div className="cowork-preview" aria-live="polite">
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
    </aside>
  )
}

interface TreeNodeProps {
  device: Device
  /** Directory path to list; undefined lists the device home (the root). */
  path?: string
  name: string
  depth: number
  defaultOpen?: boolean
  refreshKey: number
  selectedPath: string | null
  onSelectFile: (path: string) => void
}

/** One directory in the lazy tree: children load when it is expanded. */
function TreeNode({
  device,
  path,
  name,
  depth,
  defaultOpen,
  refreshKey,
  selectedPath,
  onSelectFile,
}: TreeNodeProps) {
  const [open, setOpen] = useState(Boolean(defaultOpen))
  const [entries, setEntries] = useState<DeviceFileEntry[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setError('')
    listDeviceFiles(device.id, path)
      .then((listing) => {
        if (!cancelled) setEntries(sortEntries(listing.entries))
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setEntries([])
          setError(errorMessage(err))
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [device.id, path, open, refreshKey])

  return (
    <div className="tree-node" role="treeitem" aria-expanded={open}>
      <button
        type="button"
        className="tree-row directory"
        style={{ paddingLeft: `${0.4 + depth * 0.9}rem` }}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="file-icon" aria-hidden="true">
          {open ? '▾' : '▸'}
        </span>
        <span className="file-name">{name}</span>
      </button>
      {open ? (
        <div className="tree-children" role="group">
          {error ? <div className="error">{error}</div> : null}
          {!error && loading && entries.length === 0 ? (
            <p className="empty-hint">Loading…</p>
          ) : null}
          {!error && !loading && entries.length === 0 ? (
            <p className="empty-hint">Empty directory.</p>
          ) : null}
          {entries.map((entry) =>
            entry.type === 'directory' ? (
              <TreeNode
                key={entry.path}
                device={device}
                path={entry.path}
                name={entry.name}
                depth={depth + 1}
                refreshKey={refreshKey}
                selectedPath={selectedPath}
                onSelectFile={onSelectFile}
              />
            ) : (
              <button
                key={entry.path}
                type="button"
                role="treeitem"
                aria-selected={entry.path === selectedPath}
                className={`tree-row file${entry.path === selectedPath ? ' selected' : ''}`}
                style={{ paddingLeft: `${0.4 + (depth + 1) * 0.9}rem` }}
                title={entry.path}
                onClick={() => onSelectFile(entry.path)}
              >
                <span className="file-icon" aria-hidden="true">
                  ·
                </span>
                <span className="file-name">{entry.name}</span>
                <span className="file-size">
                  {entry.size !== undefined ? formatSize(entry.size) : ''}
                </span>
              </button>
            ),
          )}
        </div>
      ) : null}
    </div>
  )
}

interface GitStatusBarProps {
  device: Device
  rootPath?: string
  refreshKey: number
  onOpenFile: (path: string) => void
}

/** Branch / ahead-behind / changed files for the workspace, read-only. */
function GitStatusBar({ device, rootPath, refreshKey, onOpenFile }: GitStatusBarProps) {
  const [status, setStatus] = useState<GitStatus | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [showFiles, setShowFiles] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    getDeviceGitStatus(device.id, rootPath)
      .then((listed) => {
        if (!cancelled) setStatus(listed)
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setStatus(null)
          // A 404/400 here means the device or path is gone; say so quietly.
          if (err instanceof ApiError && (err.status === 404 || err.status === 400)) {
            setStatus({
              isRepo: false,
              branch: '',
              upstream: '',
              ahead: 0,
              behind: 0,
              files: [],
              unavailable: errorMessage(err),
            })
          } else {
            setError(errorMessage(err))
          }
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [device.id, rootPath, refreshKey])

  if (loading && !status) {
    return <div className="git-bar muted small">Git: loading…</div>
  }
  if (error) {
    return <div className="git-bar muted small">Git: {error}</div>
  }
  if (!status) return null
  if (status.unavailable) {
    return <div className="git-bar muted small">Git: {status.unavailable}</div>
  }
  if (!status.isRepo) {
    return <div className="git-bar muted small">Git: not a git repository</div>
  }
  const dirty = status.files.length
  return (
    <div className="git-bar">
      <button
        type="button"
        className="git-summary"
        title={status.upstream ? `Upstream ${status.upstream}` : 'No upstream branch'}
        onClick={() => setShowFiles((value) => !value)}
      >
        <span aria-hidden="true">⑂</span> {status.branch || '(detached)'}
        {status.ahead > 0 ? <span title="Commits ahead of upstream"> ↑{status.ahead}</span> : null}
        {status.behind > 0 ? <span title="Commits behind upstream"> ↓{status.behind}</span> : null}
        <span className={dirty > 0 ? 'git-dirty' : ''} title={`${dirty} changed file(s)`}>
          {' '}
          · {dirty} changed
        </span>
      </button>
      {showFiles && dirty > 0 ? (
        <ul className="git-files">
          {status.files.slice(0, 12).map((file) => (
            <li key={file.path}>
              <button
                type="button"
                className="git-file"
                title={`${file.path} — ${file.status}`}
                onClick={() => {
                  const absolute = joinRoot(status.root, file.path)
                  if (absolute) onOpenFile(absolute)
                }}
              >
                <span className={`git-status-badge ${file.status}`}>{file.status}</span>
                <span className="file-name">{file.path}</span>
                {file.additions > 0 || file.deletions > 0 ? (
                  <span className="muted small">
                    +{file.additions}/−{file.deletions}
                  </span>
                ) : null}
              </button>
            </li>
          ))}
          {dirty > 12 ? <li className="muted small">…and {dirty - 12} more</li> : null}
        </ul>
      ) : null}
      {showFiles && dirty === 0 ? <p className="empty-hint">Working tree clean.</p> : null}
    </div>
  )
}

/** Join a repo root with a repo-relative path (both may be absent). */
function joinRoot(root: string | undefined, path: string): string | null {
  if (path.startsWith('/')) return path
  if (!root) return null
  return `${root.replace(/\/+$/, '')}/${path}`
}

function sortEntries(entries: DeviceFileEntry[]): DeviceFileEntry[] {
  return [...entries].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' })
  })
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
