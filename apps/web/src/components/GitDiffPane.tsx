import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { safeHttpUrl, type Device, type GitDiffResult, type GitFileStatus, type GitStatus } from '@morehelm/shared'
import {
  commitDeviceGit,
  createDeviceGitPr,
  errorMessage,
  getDeviceGitStatus,
  getDeviceGitDiff,
} from '../api.js'
import { parseUnifiedDiff, type DiffComment, type DiffRow } from '../diff-comments.js'
import { Banner, EmptyState, Tag } from '../ui/index.js'
import { CommentableDiff } from './CommentableDiff.js'

interface GitDiffPaneProps {
  device: Device
  /** Conversation working directory (required for local devices). */
  rootPath?: string
  /** Increment to refresh git state after a run completes. */
  refreshKey: number
  onClose: () => void
  /** Absent when the chat cannot be written to. */
  onComment?: (comment: DiffComment) => void
}

const LINE_CLASS = { add: 'git-diff-line-add', del: 'git-diff-line-del', ctx: '', meta: '' }
const lineClass = (row: DiffRow) => (row.text.startsWith('@@') ? 'git-diff-line-hunk' : LINE_CLASS[row.kind])

/**
 * Diff / PR side pane for code sessions.
 *
 * Surfaces git status, per-file unified diffs, stage+commit, and push+open-PR
 * directly alongside the conversation so code work does not require switching
 * to the terminal.
 */
export function GitDiffPane({ device, rootPath, refreshKey, onClose, onComment }: GitDiffPaneProps) {
  const [status, setStatus] = useState<GitStatus | null>(null)
  const [loading, setLoading] = useState(false)
  const [selectedFile, setSelectedFile] = useState<GitFileStatus | null>(null)
  const [diffs, setDiffs] = useState<GitDiffResult[]>([])
  const [diffLoading, setDiffLoading] = useState(false)
  const diffReqRef = useRef(0)
  const [commitMessage, setCommitMessage] = useState('')
  const [stageAll, setStageAll] = useState(true)
  const [prOpen, setPrOpen] = useState(false)
  const [prTitle, setPrTitle] = useState('')
  const [prBody, setPrBody] = useState('')
  const [prBase, setPrBase] = useState('')
  const [prDraft, setPrDraft] = useState(false)
  const [prPush, setPrPush] = useState(true)
  const [prUrl, setPrUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  const needsLocalPath = device.kind === 'local' && !rootPath?.trim()

  const loadStatus = useCallback(async () => {
    if (needsLocalPath) {
      setStatus(null)
      return
    }
    setLoading(true)
    setError('')
    try {
      const res = await getDeviceGitStatus(device.id, rootPath)
      setStatus(res)
      if (!res.isRepo || res.files.length === 0) {
        setSelectedFile(null)
        setDiffs([])
      }
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [device.id, needsLocalPath, rootPath])

  useEffect(() => {
    void loadStatus()
  }, [loadStatus, refreshKey])

  async function handleSelectFile(file: GitFileStatus) {
    const reqId = ++diffReqRef.current
    setSelectedFile(file)
    setDiffLoading(true)
    setError('')
    try {
      let nextDiffs: GitDiffResult[]
      if (file.status === 'untracked') {
        const res = await getDeviceGitDiff(device.id, {
          path: rootPath,
          file: file.path,
          staged: false,
          untracked: true,
        })
        nextDiffs = [res]
      } else if (file.staged && file.unstaged) {
        // Mixed file: fetch both staged (--cached) and unstaged working-tree diffs
        // so the user can review every hunk about to be committed (#34).
        const [stagedRes, unstagedRes] = await Promise.all([
          getDeviceGitDiff(device.id, { path: rootPath, file: file.path, staged: true }),
          getDeviceGitDiff(device.id, { path: rootPath, file: file.path, staged: false }),
        ])
        nextDiffs = [stagedRes, unstagedRes]
      } else {
        const res = await getDeviceGitDiff(device.id, {
          path: rootPath,
          file: file.path,
          staged: file.staged && !file.unstaged,
          untracked: false,
        })
        nextDiffs = [res]
      }
      if (reqId !== diffReqRef.current) return
      setDiffs(nextDiffs)
    } catch (err: unknown) {
      if (reqId !== diffReqRef.current) return
      setError(errorMessage(err))
      setDiffs([])
    } finally {
      if (reqId === diffReqRef.current) setDiffLoading(false)
    }
  }

  async function handleCommit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !commitMessage.trim()) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await commitDeviceGit(device.id, {
        path: rootPath,
        message: commitMessage.trim(),
        stageAll,
      })
      setCommitMessage('')
      setNotice(res.commit ? `Committed ${res.commit}.` : 'Committed changes.')
      setSelectedFile(null)
      setDiffs([])
      await loadStatus()
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleCreatePr(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !prTitle.trim()) return
    setBusy(true)
    setError('')
    setNotice('')
    setPrUrl('')
    try {
      const res = await createDeviceGitPr(device.id, {
        path: rootPath,
        title: prTitle.trim(),
        body: prBody.trim() || undefined,
        base: prBase.trim() || undefined,
        draft: prDraft,
        push: prPush,
      })
      setPrTitle('')
      setPrBody('')
      setPrUrl(res.url ?? '')
      setNotice(res.url ? `Opened pull request #${res.number ?? ''}.` : 'Pull request created.')
      await loadStatus()
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <aside className="conv-files git-diff-pane" aria-label="Diff and pull request">
      <div className="conv-files-head">
        <strong>Diff / PR</strong>
        <span className="spacer" />
        <button
          type="button"
          className="ghost small"
          disabled={loading || busy}
          onClick={() => void loadStatus()}
        >
          Refresh
        </button>
        <button type="button" className="ghost small" onClick={onClose}>
          Close
        </button>
      </div>

      {needsLocalPath ? (
        <div className="git-diff-pad">
          <EmptyState
            title="Working directory required"
            description="Set a working directory for this conversation to view its git diff, commit, or open a PR."
            className="compact-empty"
          />
        </div>
      ) : loading && !status ? (
        <p className="muted small git-diff-pad">Loading git status…</p>
      ) : status && !status.isRepo ? (
        <div className="git-diff-pad">
          <EmptyState
            title="Not a git repository"
            description="This working directory is not a git repository."
            className="compact-empty"
          />
        </div>
      ) : status ? (
        <div className="git-diff-body">
          <div className="small git-diff-summary">
            <Tag tone="neutral">{status.branch || 'HEAD'}</Tag>
            {status.ahead > 0 ? <span className="muted">↑{status.ahead}</span> : null}
            {status.behind > 0 ? <span className="muted">↓{status.behind}</span> : null}
            <span className="muted">
              {status.files.length === 0
                ? 'Clean working tree'
                : `${status.files.length} changed ${status.files.length === 1 ? 'file' : 'files'}`}
            </span>
          </div>

          {status.files.length > 0 ? (
            <ul className="list" aria-label="Changed files">
              {status.files.map((file) => {
                const active = selectedFile?.path === file.path
                return (
                  <li key={file.path}>
                    <button
                      type="button"
                      className={active ? 'primary small git-diff-file-btn' : 'ghost small git-diff-file-btn'}
                      onClick={() => void handleSelectFile(file)}
                    >
                      <span className="git-diff-file-name">
                        [{file.status.slice(0, 1).toUpperCase()}] {file.path}
                      </span>
                      <span className="muted git-diff-file-meta">
                        {file.staged && file.unstaged ? (
                          <Tag tone="neutral" title="Has both staged and unstaged changes">
                            S+U
                          </Tag>
                        ) : file.staged ? (
                          <Tag tone="neutral" title="Staged changes">
                            S
                          </Tag>
                        ) : null}
                        {file.additions > 0 ? `+${file.additions}` : ''}
                        {file.deletions > 0 ? ` -${file.deletions}` : ''}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : null}

          {diffLoading ? <p className="muted small">Loading diff…</p> : null}

          {diffs.length > 0 ? (
            <div className="git-diff-list">
              {diffs.map((entry, idx) => {
                const isMixed = diffs.length > 1
                const sectionLabel = isMixed
                  ? entry.staged
                    ? 'Staged changes'
                    : 'Unstaged changes'
                  : entry.staged
                    ? '(staged)'
                    : ''
                return (
                  <div
                    key={`${entry.path}-${entry.staged ? 'staged' : 'unstaged'}-${idx}`}
                    className="diff-preview"
                    aria-label={`Diff for ${entry.path || 'working tree'}${sectionLabel ? ` — ${sectionLabel}` : ''}`}
                  >
                    <div className="small muted git-diff-entry-head">
                      {isMixed ? <strong>{sectionLabel}</strong> : null}
                      <span>
                        {entry.path || 'Working tree'} {!isMixed && sectionLabel ? sectionLabel : ''}
                      </span>
                    </div>
                    {entry.binary ? (
                      <p className="muted small">Binary file changed — diff preview unavailable.</p>
                    ) : !entry.diff.trim() ? (
                      <p className="muted small">No textual diff lines.</p>
                    ) : (
                        <CommentableDiff
                          frame={(lines) => <pre className="git-diff-pre">{lines}</pre>}
                          // A selection belongs to the text it was made in.
                          key={entry.diff}
                          file={entry.staged ? `${entry.path} (staged)` : entry.path}
                          rows={parseUnifiedDiff(entry.diff)}
                          rowClass={lineClass}
                          onComment={onComment}
                        >
                          {(row) => row.text || ' '}
                        </CommentableDiff>
                    )}
                  </div>
                )
              })}
            </div>
          ) : null}

          {status.files.length > 0 ? (
            <form onSubmit={handleCommit} className="git-diff-form">
              <label className="small" htmlFor="git-commit-message">
                <strong>Commit changes</strong>
              </label>
              <input
                id="git-commit-message"
                type="text"
                value={commitMessage}
                placeholder="Commit message…"
                disabled={busy}
                onChange={(e) => setCommitMessage(e.target.value)}
              />
              <label className="checkbox-row small">
                <input
                  type="checkbox"
                  checked={stageAll}
                  disabled={busy}
                  onChange={(e) => setStageAll(e.target.checked)}
                />
                <span>Stage all changes before committing</span>
              </label>
              <button
                type="submit"
                className="primary small"
                disabled={busy || !commitMessage.trim()}
              >
                {busy ? 'Committing…' : 'Commit'}
              </button>
            </form>
          ) : null}

          <div className="git-diff-pr-section">
            <button
              type="button"
              className="ghost small"
              onClick={() => setPrOpen((v) => !v)}
              aria-expanded={prOpen}
            >
              {prOpen ? 'Hide PR form' : 'Open a pull request…'}
            </button>
            {prOpen ? (
              <form onSubmit={handleCreatePr} className="git-diff-form git-diff-pr-form">
                <input
                  type="text"
                  aria-label="Pull request title"
                  value={prTitle}
                  placeholder="PR title…"
                  disabled={busy}
                  onChange={(e) => setPrTitle(e.target.value)}
                />
                <textarea
                  aria-label="Pull request description"
                  rows={3}
                  value={prBody}
                  placeholder="PR description (optional)…"
                  disabled={busy}
                  onChange={(e) => setPrBody(e.target.value)}
                />
                <input
                  type="text"
                  aria-label="Base branch"
                  value={prBase}
                  placeholder="Base branch (optional, e.g. main)"
                  disabled={busy}
                  onChange={(e) => setPrBase(e.target.value)}
                />
                <label className="checkbox-row small">
                  <input
                    type="checkbox"
                    checked={prPush}
                    disabled={busy}
                    onChange={(e) => setPrPush(e.target.checked)}
                  />
                  <span>Push branch before opening PR</span>
                </label>
                <label className="checkbox-row small">
                  <input
                    type="checkbox"
                    checked={prDraft}
                    disabled={busy}
                    onChange={(e) => setPrDraft(e.target.checked)}
                  />
                  <span>Create as draft PR</span>
                </label>
                <button
                  type="submit"
                  className="primary small"
                  disabled={busy || !prTitle.trim()}
                >
                  {busy ? 'Creating PR…' : 'Create PR'}
                </button>
              </form>
            ) : null}
          </div>
        </div>
      ) : null}

      {(() => {
        const safePrUrl = safeHttpUrl(prUrl)
        if (!safePrUrl) return null
        return (
          <div className="git-diff-pad">
            <Banner tone="ok" role="status">
              PR ready:{' '}
              <a href={safePrUrl} target="_blank" rel="noopener noreferrer">
                {safePrUrl}
              </a>
            </Banner>
          </div>
        )
      })()}
      {notice ? (
        <div className="git-diff-pad">
          <Banner tone="ok" role="status">
            {notice}
          </Banner>
        </div>
      ) : null}
      {error ? (
        <div className="git-diff-pad">
          <Banner tone="danger" role="alert">
            {error}
          </Banner>
        </div>
      ) : null}
    </aside>
  )
}
