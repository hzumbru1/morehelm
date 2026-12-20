/**
 * Audit routes: read the org-scoped audit log, export it as CSV.
 * Contract: docs/mvp-spec.md "Auth" / docs/architecture.md (audit).
 *
 * `GET /api/audit?limit=` is restricted to owners and admins of the session's
 * primary org and always filters on `org_id`, so one org can never read
 * another org's events. Rows are returned newest-first with the actor's email
 * and name joined in for display.
 *
 * `GET /api/audit/export.csv?from=&to=` streams the same rows as RFC 4180 CSV
 * (bounded to {@link AUDIT_EXPORT_MAX_ROWS}), newest-first and org-scoped. The
 * range is optional; `from`/`to` accept an ISO-8601 date or date-time and must
 * span at most one year. Every export is itself audited as `audit.export`.
 * This route lives here (not in the web UI) so the API is the only export
 * surface: the CSV is `Content-Disposition: attachment`.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Db } from '../db.js'
import type { AuditEvent, AuditRow } from '../audit.js'
import { AUDIT_ACTIONS, clientIp, rowToAuditEvent, writeAudit } from '../audit.js'
import {
  BadRequestError,
  ForbiddenError,
  requireSession,
  sendError,
} from '../tenancy.js'

/** Default and maximum page sizes for `GET /api/audit?limit=`. */
export const AUDIT_DEFAULT_LIMIT = 50
export const AUDIT_MAX_LIMIT = 200

/** Hard cap for one CSV export (rows per file). */
export const AUDIT_EXPORT_MAX_ROWS = 10_000

/** Filename advertised by `Content-Disposition`. */
export const AUDIT_EXPORT_FILENAME = 'audit-export.csv'

/** CSV column order: the exact header line of every export. */
export const AUDIT_EXPORT_CSV_HEADER =
  'id,createdAt,actorEmail,actorName,action,targetType,targetId,ip,metadata'

/** CSV line terminator required by RFC 4180. */
const CRLF = '\r\n'

export function registerAuditRoutes(app: FastifyInstance, db: Db): void {
  app.get('/api/audit', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (session.role !== 'owner' && session.role !== 'admin') {
        throw new ForbiddenError('the audit log is restricted to owners and admins')
      }
      const limit = parseLimit(request.query)

      const rows = await db.all<AuditRow>(
        `SELECT a.id, a.org_id, a.actor_user_id, a.action, a.target_type, a.target_id,
                a.metadata_json, a.ip, a.created_at,
                u.email AS actor_email, u.name AS actor_name
           FROM audit_events a
           LEFT JOIN users u ON u.id = a.actor_user_id
          WHERE a.org_id = $1
          ORDER BY a.created_at DESC, a.ctid DESC
          LIMIT $2`,
        [session.org.id, limit],
      )
      const events: AuditEvent[] = rows.map(rowToAuditEvent)
      return reply.send({ events })
    } catch (err) {
      return sendError(reply, err)
    }
  })

  app.get('/api/audit/export.csv', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const session = await requireSession(db, request)
      if (session.role !== 'owner' && session.role !== 'admin') {
        throw new ForbiddenError('the audit log is restricted to owners and admins')
      }
      const range = parseAuditExportRange(request.query)

      // Newest-first, always org-scoped, hard-capped. `ctid` breaks ties between
      // rows written in the same millisecond (the app uses ISO-text timestamps).
      const conditions = ['a.org_id = $1']
      const params: unknown[] = [session.org.id]
      if (range.from) {
        params.push(range.from)
        conditions.push(`a.created_at >= $${params.length}`)
      }
      if (range.to) {
        params.push(range.to)
        conditions.push(`a.created_at <= $${params.length}`)
      }
      params.push(AUDIT_EXPORT_MAX_ROWS)

      const rows = await db.all<AuditRow>(
        `SELECT a.id, a.org_id, a.actor_user_id, a.action, a.target_type, a.target_id,
                a.metadata_json, a.ip, a.created_at,
                u.email AS actor_email, u.name AS actor_name
           FROM audit_events a
           LEFT JOIN users u ON u.id = a.actor_user_id
          WHERE ${conditions.join(' AND ')}
          ORDER BY a.created_at DESC, a.ctid DESC
          LIMIT $${params.length}`,
        params,
      )

      // Audit the export itself (best-effort: writeAudit never throws). It is
      // written after the query, so it is not part of the exported file.
      await writeAudit(db, {
        orgId: session.org.id,
        actorUserId: session.user.id,
        action: AUDIT_ACTIONS.auditExport,
        targetType: 'audit_events',
        targetId: null,
        metadata: { rowCount: rows.length, from: range.from, to: range.to },
        ip: clientIp(request),
      })

      reply
        .header('content-type', 'text/csv; charset=utf-8')
        .header('content-disposition', `attachment; filename="${AUDIT_EXPORT_FILENAME}"`)
        .header('cache-control', 'no-store')
      return reply.send(renderAuditCsv(rows))
    } catch (err) {
      return sendError(reply, err)
    }
  })
}

/* ------------------------------------------------------------------------- */
/* CSV rendering                                                             */
/* ------------------------------------------------------------------------- */

/**
 * Render audit rows as an RFC 4180 CSV document: header line, one record per
 * row, CRLF terminators. Fields that contain a comma, double quote, CR or LF
 * are wrapped in double quotes and their quotes doubled; null/undefined
 * becomes an empty field. Metadata is re-serialised as compact JSON so the
 * export is stable even for rows stored with whitespace.
 */
export function renderAuditCsv(rows: readonly AuditRow[]): string {
  const lines = [AUDIT_EXPORT_CSV_HEADER]
  for (const row of rows) {
    lines.push(
      [
        row.id,
        row.created_at,
        row.actor_email ?? null,
        row.actor_name ?? null,
        row.action,
        row.target_type ?? null,
        row.target_id ?? null,
        row.ip ?? null,
        compactMetadata(row.metadata_json),
      ]
        .map(csvField)
        .join(','),
    )
  }
  return `${lines.join(CRLF)}${CRLF}`
}

/**
 * Escape one CSV field (RFC 4180) and neutralise spreadsheet formulas.
 *
 * Audit values include user-controlled names. Excel/LibreOffice treat a cell
 * beginning with =, +, -, @, tab or CR as a formula even when it is quoted, so
 * prefix those values with an apostrophe before applying CSV quoting.
 */
export function csvField(value: unknown): string {
  if (value === null || value === undefined) return ''
  const raw = String(value)
  const text = /^[\s]*[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/** Compact JSON for a stored metadata object; unparseable text passes through. */
function compactMetadata(json: string | null | undefined): string {
  if (typeof json !== 'string' || json.length === 0) return ''
  try {
    return JSON.stringify(JSON.parse(json))
  } catch {
    return json
  }
}

/* ------------------------------------------------------------------------- */
/* Range parsing                                                             */
/* ------------------------------------------------------------------------- */

/**
 * An optional ISO-8601 export bound parsed into the values the route needs:
 * the instant used for the SQL comparison (`instant`), the calendar boundary
 * used for the one-year check (`boundary`) and the normalized ISO string
 * recorded in the `audit.export` metadata (`iso`).
 */
interface ExportBound {
  instant: Date
  boundary: Date
  iso: string
}

/** A date-only bound (`2026-01-31`). */
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/

/**
 * Parse `?from=`/`?to=`. Both are optional; a date-only `from` starts at
 * 00:00:00.000Z and a date-only `to` ends at 23:59:59.999Z so the whole day is
 * included. A malformed value, `from > to`, or a span longer than one calendar
 * year is a 400.
 *
 * Returns the normalized ISO instants (or null when unbounded).
 */
export function parseAuditExportRange(query: unknown): { from: string | null; to: string | null } {
  const params =
    query !== null && typeof query === 'object' && !Array.isArray(query)
      ? (query as Record<string, unknown>)
      : {}
  const from = parseExportBound(params.from, 'from', false)
  const to = parseExportBound(params.to, 'to', true)

  if (from && to) {
    if (from.boundary.getTime() > to.boundary.getTime()) {
      throw new BadRequestError('from must not be after to')
    }
    if (exceedsOneYear(from.boundary, to.boundary)) {
      throw new BadRequestError('the export range cannot exceed one year')
    }
  }

  return { from: from?.iso ?? null, to: to?.iso ?? null }
}

/** Parse one `from`/`to` query value into an {@link ExportBound}. */
function parseExportBound(value: unknown, name: 'from' | 'to', endOfDay: boolean): ExportBound | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    throw new BadRequestError(`${name} must be an ISO-8601 date (YYYY-MM-DD or a full timestamp)`)
  }
  const text = value.trim()
  if (text.length === 0) return null

  const dateOnly = DATE_ONLY.exec(text)
  if (dateOnly) {
    const year = Number(dateOnly[1])
    const month = Number(dateOnly[2])
    const day = Number(dateOnly[3])
    const boundary = new Date(Date.UTC(year, month - 1, day))
    if (
      !Number.isFinite(boundary.getTime()) ||
      boundary.getUTCFullYear() !== year ||
      boundary.getUTCMonth() !== month - 1 ||
      boundary.getUTCDate() !== day
    ) {
      throw new BadRequestError(`${name} is not a valid ISO-8601 date`)
    }
    const instant = new Date(boundary.getTime())
    if (endOfDay) instant.setUTCHours(23, 59, 59, 999)
    return { instant, boundary, iso: instant.toISOString() }
  }

  // Full timestamps must start with an ISO-8601 calendar date so arbitrary
  // strings that `Date.parse` happens to accept are not silently allowed.
  if (!/^\d{4}-\d{2}-\d{2}T/.test(text)) {
    throw new BadRequestError(`${name} must be an ISO-8601 date (YYYY-MM-DD or a full timestamp)`)
  }
  const time = Date.parse(text)
  if (!Number.isFinite(time)) {
    throw new BadRequestError(`${name} is not a valid ISO-8601 date`)
  }
  const instant = new Date(time)
  return { instant, boundary: instant, iso: instant.toISOString() }
}

/** True when `to` is later than one calendar year after `from`. */
function exceedsOneYear(from: Date, to: Date): boolean {
  const limit = new Date(from.getTime())
  limit.setUTCFullYear(limit.getUTCFullYear() + 1)
  return to.getTime() > limit.getTime()
}

/* ------------------------------------------------------------------------- */
/* `GET /api/audit?limit=`                                                   */
/* ------------------------------------------------------------------------- */

/**
 * Parse `?limit=`. Missing/non-numeric values fall back to the default and
 * out-of-range values are clamped, so a bad query never fails the page; only a
 * negative or fractional number is a client error.
 */
function parseLimit(query: unknown): number {
  const raw = query !== null && typeof query === 'object' && !Array.isArray(query)
    ? (query as Record<string, unknown>).limit
    : undefined
  if (raw === undefined || raw === null || raw === '') return AUDIT_DEFAULT_LIMIT
  const limit = typeof raw === 'number' ? raw : Number.parseInt(String(raw), 10)
  if (!Number.isFinite(limit)) return AUDIT_DEFAULT_LIMIT
  if (limit < 1) throw new BadRequestError('limit must be a positive integer')
  return Math.min(Math.trunc(limit), AUDIT_MAX_LIMIT)
}
