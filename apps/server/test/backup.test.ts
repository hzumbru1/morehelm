/**
 * Hub backup / restore tests. Isolated in-memory PGlite only — the live hub
 * is never involved. Covers: round-trip (seed incl. a sealed secret -> backup
 * -> mutate -> restore -> identical, secret still decryptable with the same
 * key), bad archives rejected with live data intact, non-admin forbidden,
 * schema-version mismatch, confirmation gate, session invalidation.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { SCHEMA_VERSION } from '../src/db.js'
import {
  DEFAULT_RESTORE_BODY_LIMIT,
  RESTORE_BODY_LIMIT_ENV,
  registerBackupRoutes,
  resolveRestoreBodyLimit,
} from '../src/routes/backup.js'
import { exportBackup, normalizeBackupValue, restoreBackup, validateBackup } from '../src/backup.js'
import { appendRichArtifactVersion, createRichArtifact } from '../src/rich-artifacts.js'
import { MAX_RICH_ARTIFACT_CONTENT_LENGTH } from '@overseeker/shared'
import { decryptInstanceSecret, encryptInstanceSecret } from '../src/settings.js'

const KEY = randomBytes(32)
let db: Db
let app: FastifyInstance
let adminCookie = ''
let adminOrgId = ''
let sealed = ''

async function buildApp(): Promise<FastifyInstance> {
  const next = Fastify()
  await next.register(cookie)
  registerAuthRoutes(next, db)
  registerBackupRoutes(next, db)
  await next.ready()
  return next
}
function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}
async function register(email: string, name: string): Promise<{ cookie: string; orgId: string; id: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/register', payload: { email, password: 'password12345', name } })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { cookie: sessionCookie(res), orgId: body.org.id, id: body.user.id }
}
async function download(c: string): Promise<{ status: number; archive: any }> {
  // #68: download is a POST carrying fresh re-authentication.
  const res = await app.inject({ method: 'POST', url: '/api/admin/backup', headers: { cookie: c }, payload: { password: 'password12345' } })
  return { status: res.statusCode, archive: res.statusCode === 200 ? JSON.parse(res.body) : null }
}
async function restore(c: string, payload: unknown): Promise<{ status: number; body: any }> {
  const withReauth = payload !== null && typeof payload === 'object' ? { password: 'password12345', ...(payload as any) } : payload
  const res = await app.inject({ method: 'POST', url: '/api/admin/backup/restore', headers: { cookie: c }, payload: withReauth as any })
  return { status: res.statusCode, body: (() => { try { return JSON.parse(res.body) } catch { return res.body } })() }
}
async function deviceCount(): Promise<number> {
  const rows = await db.all<{ n: string }>("SELECT COUNT(*)::text AS n FROM devices")
  return Number(rows[0].n)
}

beforeEach(async () => {
  // The hub restoring its own backup runs with its key configured: the
  // seeded secret is sealed under KEY, so the restore-time key check
  // (assertBackupSecretsReadable) must see that same key in the env.
  process.env.INSTANCE_SECRET_KEY = KEY.toString('hex')
  db = await createTestDb()
  app = await buildApp()
  resetRateLimits()
  const admin = await register('admin@example.com', 'Admin')
  adminCookie = admin.cookie
  adminOrgId = admin.orgId
  sealed = encryptInstanceSecret('synthetic-secret-value', KEY)
  await db.run('INSERT INTO instance_settings (key, value_json, updated_at) VALUES ($1,$2,$3)',
    ['test.sealed', JSON.stringify({ secretCiphertext: sealed }), new Date().toISOString()])
  await db.run('INSERT INTO devices (id, org_id, name, kind, status, capabilities_json, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    ['dev-1', adminOrgId, 'Synthetic Device', 'open-terminal', 'offline', '{}', new Date().toISOString()])
})
afterEach(async () => {
  await app.close()
  await db.close()
  delete process.env.INSTANCE_SECRET_KEY
})

describe('hub backup / restore', () => {
  it('round-trip: backup -> mutate -> restore -> identical, sealed secret intact', async () => {
    const { status, archive } = await download(adminCookie)
    expect(status).toBe(200)
    expect(archive.format).toBe('overseeker-backup')
    expect(archive.manifest.schemaVersion).toBe(SCHEMA_VERSION)
    expect(JSON.stringify(archive)).not.toContain(KEY.toString('hex'))
    expect(JSON.stringify(archive)).not.toContain('synthetic-secret-value')
    expect(JSON.stringify(archive)).toContain(sealed)
    // mutate live data
    await db.run("DELETE FROM devices WHERE id='dev-1'")
    await db.run("UPDATE instance_settings SET value_json=$1 WHERE key='test.sealed'", [JSON.stringify({ secretCiphertext: 'changed' })])
    expect(await deviceCount()).toBe(0)
    const res = await restore(adminCookie, { confirmation: 'RESTORE', archive })
    expect(res.status).toBe(200)
    expect(res.body.sessionsInvalidated).toBe(true)
    expect(await deviceCount()).toBe(1)
    const row = await db.get<{ value_json: string }>("SELECT value_json FROM instance_settings WHERE key='test.sealed'")
    const parsed = JSON.parse(row!.value_json) as { secretCiphertext: string }
    expect(parsed.secretCiphertext).toBe(sealed)
    expect(decryptInstanceSecret(parsed.secretCiphertext, KEY)).toBe('synthetic-secret-value')
    // sessions invalidated: the pre-restore cookie no longer authenticates
    const after = await download(adminCookie)
    expect(after.status).toBe(401)
    // audit rows for download + restore exist in restored db
    const audits = await db.all<{ action: string }>("SELECT action FROM audit_events WHERE action LIKE 'backup.%'")
    expect(audits.map((a) => a.action)).toContain('backup.restore')
  })

  it('non-admin gets 403, anonymous 401, on both routes', async () => {
    const other = await register('other@example.com', 'Other')
    expect((await download(other.cookie)).status).toBe(403)
    expect((await restore(other.cookie, { confirmation: 'RESTORE', archive: {} })).status).toBe(403)
    expect((await download('')).status).toBe(401)
  })

  it('missing/wrong confirmation is rejected and data stays intact', async () => {
    const { archive } = await download(adminCookie)
    expect((await restore(adminCookie, { archive })).status).toBe(400)
    expect((await restore(adminCookie, { confirmation: 'yes', archive })).status).toBe(400)
    expect(await deviceCount()).toBe(1)
  })

  it('bad archives are rejected with live data intact', async () => {
    const { archive } = await download(adminCookie)
    const cases: Array<[string, unknown]> = [
      ['wrong format', { ...archive, format: 'nope' }],
      ['wrong formatVersion', { ...archive, formatVersion: 99 }],
      // #68: an older schema version is no longer an error (see fix68 tests);
      // a nonsensical one still is.
      ['schema version garbage', { ...archive, manifest: { ...archive.manifest, schemaVersion: 'seventeen' } }],
      ['schema too new', { ...archive, manifest: { ...archive.manifest, schemaVersion: '999' } }],
      ['unknown table', { ...archive, tables: { ...archive.tables, evil_table: [] } }],
      ['missing table', { ...archive, tables: Object.fromEntries(Object.entries(archive.tables).filter(([k]) => k !== 'devices')) }],
      ['truncated rows', { ...archive, tables: { ...archive.tables, devices: [{ id: 'dev-1' }] } }],
      ['unknown column', { ...archive, tables: { ...archive.tables, devices: archive.tables.devices.map((r: any) => ({ ...r, hacker: 'x' })) } }],
      ['wrong type', { ...archive, tables: { ...archive.tables, devices: archive.tables.devices.map((r: any) => ({ ...r, name: 42 })) } }],
      ['not an object', 'garbage'],
      ['null', null],
    ]
    for (const [label, bad] of cases) {
      const res = await restore(adminCookie, { confirmation: 'RESTORE', archive: bad })
      expect(res.status, label).toBe(400)
      expect(await deviceCount(), label).toBe(1)
    }
    // corrupt bytes: unparseable JSON body never reaches the handler
    const res = await app.inject({ method: 'POST', url: '/api/admin/backup/restore', headers: { cookie: adminCookie, 'content-type': 'application/json' }, payload: '{"format": broken' })
    expect(res.statusCode).toBe(400)
    expect(await deviceCount()).toBe(1)
  })

  it('a mid-import failure (duplicate PK inside archive) rolls back fully', async () => {
    const { archive } = await download(adminCookie)
    const dup = { ...archive, tables: { ...archive.tables, devices: [...archive.tables.devices, ...archive.tables.devices] } }
    const res = await restore(adminCookie, { confirmation: 'RESTORE', archive: dup })
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(await deviceCount()).toBe(1)
    const row = await db.get<{ value_json: string }>("SELECT value_json FROM instance_settings WHERE key='test.sealed'")
    expect(JSON.parse(row!.value_json).secretCiphertext).toBe(sealed)
  })

  it('restore is refused when the backup was sealed under a different key', async () => {
    const { archive } = await download(adminCookie)
    // This hub now runs with a DIFFERENT key than the one that sealed the
    // backup: the restore must fail loudly BEFORE overwriting live state,
    // not land silently-unreadable secrets.
    process.env.INSTANCE_SECRET_KEY = randomBytes(32).toString('hex')
    const res = await restore(adminCookie, { confirmation: 'RESTORE', archive })
    expect(res.status).toBe(400)
    expect(JSON.stringify(res.body)).toContain('INSTANCE_SECRET_KEY')
    expect(await deviceCount()).toBe(1)
    const row = await db.get<{ value_json: string }>("SELECT value_json FROM instance_settings WHERE key='test.sealed'")
    expect(JSON.parse(row!.value_json).secretCiphertext).toBe(sealed)
  })

  it('restore is refused when the backup has sealed secrets but no key is configured', async () => {
    const { archive } = await download(adminCookie)
    delete process.env.INSTANCE_SECRET_KEY
    const res = await restore(adminCookie, { confirmation: 'RESTORE', archive })
    expect(res.status).toBe(400)
    expect(JSON.stringify(res.body)).toContain('INSTANCE_SECRET_KEY')
    expect(await deviceCount()).toBe(1)
  })
})

describe('artifact-bearing backups (C8/C9)', () => {
  type MutableArchive = { tables: Record<string, Array<Record<string, unknown>>> }

  it('restores rich artifacts with all their versions (C8)', async () => {
    // The pre-C8 backup verification predated rich artifacts, so no
    // round-trip ever exercised them — and restore inserted tables in
    // alphabetical order, rich_artifact_versions BEFORE the
    // rich_artifacts rows its foreign key references, so every
    // artifact-bearing backup failed and rolled back. This is the
    // missing regression.
    const created = await createRichArtifact(db, {
      orgId: adminOrgId,
      kind: 'document',
      title: 'Round trip',
      content: '# first',
      origin: 'user',
      createdBy: null,
    })
    expect(created).not.toBeNull()
    await appendRichArtifactVersion(db, adminOrgId, created!.id, '# second', null)

    const archive = await exportBackup(db)
    const target = await createTestDb()
    try {
      const validated = await validateBackup(target, archive)
      const result = await restoreBackup(target, validated)
      expect(result.rows).toBeGreaterThan(0)
      const artifact = await target.get<{ current_version: number; title: string }>(
        'SELECT current_version, title FROM rich_artifacts WHERE id = $1',
        [created!.id],
      )
      expect(artifact).toMatchObject({ current_version: 2, title: 'Round trip' })
      const versions = await target.all<{ version: number; content: string }>(
        'SELECT version, content FROM rich_artifact_versions WHERE artifact_id = $1 ORDER BY version',
        [created!.id],
      )
      expect(versions).toEqual([
        { version: 1, content: '# first' },
        { version: 2, content: '# second' },
      ])
    } finally {
      await target.close()
    }
  })

  it('rejects an archive whose artifact version exceeds the content limit (C9)', async () => {
    // The artifact write path caps a version at
    // MAX_RICH_ARTIFACT_CONTENT_LENGTH; restore used to accept up to
    // the generic 5M backup cap, importing state the product itself
    // would never store.
    await createRichArtifact(db, {
      orgId: adminOrgId,
      kind: 'document',
      title: 'Oversize',
      content: 'small',
      origin: 'user',
      createdBy: null,
    })
    const archive = (await exportBackup(db)) as unknown as MutableArchive
    archive.tables.rich_artifact_versions![0]!.content = 'x'.repeat(
      MAX_RICH_ARTIFACT_CONTENT_LENGTH + 1,
    )
    await expect(validateBackup(db, archive)).rejects.toThrow(/not storable artifact content/)
  })

  it('rejects an archive whose sheet exceeds the column limit (C9)', async () => {
    await createRichArtifact(db, {
      orgId: adminOrgId,
      kind: 'sheet',
      title: 'Wide grid',
      content: 'a,b\n1,2',
      origin: 'user',
      createdBy: null,
    })
    const archive = (await exportBackup(db)) as unknown as MutableArchive
    archive.tables.rich_artifact_versions![0]!.content = Array.from(
      { length: 150 },
      (_, i) => `c${i}`,
    ).join(',')
    await expect(validateBackup(db, archive)).rejects.toThrow(/not storable artifact content/)
    await expect(validateBackup(db, archive)).rejects.toThrow(/more than 100 columns/)
  })

  it('rejects an archive with an unknown artifact kind (C9)', async () => {
    await createRichArtifact(db, {
      orgId: adminOrgId,
      kind: 'document',
      title: 'Kind check',
      content: 'body',
      origin: 'user',
      createdBy: null,
    })
    const archive = (await exportBackup(db)) as unknown as MutableArchive
    archive.tables.rich_artifacts![0]!.kind = 'spreadsheet'
    await expect(validateBackup(db, archive)).rejects.toThrow(/unknown kind/)
  })

  it('supports configurable 256 MiB+ restore body limit and decodes Postgres \\x hex BYTEA strings', () => {
    expect(DEFAULT_RESTORE_BODY_LIMIT).toBe(256 * 1024 * 1024)
    expect(resolveRestoreBodyLimit({})).toBe(256 * 1024 * 1024)
    expect(
      resolveRestoreBodyLimit({ [RESTORE_BODY_LIMIT_ENV]: String(512 * 1024 * 1024) }),
    ).toBe(512 * 1024 * 1024)
    // Invalid or sub-1MiB overrides fall back safely to default.
    expect(resolveRestoreBodyLimit({ [RESTORE_BODY_LIMIT_ENV]: 'not-a-number' })).toBe(
      DEFAULT_RESTORE_BODY_LIMIT,
    )
    expect(resolveRestoreBodyLimit({ [RESTORE_BODY_LIMIT_ENV]: '1024' })).toBe(
      DEFAULT_RESTORE_BODY_LIMIT,
    )

    const sample = Buffer.from([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00, 0xff, 0x80])
    expect(normalizeBackupValue(`\\x${sample.toString('hex')}`, 'bytea')).toBe(
      sample.toString('base64'),
    )
    // Text columns that happen to start with \x are preserved verbatim.
    expect(normalizeBackupValue('\\xdeadbeef', 'text')).toBe('\\xdeadbeef')
  })
})
