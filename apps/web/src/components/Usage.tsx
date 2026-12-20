import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import {
  ApiError,
  errorMessage,
  getUsage,
  getUsageQuota,
  getUsageSummary,
  updateUsageQuota,
} from '../api.js'
import type { UsageBreakdownRow, UsageQuota, UsageSummary, UsageSummaryReport } from '../api.js'
import { Hint } from './Hint.js'
import { Banner, DataTable } from '../ui/index.js'

interface UsagePanelProps {
  conversationId: string | null
  refreshKey: number
  /** Owners/admins may set or clear the workspace monthly token limit. */
  canManageQuota?: boolean
}

interface Field {
  label: string
  value: number
}

const UNITS: Record<string, string> = {
  duration: 'ms',
  ttft: 'ms',
}

const LABELS: Record<string, string> = {
  inputTokens: 'input tokens',
  outputTokens: 'output tokens',
  cacheReadTokens: 'cache read',
  cacheWriteTokens: 'cache write',
  durationMs: 'duration',
  ttftMs: 'ttft',
}

/**
 * Usage panel: the aggregate token/timing numbers from `GET /api/usage` plus
 * the workspace token quota from `GET /api/usage/quota`.
 *
 * The quota block shows used/limit/remaining for everyone; owners and admins
 * (`canManageQuota`) also get the form that PUTs `{monthlyTokenLimit}` — an
 * empty/cleared limit means "no cap". A server without the quota routes (404/
 * 405/501) degrades to a short hint instead of an error.
 */
export function UsagePanel({ conversationId, refreshKey, canManageQuota = false }: UsagePanelProps) {
  const [summary, setSummary] = useState<UsageSummary | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [manualKey, setManualKey] = useState(0)

  const [quota, setQuota] = useState<UsageQuota | null>(null)
  const [quotaError, setQuotaError] = useState('')
  const [quotaLoading, setQuotaLoading] = useState(false)
  const [quotaUnavailable, setQuotaUnavailable] = useState(false)

  const [limitInput, setLimitInput] = useState('')
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState('')
  const [notice, setNotice] = useState('')
  const editedLimitRef = useRef(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    getUsage(conversationId)
      .then((data) => {
        if (cancelled) return
        setSummary(data)
        setError('')
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setSummary(null)
        setError(errorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [conversationId, refreshKey, manualKey])

  useEffect(() => {
    let cancelled = false
    setQuotaLoading(true)
    getUsageQuota()
      .then((data) => {
        if (cancelled) return
        setQuota(data)
        setQuotaError('')
        setQuotaUnavailable(false)
        // Do not clobber what the admin is typing when a refresh arrives.
        if (!editedLimitRef.current) {
          setLimitInput(data.monthlyTokenLimit === null ? '' : String(data.monthlyTokenLimit))
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setQuota(null)
        setQuotaError(quotaErrorMessage(err))
        setQuotaUnavailable(isQuotaUnavailable(err))
      })
      .finally(() => {
        if (!cancelled) setQuotaLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [refreshKey, manualKey])

  const fields = summary ? fieldsOf(summary) : []
  const usageEmpty = !error && fields.length === 0

  function handleRefresh() {
    setNotice('')
    setFormError('')
    setManualKey((key) => key + 1)
  }

  /** Load the canonical quota after a write (a 204/echo must not drive the UI). */
  async function reloadQuota() {
    try {
      const fresh = await getUsageQuota()
      setQuota(fresh)
      setQuotaError('')
      setQuotaUnavailable(false)
      editedLimitRef.current = false
      setLimitInput(fresh.monthlyTokenLimit === null ? '' : String(fresh.monthlyTokenLimit))
    } catch (err: unknown) {
      // The write succeeded; a failed re-read is only worth a notice.
      setQuotaError(quotaErrorMessage(err))
    }
  }

  async function persistLimit(value: number | null, success: string) {
    if (saving) return
    setSaving(true)
    setFormError('')
    setNotice('')
    try {
      await updateUsageQuota(value)
      await reloadQuota()
      setNotice(success)
    } catch (err: unknown) {
      setFormError(quotaSaveErrorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  function handleSaveLimit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const raw = limitInput.trim()
    if (!/^\d+$/.test(raw)) {
      setFormError('Enter a whole number of tokens (0 or more), or use “Remove limit”.')
      return
    }
    const value = Number(raw)
    if (!Number.isSafeInteger(value)) {
      setFormError('That limit is too large; use a smaller whole number.')
      return
    }
    void persistLimit(value, `Monthly limit set to ${formatCount(value)} tokens.`)
  }

  function handleRemoveLimit() {
    void persistLimit(null, 'Monthly token limit removed; this workspace is unlimited.')
  }

  const showQuotaForm = canManageQuota && !quotaUnavailable

  return (
    <section className="panel">
      <div className="row wrap usage-header-row">
        <h2 className="usage-heading">
          Usage {conversationId ? '(conversation)' : '(workspace)'}{' '}
          <Hint text="Token counts and timings for the selected conversation (or workspace totals when none is selected). These are tokens, not currency: Overseeker does not bill." />
        </h2>
        <span className="usage-header-actions">
          <button
            type="button"
            className="secondary small"
            onClick={handleRefresh}
            disabled={loading || quotaLoading}
          >
            Refresh
          </button>
          <Hint text="Re-reads the usage totals and the quota from the server. Nothing is changed — a refresh only fetches fresh numbers." />
        </span>
      </div>

      <div className="quota" aria-label="Monthly token quota">
        {quotaError ? (
          <p className="empty-hint">{quotaError}</p>
        ) : quotaLoading && !quota ? (
          <p className="empty-hint">Loading quota…</p>
        ) : quota ? (
          <QuotaSummary quota={quota} />
        ) : null}

        {showQuotaForm ? (
          <form className="quota-form" onSubmit={handleSaveLimit}>
            <div className="row wrap">
              <input
                aria-label="Monthly token limit"
                type="number"
                min={0}
                step={1}
                inputMode="numeric"
                placeholder={quota?.monthlyTokenLimit == null ? 'No limit' : 'Monthly token limit'}
                value={limitInput}
                onChange={(event) => {
                  editedLimitRef.current = true
                  setLimitInput(event.target.value)
                  setFormError('')
                  setNotice('')
                }}
              />
              <button type="submit" className="primary" disabled={saving}>
                {saving ? 'Saving…' : 'Save'}
              </button>
            </div>
            <span className="muted small">
              <Hint text="A workspace-wide budget counted in tokens, not money — Overseeker does not bill. Every member and conversation draws from the same UTC calendar month.">
                monthly limit
              </Hint>{' '}
              <Hint text="Save writes this monthly token limit for the whole workspace. Enter 0 to block all usage; to remove the cap entirely use “Remove limit” below.">
                save
              </Hint>
            </span>
            <div className="row wrap">
              <button
                type="button"
                className="secondary small"
                disabled={saving || quota?.monthlyTokenLimit == null}
                onClick={handleRemoveLimit}
              >
                Remove limit
              </button>
              <span className="muted small">
                Monthly token cap for this workspace; leave unset for unlimited.{' '}
                <Hint text="A limit of 0 blocks all usage until it is changed. “Remove limit” clears the cap and makes the workspace unlimited." />
              </span>
            </div>
            {formError ? <Banner tone="danger">{formError}</Banner> : null}
            {notice ? (
              <Banner tone="ok" role="status">
                {notice}
              </Banner>
            ) : null}
          </form>
        ) : null}

        {quotaUnavailable && canManageQuota ? (
          <p className="empty-hint">The monthly token limit can be set once this server exposes quotas.</p>
        ) : null}
      </div>

      {error ? (
        <Banner tone="danger" className="usage-section-gap">
          {error}
        </Banner>
      ) : null}

      {usageEmpty ? (
        <p className="empty-hint">{loading ? 'Loading…' : 'No usage recorded yet.'}</p>
      ) : null}

      {fields.length > 0 ? (
        <div className="usage-grid usage-section-gap">
          {fields.map((field) => (
            <div className="usage-cell" key={field.label}>
              <span className="label" title={field.label}>
                {field.label}
              </span>
              <span className="value">{format(field)}</span>
            </div>
          ))}
        </div>
      ) : null}

      <UsageBreakdowns refreshKey={refreshKey} manualKey={manualKey} />
    </section>
  )
}

type SummaryDays = 7 | 30 | 90
const SUMMARY_RANGES: SummaryDays[] = [7, 30, 90]

/**
 * Aggregated usage from `GET /api/usage/summary`: totals for the selected
 * range plus breakdowns by model, device and — only when the server returns
 * it (org owners/admins) — by user. Bars are proportional to each row's share
 * of the largest row in the same table; no charting library is involved.
 * Rows labelled "Unknown" are usage that could not be attributed to that
 * dimension (recorded before the dimension was captured, or its conversation
 * is gone) — they are shown, never dropped.
 */
function UsageBreakdowns({ refreshKey, manualKey }: { refreshKey: number; manualKey: number }) {
  const [days, setDays] = useState<SummaryDays>(30)
  const [report, setReport] = useState<UsageSummaryReport | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    getUsageSummary(days)
      .then((data) => {
        if (cancelled) return
        setReport(data)
        setError('')
      })
      .catch((err: unknown) => {
        if (cancelled) return
        setReport(null)
        setError(errorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [days, refreshKey, manualKey])

  return (
    <div className="usage-breakdowns">
      <div className="row wrap usage-header-row">
        <h3 className="usage-subheading">
          Breakdown{' '}
          <Hint text="Token totals over the selected range, grouped by model, device and (for workspace owners/admins) user. Members see only their own usage. Counts are tokens, not currency." />
        </h3>
        <div className="usage-range" role="group" aria-label="Usage range">
          {SUMMARY_RANGES.map((range) => (
            <button
              key={range}
              type="button"
              className={range === days ? 'small primary' : 'ghost small'}
              aria-pressed={range === days}
              onClick={() => setDays(range)}
            >
              {range}d
            </button>
          ))}
        </div>
      </div>

      {report ? (
        <p className="muted small usage-summary-line">
          {report.scope === 'org' ? 'Whole workspace' : 'Your usage only'} · last {days} days ·{' '}
          {formatCount(report.totals.totalTokens)} tokens ({formatCount(report.totals.inputTokens)}{' '}
          in / {formatCount(report.totals.outputTokens)} out) ·{' '}
          {formatCount(report.totals.eventCount)} usage records
        </p>
      ) : null}

      {error ? <Banner tone="danger">{error}</Banner> : null}
      {!error && !report ? (
        <p className="empty-hint">{loading ? 'Loading breakdown…' : 'No breakdown available.'}</p>
      ) : null}

      {report ? (
        <>
          <BreakdownTable title="By model" rows={report.byModel} />
          <BreakdownTable title="By device" rows={report.byDevice} />
          {report.byUser ? <BreakdownTable title="By user" rows={report.byUser} /> : null}
          {report.byDay.length > 0 ? (
            <BreakdownTable
              title="By day"
              rows={report.byDay.map((row) => ({
                key: row.day,
                label: row.day,
                inputTokens: row.inputTokens,
                outputTokens: row.outputTokens,
                totalTokens: row.totalTokens,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                eventCount: row.eventCount,
              }))}
            />
          ) : null}
        </>
      ) : null}
    </div>
  )
}

/** One breakdown table with a proportional bar per row (share of the max row). */
function BreakdownTable({ title, rows }: { title: string; rows: UsageBreakdownRow[] }) {
  const max = rows.reduce((acc, row) => Math.max(acc, row.totalTokens), 0)
  return (
    <div className="usage-breakdown">
      <h4>{title}</h4>
      {rows.length === 0 ? (
        <p className="empty-hint">Nothing recorded in this range.</p>
      ) : (
        <DataTable fixed ariaLabel={title} className="usage-data-table">
          <thead>
            <tr>
              <th scope="col">{title.replace('By ', '')}</th>
              <th scope="col">In</th>
              <th scope="col">Out</th>
              <th scope="col">Total</th>
              <th scope="col" className="usage-bar-cell">
                <span className="sr-only">Share</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key}>
                <td title={row.key}>{row.label}</td>
                <td>{formatCount(row.inputTokens)}</td>
                <td>{formatCount(row.outputTokens)}</td>
                <td>{formatCount(row.totalTokens)}</td>
                <td className="usage-bar-cell">
                  <span className="usage-bar">
                    <span
                      className="usage-bar-fill"
                      style={{ width: `${max > 0 ? Math.max(2, Math.round((row.totalTokens / max) * 100)) : 0}%` }}
                    />
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </DataTable>
      )}
    </div>
  )
}

/** The read-only quota line: used / limit, remaining, period start, progress bar. */
function QuotaSummary({ quota }: { quota: UsageQuota }) {
  const limit = quota.monthlyTokenLimit
  const percent = usagePercent(quota.usedTokens, limit)
  const over = limit !== null && quota.usedTokens > limit
  const fillClass = over ? 'quota-fill over' : percent >= 80 ? 'quota-fill warn' : 'quota-fill'
  const period = quota.periodStart ? formatPeriodStart(quota.periodStart) : ''

  return (
    <div className="quota-summary">
      <div className="quota-head">
        <span className="label">
          Monthly tokens{' '}
          <Hint text="Workspace-wide monthly token budget shared by every conversation and member — measured in tokens, not cost. The period is a UTC calendar month." />
        </span>
        <span className="value">
          {limit === null
            ? `${formatCount(quota.usedTokens)} used · no limit`
            : `${formatCount(quota.usedTokens)} / ${formatCount(limit)}`}
        </span>
      </div>

      {limit !== null ? (
        <div
          className="quota-bar"
          role="progressbar"
          aria-label="Monthly token usage"
          aria-valuemin={0}
          aria-valuemax={limit}
          aria-valuenow={Math.min(quota.usedTokens, limit)}
          aria-valuetext={`${formatCount(quota.usedTokens)} of ${formatCount(limit)} tokens used`}
        >
          <span className={fillClass} style={{ width: `${percent}%` }} />
        </div>
      ) : null}

      <div className="quota-meta">
        <span>Used {formatCount(quota.usedTokens)}</span>
        <span>
          {quota.remainingTokens === null
            ? 'No limit set'
            : over
              ? `${formatCount(quota.usedTokens - (limit ?? 0))} over limit`
              : `${formatCount(quota.remainingTokens)} remaining`}
        </span>
        {period ? <span title={quota.periodStart}>since {period}</span> : null}
      </div>
    </div>
  )
}

function usagePercent(used: number, limit: number | null): number {
  if (limit === null) return 0
  if (limit <= 0) return used > 0 ? 100 : 0
  return Math.min(100, Math.round((used / limit) * 100))
}

function formatCount(value: number): string {
  return Math.max(0, Math.trunc(value)).toLocaleString()
}

function formatPeriodStart(value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  // The quota period is a UTC calendar month (see the server), so render the
  // UTC date: in a western timezone the local date would read as the previous
  // month (e.g. "since Nov 30" for a December period).
  return date.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })
}

function isQuotaUnavailable(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 405 || err.status === 501)
}

function quotaErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (isQuotaUnavailable(err)) return 'Token quotas are not available on this server.'
    if (err.status === 401) return 'Your session expired. Sign in again to see the token quota.'
    if (err.status === 403) return 'You do not have access to this workspace’s token quota.'
  }
  return errorMessage(err)
}

function quotaSaveErrorMessage(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 401) return 'Your session expired. Sign in again to change the token limit.'
    if (err.status === 403) return 'Only workspace owners and admins can change the monthly token limit.'
    if (isQuotaUnavailable(err)) return 'Token quotas are not available on this server.'
    if (err.status === 400) return errorMessage(err)
  }
  return errorMessage(err)
}

/** Aggregate usage response fields, tolerating either an object or an array of rows. */
function fieldsOf(value: unknown): Field[] {
  if (!Array.isArray(value)) return numericFields(value)
  const totals = new Map<string, Field>()
  for (const entry of value) {
    for (const field of numericFields(entry)) {
      const existing = totals.get(field.label)
      if (existing) existing.value += field.value
      else totals.set(field.label, { ...field })
    }
  }
  return [...totals.values()]
}

/** Flatten numeric fields of an aggregate usage response (shape is server-defined). */
function numericFields(value: unknown, prefix = '', depth = 0): Field[] {
  if (depth > 2 || value === null || typeof value !== 'object' || Array.isArray(value)) return []
  const fields: Field[] = []
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    // Context is a level one run ended at, not a total. The aggregate
    // sends 0 for shape compatibility, and the chat header's meter is
    // where the real reading lives.
    if (key === 'contextUsed' || key === 'contextSize') continue
    const path = prefix ? `${prefix}.${key}` : key
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      fields.push({ label: labelFor(path), value: raw })
    } else if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
      fields.push(...numericFields(raw, path, depth + 1))
    }
  }
  return fields
}

function labelFor(path: string): string {
  const key = path.split('.').pop() ?? path
  return LABELS[key] ?? humanize(key)
}

function humanize(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase()
  return words.replace(/_/g, ' ')
}

function format(field: Field): string {
  const unit = UNITS[field.label] ?? ''
  return `${field.value.toLocaleString()}${unit}`
}
