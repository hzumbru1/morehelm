import { useCallback, useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import {
  safeHttpUrl,
  type Device,
  type GitDiffResult,
  type GitFileStatus,
  type GitRefs,
  type GitStatus,
} from '@morehelm/shared'
import {
  commitDeviceGit,
  createDeviceGitPr,
  errorMessage,
  getDeviceGitStatus,
  getDeviceGitDiff,
} from '../api.js'
import { getGitCompare, getGitRefs, switchGitBranch, writeCommitMessage } from '../code-api.js'
import { parseUnifiedDiff, splitDiff, type DiffComment, type DiffRow } from '../diff-comments.js'
import { translateDeviceOfflineError } from '../ux-wave2.js'
import { Banner, Button, EmptyState, Icon, Input, Select, Tag, Textarea } from '../ui/index.js'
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
  /** Lets the chat's model write the commit message. */
  conversationId?: string
  /** Omit duplicate sub-header when hosted inside the right workspace panel. */
  embedded?: boolean
  /** Report changed-file count to the right workspace panel tab badge. */
  onChangedCountChange?: (count: number) => void
  /** Open Devices view when an offline error banner is shown. */
  onOpenDevices?: () => void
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
export function GitDiffPane({
  device,
  rootPath,
  refreshKey,
  onClose,
  onComment,
  conversationId,
  embedded = false,
  onChangedCountChange,
  onOpenDevices,
}: GitDiffPaneProps) {
  const [writing, setWriting] = useState(false)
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

  const [refs, setRefs] = useState<GitRefs | null>(null)
  /** '' is the working tree, 'branch' the whole branch, anything else a commit. */
  const [source, setSource] = useState('')
  const [compared, setCompared] = useState<GitDiffResult[] | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [find, setFind] = useState('')
  const [findAt, setFindAt] = useState(0)
  const [findCount, setFindCount] = useState(0)
  const paneRef = useRef<HTMLElement>(null)
  const findRef = useRef<HTMLInputElement>(null)
  const shown = source ? (compared ?? []) : diffs
  const needle = find.toLowerCase()
  const rowClass = (row: DiffRow) =>
    needle && row.text.toLowerCase().includes(needle) ? `${lineClass(row)} git-diff-line-match` : lineClass(row)

  useEffect(() => {
    const rows = paneRef.current?.querySelectorAll('.git-diff-line-match') ?? []
    const current = rows.length ? ((findAt % rows.length) + rows.length) % rows.length : 0
    rows.forEach((row, index) => row.classList.toggle('git-diff-line-current', index === current))
    rows[current]?.scrollIntoView({ block: 'center' })
    setFindCount(rows.length)
  }, [needle, findAt, diffs, compared, source])

  const branch = status?.isRepo ? status.branch : null
  useEffect(() => {
    if (branch === null) return
    let cancelled = false
    // A device that can't list branches still shows the working tree.
    getGitRefs(device.id, rootPath)
      .then((next) => !cancelled && setRefs(next))
      .catch(() => !cancelled && setRefs(null))
    return () => {
      cancelled = true
    }
  }, [device.id, rootPath, branch, status])

  useEffect(() => {
    setCompared(null)
    setTruncated(false)
    if (!source) return
    let cancelled = false
    const target = source === 'branch' ? { base: refs?.base ?? '' } : { commit: source }
    getGitCompare(device.id, { path: rootPath, ...target })
      .then((res) => {
        if (cancelled) return
        setCompared(splitDiff(res.diff).map((file) => ({ ...file, staged: false })))
        setTruncated(res.truncated === true)
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err))
      })
    return () => {
      cancelled = true
    }
  }, [device.id, rootPath, source, refs])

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
      onChangedCountChange?.(res.isRepo ? res.files.length : 0)
      if (!res.isRepo || res.files.length === 0) {
        setSelectedFile(null)
        setDiffs([])
      }
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [device.id, needsLocalPath, onChangedCountChange, rootPath])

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

  /** Null while the name box for a new branch is closed. */
  const [newBranch, setNewBranch] = useState<string | null>(null)

  async function goToBranch(name: string, create = false) {
    if (busy) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await switchGitBranch(device.id, { path: rootPath, name, create })
      setNewBranch(null)
      setSource('')
      setSelectedFile(null)
      setDiffs([])
      setNotice(`Now on ${name}.`)
      await loadStatus()
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setBusy(false)
    }
  }

  async function handleWriteMessage() {
    if (!conversationId || writing) return
    setWriting(true)
    setError('')
    try {
      const { message } = await writeCommitMessage(conversationId, stageAll)
      setCommitMessage(message)
    } catch (err: unknown) {
      setError(errorMessage(err))
    } finally {
      setWriting(false)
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
    <aside
      ref={paneRef}
      // Focusable, so a click anywhere in the diff lets Cmd/Ctrl+F search it.
      tabIndex={-1}
      className="conv-files git-diff-pane"
      aria-label="Diff and pull request"
      onKeyDown={(event) => {
        if (event.key === 'f' && (event.metaKey || event.ctrlKey) && findRef.current) {
          event.preventDefault()
          findRef.current.focus()
          findRef.current.select()
        }
      }}
    >
      {!embedded ? (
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
      ) : null}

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
            {refs && refs.branches.length > 0 ? (
              <>
                <span className="git-branch-wrap">
                  <Icon name="git-branch" size={14} className="git-branch-icon" />
                  <Select
                    className="git-branch-select"
                    aria-label="Branch"
                    value={refs.current}
                    disabled={busy}
                    onChange={(event) => void goToBranch(event.target.value)}
                  >
                    {refs.current ? null : <option value="">Detached HEAD</option>}
                    {refs.branches.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </Select>
                </span>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  aria-expanded={newBranch !== null}
                  onClick={() => setNewBranch(newBranch === null ? '' : null)}
                >
                  <Icon name="plus" size={13} />
                  <span>New branch</span>
                </Button>
              </>
            ) : (
              <Tag tone="neutral">
                <Icon name="git-branch" size={12} />
                <span>{status.branch || 'HEAD'}</span>
              </Tag>
            )}
            {status.ahead > 0 ? <span className="muted">↑{status.ahead}</span> : null}
            {status.behind > 0 ? <span className="muted">↓{status.behind}</span> : null}
            <span className="muted">
              {status.files.length === 0
                ? 'Clean working tree'
                : `${status.files.length} changed ${status.files.length === 1 ? 'file' : 'files'}`}
            </span>
          </div>

          {newBranch !== null ? (
            <form
              className="git-diff-find"
              onSubmit={(event) => {
                event.preventDefault()
                void goToBranch(newBranch.trim(), true)
              }}
            >
              <Input
                autoFocus
                aria-label="New branch name"
                placeholder="New branch name…"
                value={newBranch}
                disabled={busy}
                onChange={(event) => setNewBranch(event.target.value)}
              />
              <Button size="sm" variant="primary" type="submit" disabled={busy || !newBranch.trim()}>
                Create
              </Button>
            </form>
          ) : null}

          {refs ? (
            <Select aria-label="Changes to show" value={source} onChange={(event) => setSource(event.target.value)}>
              <option value="">Uncommitted changes</option>
              {refs.base ? <option value="branch">This branch compared with {refs.base}</option> : null}
              {refs.commits.length > 0 ? (
                <optgroup label="Commits">
                  {refs.commits.map((commit) => (
                    <option key={commit.sha} value={commit.sha}>
                      {commit.sha.slice(0, 7)} {commit.subject}
                    </option>
                  ))}
                </optgroup>
              ) : null}
            </Select>
          ) : null}

          {shown.length > 0 ? (
            <div className="git-diff-find" role="search">
              <Input
                ref={findRef}
                aria-label="Find in diff"
                placeholder="Find in diff…"
                value={find}
                onChange={(event) => {
                  setFind(event.target.value)
                  setFindAt(0)
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter') return
                  event.preventDefault()
                  setFindAt((at) => at + (event.shiftKey ? -1 : 1))
                }}
              />
              <span className="muted small" role="status">
                {needle ? `${findCount ? (((findAt % findCount) + findCount) % findCount) + 1 : 0} of ${findCount}` : ''}
              </span>
              <Button size="sm" variant="ghost" aria-label="Previous match" disabled={!findCount} onClick={() => setFindAt((at) => at - 1)}>
                ↑
              </Button>
              <Button size="sm" variant="ghost" aria-label="Next match" disabled={!findCount} onClick={() => setFindAt((at) => at + 1)}>
                ↓
              </Button>
            </div>
          ) : null}

          {!source && status.files.length > 0 ? (
            <ul className="list" aria-label="Changed files">
              {status.files.map((file) => {
                const active = selectedFile?.path === file.path
                const code = file.status === 'untracked' ? '?' : file.status.slice(0, 1).toUpperCase()
                const statusTone =
                  file.status === 'deleted'
                    ? 'del'
                    : file.status === 'added' || file.status === 'untracked'
                      ? 'add'
                      : 'mod'
                return (
                  <li key={file.path}>
                    <button
                      type="button"
                      className={
                        active
                          ? 'ghost small git-diff-file-btn git-diff-file-btn-selected'
                          : 'ghost small git-diff-file-btn'
                      }
                      aria-current={active || undefined}
                      onClick={() => void handleSelectFile(file)}
                    >
                      <span className="git-diff-file-name">
                        <span className={`git-diff-code git-diff-code-${statusTone}`} aria-hidden="true">
                          {code}
                        </span>
                        <span className="git-diff-file-path">{file.path}</span>
                      </span>
                      <span className="git-diff-file-meta">
                        {file.staged && file.unstaged ? (
                          <Tag tone="neutral" title="Has both staged and unstaged changes">
                            S+U
                          </Tag>
                        ) : file.staged ? (
                          <Tag tone="neutral" title="Staged changes">
                            S
                          </Tag>
                        ) : null}
                        {file.additions > 0 ? (
                          <span className="git-diff-stat git-diff-stat-add">+{file.additions}</span>
                        ) : null}
                        {file.deletions > 0 ? (
                          <span className="git-diff-stat git-diff-stat-del">-{file.deletions}</span>
                        ) : null}
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : null}

          {diffLoading || (source && !compared) ? <p className="muted small">Loading diff…</p> : null}
          {compared && compared.length === 0 ? <p className="muted small">No changes.</p> : null}
          {truncated ? <p className="muted small">This diff is too large to show in full.</p> : null}

          {shown.length > 0 ? (
            <div className="git-diff-list">
              {shown.map((entry, idx) => {
                const isMixed = !source && shown.length > 1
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
                          rowClass={rowClass}
                          // An old commit's line numbers no longer point at today's files.
                          onComment={source && source !== 'branch' ? undefined : onComment}
                        >
                          {(row) => row.text || ' '}
                        </CommentableDiff>
                    )}
                  </div>
                )
              })}
            </div>
          ) : null}

          {!source && status.files.length > 0 ? (
            <form onSubmit={handleCommit} className="git-diff-form">
              <div className="git-diff-commit-head">
                <label className="small" htmlFor="git-commit-message">
                  <strong>Commit changes</strong>
                </label>
                {conversationId ? (
                  <Button
                    size="sm"
                    variant="tonal"
                    disabled={busy || writing}
                    onClick={() => void handleWriteMessage()}
                  >
                    <Icon name="sparkles" size={13} />
                    <span>{writing ? 'Writing…' : 'Write message'}</span>
                  </Button>
                ) : null}
              </div>
              <Textarea
                id="git-commit-message"
                rows={commitMessage.includes('\n') ? 5 : 2}
                value={commitMessage}
                placeholder="Commit message…"
                disabled={busy || writing}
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
                disabled={busy || writing || !commitMessage.trim()}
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
      {error ? (() => {
        const offline = translateDeviceOfflineError(error, device.name)
        return (
          <div className="git-diff-pad">
            <Banner
              tone={offline ? 'warn' : 'danger'}
              role="alert"
              action={
                offline && onOpenDevices ? (
                  <Button variant="secondary" size="sm" onClick={onOpenDevices}>
                    Open Devices
                  </Button>
                ) : undefined
              }
            >
              {offline ? offline.friendly : error}
            </Banner>
          </div>
        )
      })() : null}
    </aside>
  )
}
