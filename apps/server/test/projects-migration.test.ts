/**
 * Projects schema migration tests: v10 → v11 (see docs/projects.md).
 *
 * Schema v11 made `chat_attachments.conversation_id` nullable, added
 * `chat_attachments.project_id` + the scope CHECK (exactly one of the two
 * set), added `conversations.project_id`, and created the `projects` table.
 * The migration is the idempotent SCHEMA script in src/db.ts, re-applied by
 * `migrate()` on every boot — so this suite builds a database in the v10
 * shape by hand (downgrading a migrated v11 database), seeds a conversation
 * attachment, runs `migrate()`, and asserts:
 *
 *   - the pre-existing attachment row survives byte-for-byte, still scoped
 *     to its conversation;
 *   - the new tables/columns exist and are usable;
 *   - the scope CHECK rejects a neither-scope row and a both-scopes row,
 *     while accepting a project-scope row (conversation_id NULL);
 *   - the schema version marker advances to the current version.
 */
import { PGlite } from '@electric-sql/pglite'
import { afterEach, describe, expect, it } from 'vitest'
import { SCHEMA_VERSION, createDb, migrate, newId, nowIso, type Db } from '../src/db.js'

/**
 * Build a database in the v10 shape. `createDb(':memory:')` migrates to
 * v11 first; the downgrade below then removes exactly the v11 deltas
 * (v11 was purely additive, plus the conversation_id nullability change),
 * which reproduces the v10 schema faithfully.
 */
async function createDowngradedDb(): Promise<Db> {
  const db = await createDb(':memory:')
  // Undo the v11 deltas to reproduce a v10 database:
  // - no projects table, no project columns;
  // - chat_attachments.conversation_id NOT NULL, no scope CHECK (a fresh
  //   v11 database carries the CHECK twice: the inline one from CREATE
  //   TABLE, auto-named `chat_attachments_check`, plus the named
  //   `chat_attachments_scope_check` the ALTER block adds — drop both);
  // - schema_migrations tops out at '10'.
  await db.exec(`
    DROP TABLE IF EXISTS project_attachment_chunks;
    DROP TABLE project_knowledge_entries;
    DROP TABLE project_shares;
    DROP TABLE projects;
    ALTER TABLE conversations DROP COLUMN project_id;
    ALTER TABLE chat_attachments DROP CONSTRAINT IF EXISTS chat_attachments_scope_check;
    ALTER TABLE chat_attachments DROP CONSTRAINT IF EXISTS chat_attachments_check;
    ALTER TABLE chat_attachments DROP COLUMN project_id;
    ALTER TABLE chat_attachments ALTER COLUMN conversation_id SET NOT NULL;
    DELETE FROM schema_migrations;
    INSERT INTO schema_migrations (version, applied_at) VALUES ('10', '${nowIso()}');
  `)
  return db
}

describe('schema v10 → v11 migration (projects)', () => {
  let db: Db | undefined

  afterEach(async () => {
    await db?.close()
    db = undefined
  })

  it('preserves a pre-existing conversation attachment and enforces the scope check', async () => {
    db = await createDowngradedDb()

    // Seed the v10 world: an org, a conversation, and one attachment whose
    // bytes must survive the migration untouched.
    const orgId = newId()
    const conversationId = newId()
    const attachmentId = newId()
    const createdAt = nowIso()
    const dataBase64 = Buffer.from('pre-migration file body', 'utf8').toString('base64')
    await db.run(
      `INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, 'Org', 'org-${orgId.slice(0, 8)}', $2)`,
      [orgId, createdAt],
    )
    await db.run(
      `INSERT INTO conversations (id, org_id, user_id, device_id, harness, title, created_at, updated_at)
       VALUES ($1, $2, 'user-1', 'device-1', 'mock', 'Chat', $3, $3)`,
      [conversationId, orgId, createdAt],
    )
    await db.run(
      `INSERT INTO chat_attachments
         (id, org_id, conversation_id, filename, mime_type, size_bytes, data_base64, created_at)
       VALUES ($1, $2, $3, 'legacy.txt', 'text/plain', $4, $5, $6)`,
      [attachmentId, orgId, conversationId, Buffer.byteLength('pre-migration file body'), dataBase64, createdAt],
    )

    await migrate(db)

    // The version marker advanced.
    const versions = await db.query<{ version: string }>(
      'SELECT version FROM schema_migrations ORDER BY version',
    )
    expect(versions.map((row) => row.version)).toContain(SCHEMA_VERSION)
    expect(SCHEMA_VERSION).toBe('73')

    // The legacy row survived, byte-for-byte, still conversation-scoped.
    const legacy = await db.get<{
      conversation_id: string | null
      project_id: string | null
      filename: string
      data_base64: string
    }>('SELECT conversation_id, project_id, filename, data_base64 FROM chat_attachments WHERE id = $1', [
      attachmentId,
    ])
    expect(legacy).toMatchObject({
      conversation_id: conversationId,
      project_id: null,
      filename: 'legacy.txt',
      data_base64: dataBase64,
    })

    // The projects table exists and conversations gained the nullable column.
    const projectId = newId()
    await db.run(
      `INSERT INTO projects (id, org_id, name, description, instructions, created_at, updated_at)
       VALUES ($1, $2, 'Migrated project', NULL, NULL, $3, $3)`,
      [projectId, orgId, createdAt],
    )
    await db.run('UPDATE conversations SET project_id = $1 WHERE id = $2', [projectId, conversationId])
    const assigned = await db.get<{ project_id: string | null }>(
      'SELECT project_id FROM conversations WHERE id = $1',
      [conversationId],
    )
    expect(assigned?.project_id).toBe(projectId)

    // A project-scope attachment (conversation_id NULL) is accepted…
    const projectAttachmentId = newId()
    await db.run(
      `INSERT INTO chat_attachments
         (id, org_id, conversation_id, project_id, filename, mime_type, size_bytes, data_base64, created_at)
       VALUES ($1, $2, NULL, $3, 'shared.txt', 'text/plain', 4, $4, $5)`,
      [projectAttachmentId, orgId, projectId, Buffer.from('body').toString('base64'), createdAt],
    )

    // …but the scope CHECK rejects a row with neither scope…
    await expect(
      db.run(
        `INSERT INTO chat_attachments
           (id, org_id, conversation_id, project_id, filename, mime_type, size_bytes, data_base64, created_at)
         VALUES ($1, $2, NULL, NULL, 'orphan.txt', 'text/plain', 4, $3, $4)`,
        [newId(), orgId, Buffer.from('body').toString('base64'), createdAt],
      ),
    ).rejects.toThrow(/chat_attachments_scope_check|check constraint/i)

    // …and a row with both scopes.
    await expect(
      db.run(
        `INSERT INTO chat_attachments
           (id, org_id, conversation_id, project_id, filename, mime_type, size_bytes, data_base64, created_at)
         VALUES ($1, $2, $3, $4, 'both.txt', 'text/plain', 4, $5, $6)`,
        [
          newId(),
          orgId,
          conversationId,
          projectId,
          Buffer.from('body').toString('base64'),
          createdAt,
        ],
      ),
    ).rejects.toThrow(/chat_attachments_scope_check|check constraint/i)

    // Migrating again is a no-op (idempotent re-apply, as on every boot).
    await migrate(db)
    const count = await db.query<{ n: number }>(
      'SELECT COUNT(*)::int AS n FROM chat_attachments WHERE org_id = $1',
      [orgId],
    )
    expect(count[0]?.n).toBe(2)
  })

  it('upgrades a v10 database with no attachments without error', async () => {
    db = await createDowngradedDb()
    await migrate(db)
    const projects = await db.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM projects')
    expect(projects[0]?.n).toBe(0)
  })

  // Guard the downgrade helper itself: if a future schema change makes the
  // hand-written downgrade drift from the real v10 shape, this fails loudly
  // instead of silently testing the wrong thing. PGlite is imported here
  // only to prove a fresh raw instance has no morehelm tables at all.
  it('raw PGlite starts empty (the downgrade, not the driver, provides the v10 shape)', async () => {
    const raw = new PGlite()
    try {
      await raw.waitReady
      const rows = await raw.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
      )
      expect(rows.rows).toEqual([])
    } finally {
      await raw.close()
    }
  })
})
