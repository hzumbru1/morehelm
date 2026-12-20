/**
 * Persistent embedded PGlite (`pglite:` URLs) tests.
 *
 * `:memory:` stays the default, but a `pglite:` `DATABASE_URL` points the
 * embedded Postgres at a directory on disk, so data survives a close/reopen
 * (and therefore a server restart) without running a Postgres server. These
 * tests pin URL parsing (POSIX paths plus the Windows drive-letter form), the
 * `mkdir -p` + migrate boot path, close/reopen durability, and isolation
 * between data directories.
 *
 * Run from `apps/server`:
 *   npx vitest run test/pglite-persist.test.ts
 */
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import {
  createDb,
  isPgliteUrl,
  migrate,
  parsePgliteDataDir,
  resolveDatabaseUrl,
  SCHEMA_VERSION,
} from '../src/db.js'

/** Temp roots removed and databases closed after every test. */
const roots: string[] = []
const openDbs: Db[] = []

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'overseeker-pglite-'))
  roots.push(root)
  return root
}

async function openPersistent(url: string): Promise<Db> {
  const db = await createDb(url)
  openDbs.push(db)
  return db
}

async function closeDb(db: Db): Promise<void> {
  const index = openDbs.indexOf(db)
  if (index >= 0) openDbs.splice(index, 1)
  await db.close()
}

afterEach(async () => {
  for (const db of openDbs.splice(0)) await db.close().catch(() => undefined)
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** `pglite://` + an absolute POSIX path: the canonical file-URL form. */
function fileUrl(dataDir: string): string {
  return `pglite://${dataDir}`
}

async function insertUser(db: Db, id: string, name: string): Promise<void> {
  await db.run(
    'INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)',
    [id, `${id}@persist.test`, name, 'scrypt$fake', new Date().toISOString()],
  )
}

async function userCount(db: Db): Promise<number> {
  const row = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM users')
  return Number(row?.n ?? 0)
}

async function migrationRows(
  db: Db,
): Promise<Array<{ version: string; applied_at: string }>> {
  return db.all('SELECT version, applied_at FROM schema_migrations ORDER BY version')
}

describe('pglite URL parsing', () => {
  it('recognises only pglite: URLs as persistent embedded databases', () => {
    for (const url of ['pglite:/tmp/db', 'pglite:///tmp/db', 'PGLITE:///tmp/db', '  pglite:///tmp/db  ']) {
      expect(isPgliteUrl(url)).toBe(true)
    }
    for (const url of [
      ':memory:',
      '',
      'postgres://localhost/overseeker',
      'postgresql://localhost/overseeker',
      'pglite',
      'pglitex:///tmp/db',
    ]) {
      expect(isPgliteUrl(url)).toBe(false)
    }
  })

  it('parses POSIX paths from the URL and single-slash forms', () => {
    // File-URL style and bare-path style both name the same absolute directory.
    expect(parsePgliteDataDir('pglite:///var/lib/overseeker')).toBe('/var/lib/overseeker')
    expect(parsePgliteDataDir('pglite:/var/lib/overseeker')).toBe('/var/lib/overseeker')
    // Spaces may be literal or percent-encoded; malformed escapes stay literal.
    expect(parsePgliteDataDir('pglite:///var/lib/overseeker db')).toBe('/var/lib/overseeker db')
    expect(parsePgliteDataDir('pglite:///var/lib/overseeker%20db')).toBe('/var/lib/overseeker db')
    expect(parsePgliteDataDir('pglite:///var/lib/100%db')).toBe('/var/lib/100%db')
    // On POSIX (e.g. linux) a drive-letter path is just an absolute path rooted at `/`.
    expect(parsePgliteDataDir('pglite:///C:/data/overseeker', 'linux')).toBe('/C:/data/overseeker')
    expect(() => parsePgliteDataDir('postgres://localhost/overseeker')).toThrow(
      /not a pglite URL/,
    )
  })

  it('parses Windows drive-letter paths without a leading authority slash', () => {
    expect(parsePgliteDataDir('pglite:///C:/data/overseeker', 'win32')).toBe('C:/data/overseeker')
    expect(parsePgliteDataDir('pglite:C:\\data\\overseeker', 'win32')).toBe('C:\\data\\overseeker')
    expect(parsePgliteDataDir('pglite:///D:/', 'win32')).toBe('D:/')
    // A normal POSIX path is unaffected by the Windows branch.
    expect(parsePgliteDataDir('pglite:///var/lib/overseeker', 'win32')).toBe(
      '/var/lib/overseeker',
    )
  })

  it('rejects pglite: URLs that name no data directory', () => {
    for (const url of ['pglite:', 'pglite://', 'pglite:/', 'pglite:///']) {
      expect(() => parsePgliteDataDir(url)).toThrow(/missing a data directory/)
    }
  })

  it('leaves the :memory: default alone and passes a pglite: DATABASE_URL through', () => {
    const previous = process.env.DATABASE_URL
    try {
      delete process.env.DATABASE_URL
      expect(resolveDatabaseUrl()).toBe(':memory:')

      process.env.DATABASE_URL = 'pglite:///var/lib/overseeker'
      expect(resolveDatabaseUrl()).toBe('pglite:///var/lib/overseeker')
      expect(resolveDatabaseUrl(':memory:')).toBe(':memory:')
    } finally {
      if (previous === undefined) delete process.env.DATABASE_URL
      else process.env.DATABASE_URL = previous
    }
  })
})

describe('persistent pglite storage', () => {
  it('creates the data directory, survives close/reopen, and re-migrates in place', async () => {
    const root = await tempRoot()
    // Nested and missing: createDb must mkdir -p it before PGlite opens it.
    const dataDir = join(root, 'nested', 'pgdata')
    const url = fileUrl(dataDir)

    const first = await openPersistent(url)
    expect((await stat(dataDir)).isDirectory()).toBe(true)
    const initialMigrations = await migrationRows(first)
    // The v42 legacy-repair marker rides beside the current version.
    expect(initialMigrations.map((row) => row.version)).toEqual(['42', SCHEMA_VERSION])
    expect(initialMigrations[1]).toMatchObject({
      version: SCHEMA_VERSION,
      applied_at: expect.any(String),
    })
    await insertUser(first, 'persisted', 'Persisted User')
    await first.run(
      `INSERT INTO oidc_identities (issuer, subject, user_id, created_at)
       VALUES ($1, $2, $3, $4)`,
      ['https://persisted-issuer.example.com', 'persisted-subject', 'persisted', new Date().toISOString()],
    )
    expect(await userCount(first)).toBe(1)
    await closeDb(first)

    // Reopen with the single-slash style: both URL forms must hit the same dir.
    const second = await openPersistent(`pglite:${dataDir}`)
    expect(await userCount(second)).toBe(1)
    expect(await migrationRows(second)).toEqual(initialMigrations)
    const row = await second.get<{ id: string; name: string }>(
      'SELECT id, name FROM users WHERE id = $1',
      ['persisted'],
    )
    expect(row).toEqual({ id: 'persisted', name: 'Persisted User' })
    expect(
      await second.get<{ user_id: string; created_at: string }>(
        `SELECT user_id, created_at FROM oidc_identities
          WHERE issuer = $1 AND subject = $2`,
        ['https://persisted-issuer.example.com', 'persisted-subject'],
      ),
    ).toMatchObject({ user_id: 'persisted', created_at: expect.any(String) })

    // New writes persist too, and a repeated migrate() must not drop anything.
    await insertUser(second, 'after-reopen', 'After Reopen')
    await migrate(second)
    expect(await migrationRows(second)).toEqual(initialMigrations)
    await closeDb(second)

    const third = await openPersistent(url)
    expect(await userCount(third)).toBe(2)
    expect(await migrationRows(third)).toEqual(initialMigrations)
    expect(
      await third.get('SELECT id FROM users WHERE id = $1', ['after-reopen']),
    ).toBeDefined()
    expect(
      await third.get<{ user_id: string }>(
        `SELECT user_id FROM oidc_identities
          WHERE issuer = $1 AND subject = $2`,
        ['https://persisted-issuer.example.com', 'persisted-subject'],
      ),
    ).toEqual({ user_id: 'persisted' })
    await closeDb(third)
  })

  it('keeps different data directories isolated across reopen', async () => {
    const root = await tempRoot()
    const dirA = join(root, 'a')
    const dirB = join(root, 'b')

    const a = await openPersistent(fileUrl(dirA))
    const b = await openPersistent(fileUrl(dirB))
    await insertUser(a, 'only-a', 'Only A')
    expect(await userCount(a)).toBe(1)
    expect(await userCount(b)).toBe(0)
    expect(await b.get('SELECT id FROM users WHERE id = $1', ['only-a'])).toBeUndefined()
    await insertUser(b, 'only-b', 'Only B')
    await closeDb(a)
    await closeDb(b)

    // Reopen each directory: it contains exactly its own row, nothing shared.
    const reopenedA = await openPersistent(fileUrl(dirA))
    const reopenedB = await openPersistent(fileUrl(dirB))
    const idsA = (await reopenedA.all<{ id: string }>('SELECT id FROM users')).map((r) => r.id)
    const idsB = (await reopenedB.all<{ id: string }>('SELECT id FROM users')).map((r) => r.id)
    expect(idsA).toEqual(['only-a'])
    expect(idsB).toEqual(['only-b'])
    await closeDb(reopenedA)
    await closeDb(reopenedB)
  })
})
