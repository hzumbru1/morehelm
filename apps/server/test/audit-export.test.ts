/**
 * Audit export, retention and session-cookie hardening tests.
 *
 * Covers SCOPE A of the server-hardening pass:
 *  - `GET /api/audit/export.csv`: owner/admin only, org-scoped, RFC 4180 CSV
 *    (escaping, compact metadata), ISO range validation (from <= to, max one
 *    year), newest-first ordering, hard row cap, and the `audit.export` event;
 *  - `pruneAudit(db, retentionDays)` retention cutoff (`0` disables);
 *  - `Secure` on the session cookie under `COOKIE_SECURE=1` / HTTPS
 *    `PUBLIC_URL`.
 *
 * Runs on isolated in-memory PGlite databases (see helpers/db.ts). Every test
 * resets the auth rate limiter so the many registrations here cannot trip the
 * production default budget (20/window); rate limiting itself is covered in
 * rate-limit.test.ts.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AuditRow } from '../src/audit.js'
import {
  AUDIT_ACTIONS,
  AUDIT_RETENTION_DAYS_ENV,
  DEFAULT_AUDIT_RETENTION_DAYS,
  pruneAudit,
  resolveAuditRetentionDays,
} from '../src/audit.js'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import {
  AUDIT_EXPORT_CSV_HEADER,
  AUDIT_EXPORT_MAX_ROWS,
  csvField,
  registerAuditRoutes,
} from '../src/routes/audit.js'
import { isSessionCookieSecure, serializeSessionCookie } from '../src/tenancy.js'
import { createTestDb } from './helpers/db.js'

const DAY_MS = 24 * 60 * 60 * 1000

interface SessionUserBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string; slug: string }
  role: string
}

interface TestUser {
  id: string
  email: string
  orgId: string
  cookie: string
}

interface ExportResponse {
  status: number
  body: string
  headers: Record<string, unknown>
}

async function buildApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerAuditRoutes(app, db)
  await app.ready()
  return app
}

function rawSetCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? first : ''
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  return rawSetCookie(res).split(';')[0] ?? ''
}

async function registerUser(app: FastifyInstance, email: string, name: string): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password12345', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, email, orgId: body.org.id, cookie: sessionCookie(res) }
}

/** Give `user` a single membership in `orgId` with `role` (like audit.test.ts). */
async function moveMembership(db: Db, user: TestUser, orgId: string, role: string): Promise<void> {
  await db.run('DELETE FROM memberships WHERE user_id = $1', [user.id])
  await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
    orgId,
    user.id,
    role,
  ])
}

interface SeedEvent {
  orgId: string
  action: string
  actorUserId?: string | null
  targetType?: string | null
  targetId?: string | null
  metadata?: Record<string, unknown> | null
  ip?: string | null
  createdAt: string
}

/** Insert an audit row directly so `created_at` can be controlled. */
async function seedEvent(db: Db, event: SeedEvent): Promise<string> {
  const id = newId()
  await db.run(
    `INSERT INTO audit_events
       (id, org_id, actor_user_id, action, target_type, target_id, metadata_json, ip, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      id,
      event.orgId,
      event.actorUserId ?? null,
      event.action,
      event.targetType ?? null,
      event.targetId ?? null,
      event.metadata === undefined || event.metadata === null ? null : JSON.stringify(event.metadata),
      event.ip ?? null,
      event.createdAt,
    ],
  )
  return id
}

async function exportCsv(
  app: FastifyInstance,
  cookieHeader: string | null,
  params: { from?: string; to?: string } = {},
): Promise<ExportResponse> {
  const search = new URLSearchParams()
  if (params.from !== undefined) search.set('from', params.from)
  if (params.to !== undefined) search.set('to', params.to)
  const query = search.toString()
  const res = await app.inject({
    method: 'GET',
    url: `/api/audit/export.csv${query ? `?${query}` : ''}`,
    headers: cookieHeader ? { cookie: cookieHeader } : {},
  })
  return { status: res.statusCode, body: res.body, headers: res.headers }
}

async function exportUrl(app: FastifyInstance, cookieHeader: string, rawQuery: string): Promise<ExportResponse> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/audit/export.csv?${rawQuery}`,
    headers: { cookie: cookieHeader },
  })
  return { status: res.statusCode, body: res.body, headers: res.headers }
}

/* ------------------------------------------------------------------------- */
/* Minimal RFC 4180 parser for assertions                                    */
/* ------------------------------------------------------------------------- */

function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
    } else if (ch === ',') {
      row.push(field)
      field = ''
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else {
      field += ch
    }
  }
  if (row.length > 0 || field.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

interface ParsedEvent {
  id: string
  createdAt: string
  actorEmail: string
  actorName: string
  action: string
  targetType: string
  targetId: string
  ip: string
  metadata: string
}

function parseExport(body: string): ParsedEvent[] {
  const rows = parseCsv(body)
  const header = rows.shift() ?? []
  expect(header).toEqual(AUDIT_EXPORT_CSV_HEADER.split(','))
  return rows.map((fields) => {
    expect(fields).toHaveLength(header.length)
    return {
      id: fields[0] ?? '',
      createdAt: fields[1] ?? '',
      actorEmail: fields[2] ?? '',
      actorName: fields[3] ?? '',
      action: fields[4] ?? '',
      targetType: fields[5] ?? '',
      targetId: fields[6] ?? '',
      ip: fields[7] ?? '',
      metadata: fields[8] ?? '',
    }
  })
}

/* ------------------------------------------------------------------------- */
/* Environment helpers                                                       */
/* ------------------------------------------------------------------------- */

const MANAGED_ENV = [
  'COOKIE_SECURE',
  'PUBLIC_URL',
  AUDIT_RETENTION_DAYS_ENV,
] as const

function snapshotEnv(): Record<string, string | undefined> {
  const snapshot: Record<string, string | undefined> = {}
  for (const name of MANAGED_ENV) snapshot[name] = process.env[name]
  return snapshot
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const name of MANAGED_ENV) {
    const value = snapshot[name]
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

const DAY = (ms: number): string => new Date(ms).toISOString()
const DAY_ONLY = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

/* ------------------------------------------------------------------------- */
/* CSV export                                                                */
/* ------------------------------------------------------------------------- */

describe('CSV spreadsheet safety', () => {
  it('neutralises formula prefixes before applying RFC 4180 quoting', () => {
    expect(csvField('=HYPERLINK("https://evil.example")')).toBe(
      '"\'=HYPERLINK(""https://evil.example"")"',
    )
    expect(csvField('+1+1')).toBe("'+1+1")
    expect(csvField('@SUM(1,2)')).toBe('"\'@SUM(1,2)"')
    expect(csvField('  =1+1')).toBe("'  =1+1")
    expect(csvField('normal text')).toBe('normal text')
  })
})

describe('GET /api/audit/export.csv', () => {
  let app: FastifyInstance
  let db: Db
  let savedEnv: Record<string, string | undefined>

  beforeEach(async () => {
    savedEnv = snapshotEnv()
    restoreEnv({})
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db)
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    restoreEnv(savedEnv)
    resetRateLimits()
  })

  it('requires a session and is restricted to owners/admins', async () => {
    const anonymous = await exportCsv(app, null)
    expect(anonymous.status).toBe(401)

    const owner = await registerUser(app, 'owner@example.com', 'Owner')
    const member = await registerUser(app, 'member@example.com', 'Member')
    await moveMembership(db, member, owner.orgId, 'member')

    const asMember = await exportCsv(app, member.cookie)
    expect(asMember.status).toBe(403)
    expect(JSON.parse(asMember.body)).toMatchObject({ error: expect.stringContaining('owner') })

    // A member 403 is not an export: no audit.export row is written.
    const attempted = await db.get<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM audit_events WHERE action = $1 AND org_id = $2`,
      [AUDIT_ACTIONS.auditExport, owner.orgId],
    )
    expect(attempted?.count).toBe(0)

    const asOwner = await exportCsv(app, owner.cookie)
    expect(asOwner.status).toBe(200)

    // Promoting the membership to admin is enough for the same session.
    await moveMembership(db, member, owner.orgId, 'admin')
    const asAdmin = await exportCsv(app, member.cookie)
    expect(asAdmin.status).toBe(200)
    expect(parseExport(asAdmin.body).every((event) => event.action !== '')).toBe(true)
  })

  it('sends an RFC 4180 CSV attachment with the expected header and compact metadata', async () => {
    const owner = await registerUser(app, 'csv@example.com', 'Csv Owner')
    const { status, body, headers } = await exportCsv(app, owner.cookie)

    expect(status).toBe(200)
    expect(String(headers['content-type'] ?? '')).toContain('text/csv')
    expect(String(headers['content-disposition'] ?? '')).toBe('attachment; filename="audit-export.csv"')

    // Header line first, CRLF terminators, trailing CRLF after the last record.
    expect(body.startsWith(`${AUDIT_EXPORT_CSV_HEADER}\r\n`)).toBe(true)
    expect(body.endsWith('\r\n')).toBe(true)

    const events = parseExport(body)
    const registration = events.find((event) => event.action === AUDIT_ACTIONS.register)
    expect(registration).toBeDefined()
    expect(registration?.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(registration?.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(registration?.actorEmail).toBe(owner.email)
    expect(registration?.actorName).toBe('Csv Owner')
    expect(registration?.targetType).toBe('user')
    expect(registration?.targetId).toBe(owner.id)
    expect(registration?.ip).toBe('127.0.0.1')

    // Metadata is compact JSON (no whitespace) and round-trips through the CSV.
    expect(registration?.metadata).toBe(JSON.stringify({ email: owner.email, name: 'Csv Owner' }))
    expect(JSON.parse(registration?.metadata ?? '{}')).toEqual({
      email: owner.email,
      name: 'Csv Owner',
    })
  })

  it('escapes commas, quotes, CRLF and doubled quotes (RFC 4180)', async () => {
    const owner = await registerUser(app, 'escape@example.com', 'Escape')
    await db.run('UPDATE users SET name = $1 WHERE id = $2', ['Doe, "John"', owner.id])
    const created = nowIso()
    const metadata = { note: 'a,b', quoted: 'he said "hi"' }
    await seedEvent(db, {
      orgId: owner.orgId,
      actorUserId: owner.id,
      action: 'test.crlf\r\ninjection',
      targetType: 'thing, "quoted"',
      ip: '10.0.0.1, "quoted"',
      metadata,
      createdAt: created,
    })

    const { body } = await exportCsv(app, owner.cookie)

    // Raw bytes: every special field is quoted and its quotes doubled.
    expect(body).toContain('"Doe, ""John"""')
    expect(body).toContain('"test.crlf\r\ninjection"')
    expect(body).toContain('"10.0.0.1, ""quoted"""')
    const metadataField = `"${JSON.stringify(metadata).replace(/"/g, '""')}"`
    expect(body).toContain(metadataField)

    // ...and it parses back to the original values.
    const injected = parseExport(body).find((event) => event.action === 'test.crlf\r\ninjection')
    expect(injected).toBeDefined()
    expect(injected?.actorName).toBe('Doe, "John"')
    expect(injected?.targetType).toBe('thing, "quoted"')
    expect(injected?.ip).toBe('10.0.0.1, "quoted"')
    expect(JSON.parse(injected?.metadata ?? '{}')).toEqual({
      note: 'a,b',
      quoted: 'he said "hi"',
    })

    // The record count is one header + one row per event (multiline fields do
    // not add rows).
    const rowActions = parseExport(body).map((event) => event.action)
    expect(rowActions.filter((action) => action === 'test.crlf\r\ninjection')).toHaveLength(1)
  })

  it('rejects invalid ISO ranges with 400 and writes no export audit row', async () => {
    const owner = await registerUser(app, 'ranges@example.com', 'Ranges')

    const invalid = [
      'from=not-a-date',
      'to=yesterday',
      'from=2026-13-01',
      'from=2026-02-30',
      'from=2026-02-02&to=2026-02-01',
      'from=2024-01-01&to=2025-06-01',
      'from=2026-01-01T00:00:00Z&to=2026-01-01T00:00:00Z&from=x',
    ]
    for (const raw of invalid) {
      const res = await exportUrl(app, owner.cookie, raw)
      expect(res.status, raw).toBe(400)
      expect(JSON.parse(res.body)).toMatchObject({ error: expect.any(String) })
    }

    const auditExports = await db.get<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM audit_events WHERE action = $1`,
      [AUDIT_ACTIONS.auditExport],
    )
    expect(auditExports?.count).toBe(0)

    // An empty `to=` is an omitted bound, not an invalid one.
    expect((await exportUrl(app, owner.cookie, 'from=2026-01-01&to=')).status).toBe(200)

    // Exactly one calendar year is allowed.
    const exactYear = await exportUrl(app, owner.cookie, 'from=2025-01-01&to=2026-01-01')
    expect(exactYear.status).toBe(200)

    const recorded = await db.get<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM audit_events WHERE action = $1`,
      [AUDIT_ACTIONS.auditExport],
    )
    // The two successful exports are recorded; the rejected ones were not.
    expect(recorded?.count).toBe(2)
  })

  it('filters inclusively by ISO range and orders newest-first', async () => {
    const owner = await registerUser(app, 'filter@example.com', 'Filter')
    const now = Date.now()
    const oldAt = now - 200 * DAY_MS
    const midDay = now - 100 * DAY_MS
    const lateAt = Math.floor(midDay / DAY_MS) * DAY_MS + DAY_MS - 1 // 23:59:59.999Z
    const midAt = lateAt - 999 // 23:59:59.000Z
    const newAt = now - 50 * DAY_MS

    await seedEvent(db, { orgId: owner.orgId, action: 'range.old', createdAt: DAY(oldAt) })
    await seedEvent(db, { orgId: owner.orgId, action: 'range.mid', createdAt: DAY(midAt) })
    await seedEvent(db, { orgId: owner.orgId, action: 'range.late', createdAt: DAY(lateAt) })
    await seedEvent(db, { orgId: owner.orgId, action: 'range.new', createdAt: DAY(newAt) })

    // Rows for the mid day only; the date-only `to` includes the whole day.
    const ranged = await exportCsv(app, owner.cookie, {
      from: DAY_ONLY(now - 150 * DAY_MS),
      to: DAY_ONLY(midDay),
    })
    expect(ranged.status).toBe(200)
    expect(parseExport(ranged.body).map((event) => event.action)).toEqual([
      'range.late',
      'range.mid',
    ])

    // `from` alone keeps everything newer and drops the old row.
    const fromOnly = await exportCsv(app, owner.cookie, { from: DAY_ONLY(now - 60 * DAY_MS) })
    const fromOnlyActions = parseExport(fromOnly.body).map((event) => event.action)
    expect(fromOnlyActions).toContain('range.new')
    expect(fromOnlyActions).not.toContain('range.old')

    // Full ISO timestamps are accepted too.
    const exact = await exportCsv(app, owner.cookie, {
      from: DAY(midAt - 1000),
      to: DAY(midAt),
    })
    expect(parseExport(exact.body).map((event) => event.action)).toEqual(['range.mid'])

    // Whole log is newest-first (range.new, then the two mid-day rows, then old,
    // with the just-written registration event first).
    const all = parseExport((await exportCsv(app, owner.cookie)).body).map((event) => event.action)
    const at = (action: string): number => all.indexOf(action)
    expect(at('range.new')).toBeGreaterThanOrEqual(0)
    expect(at('range.new')).toBeLessThan(at('range.late'))
    expect(at('range.late')).toBeLessThan(at('range.mid'))
    expect(at('range.mid')).toBeLessThan(at('range.old'))
  })

  it('caps the export at 10000 rows', async () => {
    expect(AUDIT_EXPORT_MAX_ROWS).toBe(10_000)
    const owner = await registerUser(app, 'bulk@example.com', 'Bulk')
    const createdAt = DAY(Date.now() - 10 * DAY_MS)
    await db.run(
      `INSERT INTO audit_events
         (id, org_id, actor_user_id, action, target_type, target_id, metadata_json, ip, created_at)
       SELECT 'bulk-' || g, $1, NULL, 'bulk.event', NULL, NULL, NULL, NULL, $3
         FROM generate_series(1, $2::int) AS g`,
      [owner.orgId, 10_005, createdAt],
    )

    const { status, body } = await exportCsv(app, owner.cookie)
    expect(status).toBe(200)
    const events = parseExport(body)
    expect(events).toHaveLength(AUDIT_EXPORT_MAX_ROWS)
    expect(events.every((event) => event.action === 'bulk.event' || event.action === AUDIT_ACTIONS.register)).toBe(true)
  })

  it('is org scoped and records the export in the audit log', async () => {
    const a = await registerUser(app, 'org-a@example.com', 'Alpha')
    const b = await registerUser(app, 'org-b@example.com', 'Beta')
    await seedEvent(db, { orgId: a.orgId, action: 'a.event', createdAt: nowIso() })
    await seedEvent(db, { orgId: b.orgId, action: 'b.event', createdAt: nowIso() })

    const aExport = await exportCsv(app, a.cookie)
    expect(aExport.status).toBe(200)
    const aEvents = parseExport(aExport.body)
    expect(aEvents.some((event) => event.action === 'a.event')).toBe(true)
    expect(aEvents.some((event) => event.action === 'b.event')).toBe(false)
    expect(aEvents.some((event) => event.actorEmail === b.email)).toBe(false)

    const bExport = await exportCsv(app, b.cookie)
    expect(parseExport(bExport.body).some((event) => event.action === 'a.event')).toBe(false)

    // The export itself is audited, org-scoped, with {rowCount, from, to}.
    const exportRow = await db.get<AuditRow>(
      `SELECT * FROM audit_events
        WHERE org_id = $1 AND action = $2
        ORDER BY created_at DESC, ctid DESC
        LIMIT 1`,
      [a.orgId, AUDIT_ACTIONS.auditExport],
    )
    expect(exportRow).toBeDefined()
    expect(exportRow?.actor_user_id).toBe(a.id)
    expect(exportRow?.target_type).toBe('audit_events')
    expect(exportRow?.ip).toBe('127.0.0.1')
    expect(JSON.parse(exportRow?.metadata_json ?? '{}')).toEqual({
      rowCount: aEvents.length,
      from: null,
      to: null,
    })

    // The export event is written after the query, so it is not in the file.
    expect(aEvents.some((event) => event.action === AUDIT_ACTIONS.auditExport)).toBe(false)

    // A ranged export records the normalized bounds.
    const rangeFrom = DAY_ONLY(Date.now() - 200 * DAY_MS)
    const rangeTo = DAY_ONLY(Date.now())
    const ranged = await exportCsv(app, a.cookie, { from: rangeFrom, to: rangeTo })
    expect(ranged.status).toBe(200)
    const rangedRows = parseExport(ranged.body)
    const rangedRow = await db.get<AuditRow>(
      `SELECT * FROM audit_events
        WHERE org_id = $1 AND action = $2
        ORDER BY created_at DESC, ctid DESC
        LIMIT 1`,
      [a.orgId, AUDIT_ACTIONS.auditExport],
    )
    expect(JSON.parse(rangedRow?.metadata_json ?? '{}')).toEqual({
      rowCount: rangedRows.length,
      from: `${rangeFrom}T00:00:00.000Z`,
      to: `${rangeTo}T23:59:59.999Z`,
    })
  })
})

/* ------------------------------------------------------------------------- */
/* Retention                                                                 */
/* ------------------------------------------------------------------------- */

describe('audit retention (pruneAudit)', () => {
  let db: Db
  let savedEnv: Record<string, string | undefined>

  beforeEach(async () => {
    savedEnv = snapshotEnv()
    restoreEnv({})
    db = await createTestDb()
  })

  afterEach(async () => {
    await db.close()
    restoreEnv(savedEnv)
  })

  it('deletes only rows older than the cutoff, across orgs', async () => {
    const orgA = 'org-a'
    const orgB = 'org-b'
    await seedEvent(db, { orgId: orgA, action: 'old.a', createdAt: DAY(Date.now() - 90 * DAY_MS) })
    await seedEvent(db, { orgId: orgB, action: 'old.b', createdAt: DAY(Date.now() - 45 * DAY_MS) })
    await seedEvent(db, { orgId: orgA, action: 'new.a', createdAt: DAY(Date.now() - 5 * DAY_MS) })
    await seedEvent(db, { orgId: orgB, action: 'new.b', createdAt: DAY(Date.now()) })

    const deleted = await pruneAudit(db, 30)
    expect(deleted).toBe(2)

    const remaining = await db.all<{ action: string }>('SELECT action FROM audit_events ORDER BY action')
    expect(remaining.map((row) => row.action)).toEqual(['new.a', 'new.b'])
  })

  it('treats the cutoff as open: rows exactly older than N days go, newer stay', async () => {
    // 30 days + 1 minute old is older than the cutoff; 29 days is not.
    await seedEvent(db, {
      orgId: 'org',
      action: 'just-old',
      createdAt: DAY(Date.now() - (30 * DAY_MS + 60_000)),
    })
    await seedEvent(db, {
      orgId: 'org',
      action: 'fresh',
      createdAt: DAY(Date.now() - 29 * DAY_MS),
    })

    expect(await pruneAudit(db, 30)).toBe(1)
    const rows = await db.all<{ action: string }>('SELECT action FROM audit_events')
    expect(rows.map((row) => row.action)).toEqual(['fresh'])
  })

  it('is disabled by 0, negative and non-finite retention values', async () => {
    await seedEvent(db, { orgId: 'org', action: 'ancient', createdAt: DAY(Date.now() - 3650 * DAY_MS) })

    expect(await pruneAudit(db, 0)).toBe(0)
    expect(await pruneAudit(db, -7)).toBe(0)
    expect(await pruneAudit(db, Number.NaN)).toBe(0)
    expect(await pruneAudit(db, Number.POSITIVE_INFINITY)).toBe(0)
    const rows = await db.all('SELECT 1 AS x FROM audit_events')
    expect(rows).toHaveLength(1)
  })

  it('resolves AUDIT_RETENTION_DAYS and defaults to it when no window is passed', async () => {
    const empty: NodeJS.ProcessEnv = {}
    expect(resolveAuditRetentionDays(empty)).toBe(DEFAULT_AUDIT_RETENTION_DAYS)
    expect(resolveAuditRetentionDays({ [AUDIT_RETENTION_DAYS_ENV]: '' } as NodeJS.ProcessEnv)).toBe(0)
    expect(resolveAuditRetentionDays({ [AUDIT_RETENTION_DAYS_ENV]: '30' } as NodeJS.ProcessEnv)).toBe(30)
    expect(resolveAuditRetentionDays({ [AUDIT_RETENTION_DAYS_ENV]: ' 12 ' } as NodeJS.ProcessEnv)).toBe(12)
    expect(resolveAuditRetentionDays({ [AUDIT_RETENTION_DAYS_ENV]: '0' } as NodeJS.ProcessEnv)).toBe(0)
    expect(resolveAuditRetentionDays({ [AUDIT_RETENTION_DAYS_ENV]: '-5' } as NodeJS.ProcessEnv)).toBe(0)
    expect(resolveAuditRetentionDays({ [AUDIT_RETENTION_DAYS_ENV]: 'forever' } as NodeJS.ProcessEnv)).toBe(0)

    // `pruneAudit(db)` without an explicit window reads the environment.
    process.env[AUDIT_RETENTION_DAYS_ENV] = '1'
    await seedEvent(db, { orgId: 'org', action: 'two-days', createdAt: DAY(Date.now() - 2 * DAY_MS) })
    await seedEvent(db, { orgId: 'org', action: 'today', createdAt: DAY(Date.now()) })
    expect(await pruneAudit(db)).toBe(1)
    const rows = await db.all<{ action: string }>('SELECT action FROM audit_events')
    expect(rows.map((row) => row.action)).toEqual(['today'])
  })
})

/* ------------------------------------------------------------------------- */
/* Secure session cookie                                                     */
/* ------------------------------------------------------------------------- */

describe('session cookie hardening', () => {
  let app: FastifyInstance
  let db: Db
  let savedEnv: Record<string, string | undefined>

  beforeEach(async () => {
    savedEnv = snapshotEnv()
    restoreEnv({})
    resetRateLimits()
    db = await createTestDb()
    app = await buildApp(db)
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    restoreEnv(savedEnv)
    resetRateLimits()
  })

  it('is off by default and on when COOKIE_SECURE=1', async () => {
    expect(isSessionCookieSecure({} as NodeJS.ProcessEnv)).toBe(false)
    expect(serializeSessionCookie('tok', 60)).not.toMatch(/Secure/)

    // Default test traffic: no Secure attribute (plain HTTP keeps working).
    const plain = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'plain@example.com', password: 'password12345', name: 'Plain' },
    })
    expect(plain.statusCode).toBe(200)
    expect(rawSetCookie(plain)).not.toMatch(/Secure/i)

    process.env.COOKIE_SECURE = '1'
    expect(isSessionCookieSecure()).toBe(true)
    expect(serializeSessionCookie('tok', 60)).toMatch(/; Secure$/)

    const secure = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'secure@example.com', password: 'password12345', name: 'Secure' },
    })
    expect(secure.statusCode).toBe(200)
    expect(rawSetCookie(secure)).toMatch(/; Secure/i)
    // Everything else about the cookie is unchanged.
    expect(rawSetCookie(secure)).toMatch(/HttpOnly/i)
    expect(rawSetCookie(secure)).toMatch(/SameSite=Lax/i)
  })

  it('turns Secure on automatically for an https:// PUBLIC_URL', async () => {
    process.env.PUBLIC_URL = 'https://overseeker.example.com'
    expect(isSessionCookieSecure()).toBe(true)
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'https@example.com', password: 'password12345', name: 'Https' },
    })
    expect(rawSetCookie(res)).toMatch(/; Secure/i)

    process.env.PUBLIC_URL = 'http://127.0.0.1:8787'
    expect(isSessionCookieSecure()).toBe(false)
    const httpRes = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email: 'http@example.com', password: 'password12345', name: 'Http' },
    })
    expect(rawSetCookie(httpRes)).not.toMatch(/Secure/i)
  })

  it('honours COOKIE_SECURE=0 as "no explicit override" (PUBLIC_URL decides)', async () => {
    process.env.COOKIE_SECURE = '0'
    process.env.PUBLIC_URL = 'http://localhost:8787'
    expect(isSessionCookieSecure()).toBe(false)

    process.env.COOKIE_SECURE = '0'
    process.env.PUBLIC_URL = 'https://localhost:8787'
    expect(isSessionCookieSecure()).toBe(true)
  })
})
