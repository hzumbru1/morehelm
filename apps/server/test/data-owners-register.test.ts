/**
 * The data-owners register against the real schema, plus mutations proving
 * the checker can actually fail.
 *
 * The schema comes from PGlite's information_schema after a real migration,
 * not from parsing db.ts, because the register should describe what
 * databases actually get — including anything a later migration block adds
 * at the end of the script. Generated columns stay in, unlike backup's
 * describeSchema, which drops them for its own good reasons.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { TRANSIENT_TABLES } from '../src/backup.js'
import { DATA_OWNERS } from '../src/data-owners.js'
import { createDb, type Db } from '../src/db.js'
import { checkDataOwners, cleanupTablesFromSource, coldTablesFromSource, type SchemaTable } from './registers/data.js'
import { loadServerSources } from './registers/source.js'

let db: Db
let schema: SchemaTable[]
const sources = loadServerSources()
const inputs = () => ({
  register: DATA_OWNERS,
  schema,
  transientTables: TRANSIENT_TABLES,
  coldTables: coldTablesFromSource(sources),
  cleanupTables: cleanupTablesFromSource(sources),
})

beforeAll(async () => {
  db = await createDb(':memory:')
  const tables = await db.all<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name`,
  )
  const columns = await db.all<{ table_name: string; column_name: string; is_nullable: string }>(
    `SELECT table_name, column_name, is_nullable FROM information_schema.columns
      WHERE table_schema = 'public' ORDER BY table_name, ordinal_position`,
  )
  schema = tables.map(({ table_name }) => ({
    table: table_name,
    columns: columns
      .filter((c) => c.table_name === table_name)
      .map((c) => ({ name: c.column_name, nullable: c.is_nullable === 'YES' })),
  }))
})

afterAll(async () => {
  await db.close()
})

describe('data-owners register', () => {
  it('declares every table the real schema creates, and nothing else', () => {
    expect(schema.length).toBeGreaterThan(0)
    expect(checkDataOwners(inputs())).toEqual([])
    expect(DATA_OWNERS).toHaveLength(schema.length)
  })

  it('keeps the scope shapes honest and derived from the register', () => {
    const byScope = new Map<string, number>()
    for (const entry of DATA_OWNERS) byScope.set(entry.scope, (byScope.get(entry.scope) ?? 0) + 1)
    const total = [...byScope.values()].reduce((sum, n) => sum + n, 0)
    expect(total).toBe(schema.length)
    for (const scope of ['instance', 'user', 'org', 'org-relation', 'user-in-org', 'device', 'parent', 'mixed', 'transient']) {
      expect(byScope.get(scope) ?? 0).toBeGreaterThan(0)
    }
  })

  // A guard nobody has watched fail is a guard nobody should trust.
  it('fails on an undeclared table with path, category, and declaration guidance', () => {
    const doctored = [...schema, { table: 'device_access_grants', columns: [{ name: 'id', nullable: false }] }]
    const out = checkDataOwners({ ...inputs(), schema: doctored }).join('\n')
    expect(out).toMatch(/\[undeclared-table\]/)
    expect(out).toMatch(/apps\/server\/src\/data-owners\.ts/)
    expect(out).toMatch(/device_access_grants/)
  })

  it('fails on a stale entry and on a duplicate', () => {
    const stale = schema.filter((t) => t.table !== 'devices')
    expect(checkDataOwners({ ...inputs(), schema: stale }).join('\n')).toMatch(/\[stale-entry\].*devices/)
    const first = DATA_OWNERS[0]
    if (!first) throw new Error('register is empty')
    expect(checkDataOwners({ ...inputs(), register: [...DATA_OWNERS, first] }).join('\n')).toMatch(/\[duplicate-entry\].*declared twice/)
  })

  it('fails when an owner column is renamed under the register', () => {
    const renamed = schema.map((t) =>
      t.table === 'devices'
        ? { ...t, columns: t.columns.map((c) => (c.name === 'owner_user_id' ? { ...c, name: 'owner_id' } : c)) }
        : t,
    )
    expect(checkDataOwners({ ...inputs(), schema: renamed }).join('\n')).toMatch(/\[missing-owner-column\].*devices\.owner_user_id/)
  })

  it('fails when cleanup and the register disagree', () => {
    const cleanupTables = new Set(cleanupTablesFromSource(sources))
    cleanupTables.add('conversations')
    expect(checkDataOwners({ ...inputs(), cleanupTables }).join('\n')).toMatch(/\[offboarding-mismatch\].*writes conversations/)
    cleanupTables.delete('conversations')
    cleanupTables.delete('devices')
    expect(checkDataOwners({ ...inputs(), cleanupTables }).join('\n')).toMatch(/\[offboarding-mismatch\].*cleans up devices/)
  })

  it('fails when backup would export a transient table', () => {
    const transientTables = new Set(TRANSIENT_TABLES)
    transientTables.delete('sessions')
    expect(checkDataOwners({ ...inputs(), transientTables }).join('\n')).toMatch(/\[backup-mismatch\].*backup\.ts would export it/)
  })

  it('rejects a grants-shaped table declared as instance or org data', () => {
    const grantsTable: SchemaTable = {
      table: 'device_access_grants',
      columns: [
        { name: 'id', nullable: false },
        { name: 'org_id', nullable: false },
        { name: 'device_id', nullable: false },
        { name: 'grantee_user_id', nullable: false },
        { name: 'granted_by', nullable: false },
      ],
    }
    const doctoredSchema = [...schema, grantsTable]

    // Attempt 1: declare as instance
    const asInstance = checkDataOwners({
      ...inputs(),
      schema: doctoredSchema,
      register: [
        ...DATA_OWNERS,
        {
          table: 'device_access_grants',
          scope: 'instance',
          columns: {},
          access: 'Claimed as instance bookkeeping to bypass user/device scoping.',
          retention: 'Until revoked by the device owner.',
          offboarding: { kind: 'kept', note: 'Kept for test mutation.', cleanup: false },
          backup: 'exported',
          cold: 'hot',
        },
      ],
    }).join('\n')
    expect(asInstance).toMatch(/\[scope-mismatch\].*device_access_grants\.org_id/)
    expect(asInstance).toMatch(/\[scope-mismatch\].*device_access_grants\.device_id/)
    expect(asInstance).toMatch(/\[scope-mismatch\].*device_access_grants\.grantee_user_id/)

    // Attempt 2: declare as plain org
    const asOrg = checkDataOwners({
      ...inputs(),
      schema: doctoredSchema,
      register: [
        ...DATA_OWNERS,
        {
          table: 'device_access_grants',
          scope: 'org',
          columns: { org: 'org_id' },
          access: 'Claimed as plain org data to hide grantee_user_id and device_id.',
          retention: 'Until revoked by the device owner.',
          offboarding: { kind: 'kept', note: 'Kept for test mutation.', cleanup: false },
          backup: 'exported',
          cold: 'hot',
        },
      ],
    }).join('\n')
    expect(asOrg).toMatch(/\[scope-mismatch\].*device_access_grants\.device_id/)
    expect(asOrg).toMatch(/\[sensitive-column\].*device_access_grants\.grantee_user_id/)
    expect(asOrg).toMatch(/\[sensitive-column\].*device_access_grants\.granted_by/)
  })

  it('rejects undeclared credential and identity columns until explained', () => {
    const withSecret = schema.map((t) =>
      t.table === 'projects'
        ? {
            ...t,
            columns: [
              ...t.columns,
              { name: 'webhook_secret_ciphertext', nullable: true },
              { name: 'approver_user_id', nullable: true },
            ],
          }
        : t,
    )
    const missing = checkDataOwners({ ...inputs(), schema: withSecret }).join('\n')
    expect(missing).toMatch(/\[sensitive-column\].*projects\.webhook_secret_ciphertext.*credential/)
    expect(missing).toMatch(/\[sensitive-column\].*projects\.approver_user_id.*identity/)

    const explained = DATA_OWNERS.map((e) =>
      e.table === 'projects'
        ? {
            ...e,
            explainedColumns: {
              ...e.explainedColumns,
              webhook_secret_ciphertext: 'AEAD-sealed project webhook secret decrypted only on dispatch.',
              approver_user_id: 'Audit attribution of who approved the project; projects remain org-owned.',
            },
          }
        : e,
    )
    expect(checkDataOwners({ ...inputs(), schema: withSecret, register: explained })).toEqual([])
  })

  it('rejects stale, redundant, or placeholder explainedColumns entries', () => {
    const bad = DATA_OWNERS.map((e) =>
      e.table === 'audit_events'
        ? {
            ...e,
            explainedColumns: {
              actor_user_id: 'short',
              org_id: 'Already declared as the org owner column.',
              nonexistent_user_id: 'Does not exist in the table anymore.',
            },
          }
        : e,
    )
    const out = checkDataOwners({ ...inputs(), register: bad }).join('\n')
    expect(out).toMatch(/\[weak-explained-column\].*audit_events\.actor_user_id/)
    expect(out).toMatch(/\[redundant-explained-column\].*audit_events\.org_id/)
    expect(out).toMatch(/\[stale-explained-column\].*audit_events\.nonexistent_user_id/)
  })
})
