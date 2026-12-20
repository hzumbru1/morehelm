import { useEffect, useState } from 'react'
import {
  AUDIT_DEFAULT_LIMIT,
  ApiError,
  errorMessage,
  exportAuditCsv,
  getAuditLog,
} from '../api.js'
import type { AuditEntry } from '../api.js'
import { Banner, ButtonGroup, DataTable, EmptyState, Tag } from '../ui/index.js'
import { Hint } from './Hint.js'

interface AuditPanelProps {
  onClose: () => void
  /** Rendered inside Settings: the surrounding view owns closing. */
  embedded?: boolean
  /**
   * Owner/admin gate for the CSV export. The shell only mounts this panel for
   * owners and admins, so it defaults to true; the server enforces the same rule
   * on `GET /api/audit/export.csv`.
   */
  canExport?: boolean
}

/**
 * Org audit log for owners/admins (`GET /api/audit?limit=100`).
 *
 * Renders a newest-first table of timestamp, actor, action, target and metadata
 * with explicit loading, empty, error and refresh states, plus an **Export CSV**
 * action that downloads the same org-scoped log from `/api/audit/export.csv`.
 * The shell only mounts this panel for owner/admin roles.
 */
export function AuditPanel({ onClose, canExport = true, embedded = false }: AuditPanelProps) {
  const [entries, setEntries] = useState<AuditEntry[] | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [refreshKey, setRefreshKey] = useState(0)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError('')
    getAuditLog(AUDIT_DEFAULT_LIMIT)
      .then((rows) => {
        if (!cancelled) setEntries(rows)
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setEntries(null)
        setError(auditErrorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey])

  const refresh = () => setRefreshKey((key) => key + 1)

  /** Fetch the CSV export and hand the blob to the browser; errors are inline. */
  async function handleExport() {
    if (exporting) return
    setExporting(true)
    setExportError('')
    try {
      const file = await exportAuditCsv()
      saveDownload(file.blob, file.filename)
    } catch (err) {
      setExportError(auditExportErrorMessage(err))
    } finally {
      setExporting(false)
    }
  }

  return (
    <section
      className={embedded ? 'drawer audit-drawer audit-drawer-embedded' : 'drawer audit-drawer'}
      aria-label="Audit log"
    >
      <div className="drawer-header view-header">
        <strong>
          Audit log{' '}
          <Hint text="Org-wide record of workspace activity, newest first, visible to owners and admins. The newest 100 events are shown; retention is configured in Settings → Instance, and Export CSV downloads the same log." />
        </strong>
        <span className="muted small">
          {entries && entries.length > 0
            ? `${entries.length} event${entries.length === 1 ? '' : 's'}`
            : 'workspace activity'}
        </span>
        <span className="spacer" />
        <ButtonGroup className="drawer-header-actions">
          <button
            type="button"
            className="ghost"
            onClick={refresh}
            disabled={loading}
            title="Reload the most recent 100 audit events"
          >
            {loading && entries ? 'Refreshing…' : 'Refresh'}
          </button>
          {canExport ? (
            <button
              type="button"
              className="ghost"
              onClick={() => void handleExport()}
              disabled={exporting}
              title="Download the workspace audit log as a CSV file"
            >
              {exporting ? 'Exporting…' : 'Export CSV'}
            </button>
          ) : null}
          {embedded ? null : (
            <button type="button" className="ghost" onClick={onClose}>
              Close
            </button>
          )}
        </ButtonGroup>
      </div>

      <div className="audit-body">
        {exportError ? (
          <Banner
            tone="danger"
            action={
              <button type="button" className="ghost small" onClick={() => setExportError('')}>
                Dismiss
              </button>
            }
          >
            {exportError}
          </Banner>
        ) : null}

        {error ? (
          <Banner
            tone="danger"
            action={
              <button type="button" className="ghost small" onClick={refresh} disabled={loading}>
                {loading ? 'Retrying…' : 'Try again'}
              </button>
            }
          >
            {error}
          </Banner>
        ) : null}

        {!error && entries === null ? (
          <p className="empty-hint">{loading ? 'Loading audit log…' : 'No audit events.'}</p>
        ) : null}

        {!error && entries !== null && entries.length === 0 ? (
          <EmptyState
            title="No audit events recorded yet"
            description="Sign-ins, device changes, quota updates, and administrative actions will appear here."
          />
        ) : null}

        {!error && entries !== null && entries.length > 0 ? (
          <DataTable ariaLabel="Workspace audit log" className="audit-data-table">
            <thead>
              <tr>
                <th scope="col">
                  Time <Hint text="When the event was recorded (server time)." />
                </th>
                <th scope="col">
                  Actor <Hint text="Who performed the action." />
                </th>
                <th scope="col">
                  Action <Hint text="What happened, e.g. workspace.create or system.update." />
                </th>
                <th scope="col">
                  Target <Hint text="The object the action applied to." />
                </th>
                <th scope="col">
                  Metadata{' '}
                  <Hint text="Extra JSON details; open a row to read the full payload. Passwords and tokens are never recorded." />
                </th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <tr key={entry.id}>
                  <td className="audit-time" title={entry.timestamp}>
                    {formatTimestamp(entry.timestamp)}
                  </td>
                  <td className="audit-actor">{entry.actor || '—'}</td>
                  <td>
                    <Tag tone="neutral" className="audit-action-tag">
                      {entry.action || '—'}
                    </Tag>
                  </td>
                  <td className="audit-target">{entry.target || '—'}</td>
                  <td className="audit-metadata">
                    <MetadataCell value={entry.metadata} />
                  </td>
                </tr>
              ))}
            </tbody>
          </DataTable>
        ) : null}
      </div>
    </section>
  )
}

function auditErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 403) return 'Only workspace owners and admins can view the audit log.'
    if (err.status === 401) return 'Your session expired. Sign in again to view the audit log.'
  }
  return errorMessage(err)
}

/** Human-readable reason for a failed CSV export (403/401/404/network). */
function auditExportErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Your session expired. Sign in again to export the audit log.'
    if (err.status === 403) return 'Only workspace owners and admins can export the audit log.'
    if (err.status === 404) return 'The audit CSV export is not available on this server.'
    if (err.status === 0) return err.message
  }
  return `Could not export the audit log: ${errorMessage(err)}`
}

/** Turn a fetched blob into a browser download, then release the object URL. */
function saveDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.rel = 'noopener'
  link.style.display = 'none'
  document.body.appendChild(link)
  link.click()
  link.remove()
  // Give the browser a beat to start the download before revoking the URL.
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** `—` for a missing time; ISO date/time for parseable values; raw string otherwise. */
function formatTimestamp(value: string): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return date.toLocaleString()
}

/** Render metadata as compact text, expandable to the pretty JSON payload. */
function MetadataCell({ value }: { value: unknown }) {
  const text = metadataText(value)
  if (!text) return <span className="muted">—</span>
  const compact = compactText(text)
  if (text.length <= 60 && compact === text) {
    return <code className="audit-meta">{text}</code>
  }
  return (
    <details className="audit-meta-details">
      <summary title={text}>{compact}</summary>
      <pre className="audit-meta-pre">{text}</pre>
    </details>
  )
}

function metadataText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.length === 0 ? '' : safeJson(value)
  if (isRecord(value)) return Object.keys(value).length === 0 ? '' : safeJson(value)
  return safeJson(value)
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? ''
  } catch {
    return String(value)
  }
}

function compactText(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  return oneLine.length > 64 ? `${oneLine.slice(0, 63)}…` : oneLine
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
