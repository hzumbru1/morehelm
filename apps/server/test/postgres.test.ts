/**
 * Postgres dialect + migration tests.
 *
 * MoreHelm has a single async Postgres dialect (`src/db.ts`):
 *   - production: a `pg.Pool` when `DATABASE_URL` is `postgres://...`;
 *   - tests/local: embedded in-memory PGlite, same SQL and same facade.
 *
 * These tests pin the parts that are easy to regress when moving off SQLite:
 * driver selection, `?` → `$n` placeholder rewriting, the async Db facade and
 * transactions, the additive `devices.config_json` migration, and full-app
 * two-user isolation on a fresh isolated PGlite database.
 *
 * Run from `apps/server`:
 *   npx vitest run test/postgres.test.ts
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { Pool, type PoolClient } from 'pg'
import type { Conversation, Device, SessionUser } from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import type { Db } from '../src/db.js'
import {
  createDb,
  isPostgresUrl,
  migrate,
  resolveDatabaseUrl,
  SCHEMA_VERSION,
  toPgPlaceholders,
  withTransaction,
} from '../src/db.js'
import { rowToDevice, type DeviceRow } from '../src/routes/devices.js'
import { createTestDb } from './helpers/db.js'

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

interface SchemaMigrationRow {
  version: string
  applied_at: string
}

async function migrationRows(db: Db): Promise<SchemaMigrationRow[]> {
  return db.all<SchemaMigrationRow>(
    'SELECT version, applied_at FROM schema_migrations ORDER BY version',
  )
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function registerUser(
  app: FastifyInstance,
  email: string,
  name: string,
): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password12345', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUser
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

/** Rows of an org-scoped table for one org; used to assert nothing is shared. */
async function orgRows(db: Db, table: string, orgId: string): Promise<number> {
  const row = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE org_id = $1`, [
    orgId,
  ])
  return Number(row?.n ?? 0)
}

describe('postgres dialect', () => {
  it('resolves DATABASE_URL with a :memory: fallback and uses pg only for postgres URLs', () => {
    const previous = process.env.DATABASE_URL
    try {
      delete process.env.DATABASE_URL
      expect(resolveDatabaseUrl()).toBe(':memory:')
      expect(resolveDatabaseUrl('')).toBe(':memory:')
      expect(resolveDatabaseUrl('   ')).toBe(':memory:')
      expect(resolveDatabaseUrl(null)).toBe(':memory:')

      expect(isPostgresUrl(':memory:')).toBe(false)
      expect(isPostgresUrl('')).toBe(false)
      expect(isPostgresUrl('postgres://user:pass@localhost:5432/morehelm')).toBe(true)
      expect(isPostgresUrl('postgresql://localhost/morehelm')).toBe(true)
      expect(isPostgresUrl('POSTGRESQL://localhost/morehelm')).toBe(true)

      process.env.DATABASE_URL = 'postgres://env-host/morehelm'
      expect(resolveDatabaseUrl()).toBe('postgres://env-host/morehelm')
      // An explicit argument (even with whitespace) wins over the environment.
      expect(resolveDatabaseUrl('  postgres://explicit-host/db  ')).toBe(
        'postgres://explicit-host/db',
      )
      // null/undefined fall through to the environment.
      expect(resolveDatabaseUrl(null)).toBe('postgres://env-host/morehelm')
      expect(resolveDatabaseUrl(undefined)).toBe('postgres://env-host/morehelm')
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = previous
    }
  })

  it('rewrites ? placeholders to $n and leaves quoted text untouched', () => {
    expect(toPgPlaceholders('SELECT * FROM t WHERE a = ? AND b = ?')).toBe(
      'SELECT * FROM t WHERE a = $1 AND b = $2',
    )
    // Already-Postgres SQL passes through unchanged.
    expect(toPgPlaceholders('SELECT $1, $2 FROM t WHERE id = $3')).toBe(
      'SELECT $1, $2 FROM t WHERE id = $3',
    )
    // String literals (including escaped quotes) and identifiers are not rewritten.
    expect(toPgPlaceholders(`SELECT '?' AS q, "odd?column" FROM t WHERE id = ?`)).toBe(
      `SELECT '?' AS q, "odd?column" FROM t WHERE id = $1`,
    )
    expect(toPgPlaceholders(`SELECT 'it''s ?' AS q FROM t WHERE id = ?`)).toBe(
      `SELECT 'it''s ?' AS q FROM t WHERE id = $1`,
    )
    expect(toPgPlaceholders('SELECT 1')).toBe('SELECT 1')
  })

  it('exposes the async facade over PGlite, including ? placeholders and exec', async () => {
    const db = await createDb(':memory:')
    try {
      expect(db.dialect).toBe('postgres')

      const now = new Date().toISOString()
      const inserted = await db.run(
        'INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)',
        ['u1', 'u1@example.com', 'User One', 'scrypt$fake', now],
      )
      expect(inserted).toBe(1)

      const row = await db.get<{ id: string; name: string }>(
        'SELECT id, name FROM users WHERE id = $1',
        ['u1'],
      )
      expect(row).toEqual({ id: 'u1', name: 'User One' })
      expect(await db.all('SELECT id FROM users')).toHaveLength(1)
      expect(await db.query('SELECT id FROM users WHERE email = ?', ['u1@example.com'])).toHaveLength(
        1,
      )

      // `get` returns undefined for a miss; `run` reports updated rows.
      expect(await db.get('SELECT id FROM users WHERE id = $1', ['missing'])).toBeUndefined()
      expect(await db.run('UPDATE users SET name = $1 WHERE id = $2', ['Renamed', 'u1'])).toBe(1)
      expect((await db.get<{ name: string }>('SELECT name FROM users WHERE id = $1', ['u1']))?.name).toBe(
        'Renamed',
      )

      // `exec` runs multi-statement DDL, as the schema migration needs.
      await db.exec('CREATE TABLE IF NOT EXISTS dialect_probe (id TEXT PRIMARY KEY);')
      await db.exec('CREATE TABLE IF NOT EXISTS dialect_probe (id TEXT PRIMARY KEY);')
      const columns = await db.all<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'dialect_probe'`,
      )
      expect(columns.map((column) => column.column_name)).toContain('id')
    } finally {
      await db.close()
    }
  })

  it('commits a successful transaction and rolls a failed one back', async () => {
    const db = await createTestDb()
    try {
      await withTransaction(db, async (tx) => {
        await tx.run(
          'INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)',
          ['committed', 'committed@example.com', 'Committed', 'scrypt$fake', new Date().toISOString()],
        )
      })
      expect(await db.get('SELECT id FROM users WHERE id = $1', ['committed'])).toBeDefined()

      await expect(
        withTransaction(db, async (tx) => {
          await tx.run(
            'INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)',
            [
              'rolled-back',
              'rolled-back@example.com',
              'Rolled Back',
              'scrypt$fake',
              new Date().toISOString(),
            ],
          )
          throw new Error('rollback me')
        }),
      ).rejects.toThrow('rollback me')
      expect(await db.get('SELECT id FROM users WHERE id = $1', ['rolled-back'])).toBeUndefined()
    } finally {
      await db.close()
    }
  })

  it('upgrades a v63 database, adding the project commands and open runs', async () => {
    const db = await createDb(':memory:')
    try {
      await db.exec('DROP TABLE open_runs')
      await db.exec('ALTER TABLE projects DROP COLUMN commands_json')
      await db.run("DELETE FROM schema_migrations WHERE version = $1", [SCHEMA_VERSION])
      expect((await migrationRows(db)).map((row) => row.version)).toEqual(['42', '63'])
      await migrate(db)
      expect((await migrationRows(db)).map((row) => row.version)).toEqual(['42', '63', SCHEMA_VERSION])
      expect(await db.all('SELECT commands_json FROM projects')).toEqual([])
      expect(await db.all('SELECT run_id FROM open_runs')).toEqual([])
    } finally {
      await db.close()
    }
  })

  it('records the current schema version once across repeated migrations', async () => {
    const db = await createDb(':memory:')
    try {
      expect(SCHEMA_VERSION).toBe('75')
      const initial = await migrationRows(db)
      // The v42 legacy-repair marker rides beside the current version:
      // the repair gates on its literal, so a later bump keeps both rows.
      expect(initial.map((row) => row.version)).toEqual(['42', '63', SCHEMA_VERSION])
      expect(initial[2]).toMatchObject({
        version: SCHEMA_VERSION,
        applied_at: expect.any(String),
      })
      expect(Date.parse(initial[2]?.applied_at ?? '')).not.toBeNaN()

      await migrate(db)
      await migrate(db)

      // ON CONFLICT preserves the original successful application timestamp.
      expect(await migrationRows(db)).toEqual(initial)
    } finally {
      await db.close()
    }
  })

  it('upgrades a v1 database with durable OIDC identities and preserves existing rows', async () => {
    const db = await createDb(':memory:')
    try {
      const now = new Date().toISOString()
      await db.run(
        'INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)',
        ['legacy-user', 'legacy-user@example.com', 'Legacy User', 'oidc$sso-only', now],
      )
      // Recreate the relevant v1 state: schema version 1, application data, and
      // no identity table. Migration must be additive and leave the v1 marker.
      await db.exec(`
        DROP TABLE oidc_identities;
        DELETE FROM schema_migrations;
        INSERT INTO schema_migrations (version, applied_at) VALUES ('1', '${now}');
      `)

      await migrate(db)
      await migrate(db)

      expect((await migrationRows(db)).map((row) => row.version)).toEqual(['1', '42', '63', '75'])
      expect(await db.get('SELECT id FROM users WHERE id = $1', ['legacy-user'])).toBeDefined()
      const columns = await db.all<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'oidc_identities'
          ORDER BY ordinal_position`,
      )
      expect(columns.map((column) => column.column_name)).toEqual([
        'issuer',
        'subject',
        'user_id',
        'created_at',
      ])
      const indexes = await db.all<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes
          WHERE schemaname = 'public' AND tablename = 'oidc_identities'`,
      )
      expect(indexes.map((index) => index.indexname)).toContain('idx_oidc_identities_user')

      await db.run(
        `INSERT INTO oidc_identities (issuer, subject, user_id, created_at)
         VALUES ($1, $2, $3, $4)`,
        ['https://issuer.example.com', 'legacy-subject', 'legacy-user', now],
      )
      await migrate(db)
      expect(
        await db.get<{ user_id: string }>(
          'SELECT user_id FROM oidc_identities WHERE issuer = $1 AND subject = $2',
          ['https://issuer.example.com', 'legacy-subject'],
        ),
      ).toEqual({ user_id: 'legacy-user' })
      await expect(
        db.run(
          `INSERT INTO oidc_identities (issuer, subject, user_id, created_at)
           VALUES ($1, $2, $3, $4)`,
          ['https://issuer.example.com', 'legacy-subject', 'someone-else', now],
        ),
      ).rejects.toMatchObject({ code: '23505' })
    } finally {
      await db.close()
    }
  })

  it('uses pg_advisory_xact_lock inside network Postgres migration transactions', async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = []
    let releases = 0
    const client = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params })
        return { rows: [], rowCount: 1 }
      },
      release: () => {
        releases += 1
      },
    }
    const connectSpy = vi.spyOn(Pool.prototype, 'connect').mockImplementation(
      (() => Promise.resolve(client as unknown as PoolClient)) as unknown as Pool['connect'],
    )
    const endSpy = vi.spyOn(Pool.prototype, 'end').mockResolvedValue()
    let db: Db | undefined
    try {
      db = await createDb('postgres://morehelm.invalid/test')
      await migrate(db)

      // createDb() and the explicit migrate() each use one client/transaction.
      // Per migration: BEGIN, advisory lock, schema script, the #58 SCIM
      // group collision scan, the case-insensitive index it makes safe, the
      // overlong artifact-title scan (its cap runs in JavaScript, where
      // UTF-16 units live), the #59 legacy-row repair (this fake
      // never returns the v42 marker, so the one-time pass runs in
      // both transactions), the version marker, COMMIT. Transactions
      // are located by their BEGIN rather than counted, so the next
      // repair pass doesn't break a test about locking.
      const offsets = calls.flatMap((call, i) => (call.sql === 'BEGIN' ? [i] : []))
      expect(offsets).toHaveLength(2)
      for (const [n, offset] of offsets.entries()) {
        const end = offsets[n + 1] ?? calls.length
        expect(calls[offset]?.sql).toBe('BEGIN')
        expect(calls[offset + 1]?.sql).toContain('pg_advisory_xact_lock')
        expect(calls[offset + 1]?.params).toHaveLength(2)
        expect(calls[offset + 2]?.sql).toContain(
          'CREATE TABLE IF NOT EXISTS schema_migrations',
        )
        expect(calls[offset + 2]?.sql).toContain('CREATE TABLE IF NOT EXISTS users')
        expect(calls[offset + 2]?.sql).toContain('CREATE TABLE IF NOT EXISTS oidc_identities')
        expect(calls[offset + 2]?.sql).toContain('idx_oidc_identities_user')
        // #58: colliding SCIM groups are reconciled before the unique index
        // that would otherwise fail the whole startup transaction, and the
        // schema script itself must not create that index early.
        expect(calls[offset + 2]?.sql).not.toContain(
          'CREATE UNIQUE INDEX IF NOT EXISTS idx_scim_groups_org_lower_name',
        )
        expect(calls[offset + 3]?.sql).toContain('LOWER(g.display_name)')
        expect(calls[offset + 4]?.sql).toContain('idx_scim_groups_org_lower_name')
        expect(calls[offset + 5]?.sql).toContain('FROM rich_artifacts WHERE LENGTH(title)')
        expect(calls[offset + 6]?.sql).toContain('schema_migrations WHERE version')
        expect(calls[end - 2]?.sql).toContain('INSERT INTO schema_migrations')
        expect(calls[end - 2]?.params?.[0]).toBe(SCHEMA_VERSION)
        expect(calls[end - 1]?.sql).toBe('COMMIT')
      }
      expect(releases).toBe(2)
    } finally {
      if (db) await db.close()
      connectSpy.mockRestore()
      endSpy.mockRestore()
    }
  })

  it('serialises concurrent PGlite migrations and records only one version', async () => {
    const db = await createDb(':memory:')
    try {
      await db.run(
        'INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)',
        ['existing', 'existing@example.com', 'Existing', 'scrypt$fake', new Date().toISOString()],
      )
      // Simulate an unversioned legacy database and leave real schema work for
      // every concurrent call. Only application-independent metadata is dropped.
      await db.exec(`
        ALTER TABLE devices DROP COLUMN IF EXISTS config_json;
        DROP TABLE oidc_identities;
        DROP TABLE schema_migrations;
      `)

      await Promise.all(Array.from({ length: 6 }, () => migrate(db)))

      expect((await migrationRows(db)).map((row) => row.version)).toEqual(['42', '63', SCHEMA_VERSION])
      expect(await db.get('SELECT id FROM users WHERE id = $1', ['existing'])).toBeDefined()
      const columns = await db.all<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'devices'`,
      )
      expect(columns.map((column) => column.column_name)).toContain('config_json')
      expect(
        await db.get(
          `SELECT 1 AS x FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = 'oidc_identities'`,
        ),
      ).toBeDefined()
    } finally {
      await db.close()
    }
  })

  it('rolls back PGlite schema changes and the version marker on failure', async () => {
    const db = await createDb(':memory:')
    try {
      await db.exec(`
        ALTER TABLE devices DROP COLUMN IF EXISTS config_json;
        DROP TABLE oidc_identities;
        DELETE FROM schema_migrations;
        ALTER TABLE schema_migrations
          ADD CONSTRAINT reject_current_schema_version
          CHECK (version <> '${SCHEMA_VERSION}');
      `)

      // The multi-statement schema succeeds far enough to restore config_json,
      // then the marker insert violates this test-only constraint. Native
      // PGlite transaction exec must roll the schema work back as well.
      await expect(migrate(db)).rejects.toThrow('reject_current_schema_version')

      expect(await migrationRows(db)).toEqual([])
      const columns = await db.all<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'devices'`,
      )
      expect(columns.map((column) => column.column_name)).not.toContain('config_json')
      expect(
        await db.get(
          `SELECT 1 AS x FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = 'oidc_identities'`,
        ),
      ).toBeUndefined()
    } finally {
      await db.close()
    }
  })

  it('migrate() adds devices.config_json to a legacy schema and keeps existing rows', async () => {
    const db = await createDb(':memory:')
    try {
      // Simulate a database created before remote device settings and schema
      // versioning existed. Dropping only the metadata table leaves all legacy
      // application tables/rows available to the migration.
      await db.exec(`
        ALTER TABLE devices DROP COLUMN IF EXISTS config_json;
        DROP TABLE schema_migrations;
      `)
      const columnsBefore = await db.all<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'devices'`,
      )
      expect(columnsBefore.map((column) => column.column_name)).not.toContain('config_json')

      await db.run(
        `INSERT INTO devices (id, org_id, name, kind, status, capabilities_json, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          'legacy-1',
          'org-1',
          'old mac',
          'local',
          'online',
          '{"terminal":true,"files":true,"harnesses":[]}',
          '2026-01-01T00:00:00.000Z',
        ],
      )

      await migrate(db)
      await migrate(db) // idempotent: a second start must not fail

      const versions = await migrationRows(db)
      expect(versions.map((row) => row.version)).toEqual(['42', '63', SCHEMA_VERSION])

      const columnsAfter = await db.all<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'devices'`,
      )
      expect(columnsAfter.map((column) => column.column_name)).toContain('config_json')

      // The legacy row is preserved and reads as an unconfigured device.
      const legacy = await db.get<DeviceRow>('SELECT * FROM devices WHERE id = $1', ['legacy-1'])
      expect(legacy).toBeDefined()
      expect(legacy?.name).toBe('old mac')
      expect(legacy?.config_json).toBeNull()
      const device = rowToDevice(legacy as DeviceRow)
      expect(device).not.toHaveProperty('config')
      expect(device).not.toHaveProperty('hasToken')

      // A legacy open-terminal row without settings is returned as unconfigured.
      await db.run(
        `INSERT INTO devices (id, org_id, name, kind, status, capabilities_json, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          'legacy-2',
          'org-1',
          'old remote',
          'open-terminal',
          'unknown',
          '{"terminal":true,"files":true,"browser":true,"desktop":true,"harnesses":[]}',
          '2026-01-01T00:00:00.000Z',
        ],
      )
      const remote = await db.get<DeviceRow>('SELECT * FROM devices WHERE id = $1', ['legacy-2'])
      expect(rowToDevice(remote as DeviceRow)).toMatchObject({ config: {}, hasToken: false })
    } finally {
      await db.close()
    }
  })
})

describe('postgres isolation', () => {
  let app: FastifyInstance | null = null
  let db: Db | null = null

  afterEach(async () => {
    if (app) await app.close()
    if (db) await db.close()
    app = null
    db = null
  })

  it('keeps separate PGlite databases isolated', async () => {
    const dbA = await createTestDb()
    const dbB = await createTestDb()
    try {
      await dbA.run(
        'INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)',
        ['only-in-a', 'only@a.test', 'Only A', 'scrypt$fake', new Date().toISOString()],
      )
      expect(await dbA.all('SELECT id FROM users')).toHaveLength(1)
      expect(await dbB.all('SELECT id FROM users')).toHaveLength(0)
      expect(
        await dbB.get('SELECT id FROM users WHERE id = $1', ['only-in-a']),
      ).toBeUndefined()
    } finally {
      await dbA.close()
      await dbB.close()
    }
  })

  it('buildApp on an isolated PGlite database keeps two users isolated', async () => {
    db = await createDb(':memory:')
    app = buildApp(db)
    await app.ready()

    const alice = await registerUser(app, 'alice@postgres.test', 'Alice')
    const bob = await registerUser(app, 'bob@postgres.test', 'Bob')
    expect(alice.orgId).not.toBe(bob.orgId)

    // Alice's device + conversation.
    const deviceRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: { name: 'alice-mac', kind: 'local' },
    })
    expect(deviceRes.statusCode).toBe(200)
    const device = deviceRes.json() as Device
    expect(device.orgId).toBe(alice.orgId)

    const conversationRes = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: alice.cookie },
      payload: { deviceId: device.id, harness: 'mock', title: 'alice private' },
    })
    expect(conversationRes.statusCode).toBe(200)
    const conversation = conversationRes.json() as Conversation
    expect(conversation.orgId).toBe(alice.orgId)

    // Bob sees an empty workspace and cannot reach Alice's rows.
    const bobDevices = await app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { cookie: bob.cookie },
    })
    expect(bobDevices.json()).toEqual([])
    const bobConversations = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      headers: { cookie: bob.cookie },
    })
    expect(bobConversations.json()).toEqual([])
    for (const url of [
      `/api/conversations/${conversation.id}`,
      `/api/conversations/${conversation.id}/messages`,
    ]) {
      const res = await app.inject({ method: 'GET', url, headers: { cookie: bob.cookie } })
      expect(res.statusCode).toBe(404)
    }
    const crossDevice = await app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: bob.cookie },
      payload: { deviceId: device.id, harness: 'mock' },
    })
    expect(crossDevice.statusCode).toBe(404)
    const crossUsage = await app.inject({
      method: 'GET',
      url: `/api/usage?conversationId=${conversation.id}`,
      headers: { cookie: bob.cookie },
    })
    expect(crossUsage.statusCode).toBe(404)

    // Alice still sees her own data; nothing leaked into Bob's org.
    const aliceDevices = await app.inject({
      method: 'GET',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
    })
    expect((aliceDevices.json() as Device[]).map((item) => item.id)).toEqual([device.id])
    expect(await orgRows(db, 'devices', alice.orgId)).toBe(1)
    expect(await orgRows(db, 'devices', bob.orgId)).toBe(0)
    expect(await orgRows(db, 'conversations', alice.orgId)).toBe(1)
    expect(await orgRows(db, 'conversations', bob.orgId)).toBe(0)

    // Both users live in the same isolated database with separate orgs.
    const userCount = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')
    expect(Number(userCount?.n)).toBe(2)
    const orgCount = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM orgs')
    expect(Number(orgCount?.n)).toBe(2)
  })
})
