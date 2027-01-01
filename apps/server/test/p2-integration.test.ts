/**
 * The seams between the five Phase 2 branches, which no branch could
 * test on its own: one v42 for a real v41 database, refusals in the
 * shared run starter landing before a cold chat thaws, cold archives
 * carrying the research columns another branch added, share tokens
 * staying out of logs, and offboarding flagging the MCP copies it
 * can't resync.
 */
import cookie from '@fastify/cookie'
import Fastify from 'fastify'
import { describe, expect, it } from 'vitest'
import { coldArchiveConversation } from '../src/conversation-cold-archive.js'
import { migrate, nowIso, withTransaction } from '../src/db.js'
import { ALLOW_MOCK_HARNESS_ENV } from '../src/harness.js'
import { CURRENT_TERMS_VERSION } from '../src/legal-acceptance.js'
import { redactSensitiveUrl } from '../src/logging.js'
import { cleanupOrgMemberData } from '../src/member-cleanup.js'
import { registerChatRoutes } from '../src/routes/chat.js'
import {
  applyMessageTruncation,
  findConversationRow,
  planMessageTruncation,
} from '../src/routes/conversations.js'
import { createRunRegistry } from '../src/runs.js'
import { createTestDb } from './helpers/db.js'

const DAY = 86_400_000
const iso = (ms: number) => new Date(ms).toISOString()

describe('one schema v42, with the legacy repairs bounded by its marker', () => {
  it('upgrades a v41 database with legacy rows through every cluster, and later boots repair only what the marker bounds', async () => {
    const db = await createTestDb()
    try {
      const now = Date.now()
      // A real v41 shape, not just a missing marker: every column and
      // table any Phase 2 branch added goes away, and the marker says
      // 41. If a cluster's DDL had been lost in a merge, or the
      // repairs ran before the DDL they sit beside, this is where it
      // would show.
      await db.exec(`
        DROP TABLE conversation_cold_archive_chunks;
        DROP TABLE conversation_cold_archives;
        DROP TABLE device_mcp_selections;
        DROP TABLE siem_outbox;
        DROP TABLE siem_delivery_state;
        ALTER TABLE research_runs DROP COLUMN owner_process_id;
        ALTER TABLE research_runs DROP COLUMN heartbeat_at;
        ALTER TABLE research_runs DROP COLUMN cancel_requested_at;
        ALTER TABLE sessions DROP COLUMN auth_method;
        ALTER TABLE memberships DROP COLUMN role_source;
        ALTER TABLE oidc_states DROP COLUMN link_user_id;
        ALTER TABLE oidc_states DROP COLUMN link_session_token_hash;
        ALTER TABLE device_mcp_servers DROP COLUMN credentials_stale_reason;
        ALTER TABLE conversations DROP COLUMN cold_archived_at;
        DELETE FROM schema_migrations;
        INSERT INTO schema_migrations (version, applied_at) VALUES ('41', '${iso(now - DAY)}');
      `)

      await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ('o1','O','o',$1)`, [iso(now)])
      await db.run(
        `INSERT INTO users (id, email, name, password_hash, created_at)
         VALUES ('alice','a@x.test','Alice','x',$1), ('bob','b@x.test','Bob','x',$1)`,
        [iso(now)],
      )
      // A hand-appointed admin from before provenance existed.
      await db.run(
        `INSERT INTO memberships (org_id, user_id, role) VALUES ('o1','alice','admin'), ('o1','bob','member')`,
      )
      await db.run(
        `INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES ('s1','alice',$1,$2)`,
        [iso(now + 30 * DAY), iso(now)],
      )
      await db.run(
        `INSERT INTO oidc_states (state, nonce, code_verifier, redirect_uri, created_at, expires_at)
         VALUES ('st','n','v','https://x.test/cb',$1,$1)`,
        [iso(now)],
      )
      await db.run(
        `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, created_at)
         VALUES ('d1','o1','alice','D','open-terminal','online','[]',$1)`,
        [iso(now)],
      )
      await db.run(
        `INSERT INTO conversations (id, org_id, user_id, device_id, harness, title, created_at, updated_at)
         VALUES ('c1','o1','alice','d1','mock','Old chat',$1,$1)`,
        [iso(now - 200 * DAY)],
      )
      await db.run(
        `INSERT INTO research_runs (id, org_id, user_id, device_id, conversation_id, topic, status, created_at, finished_at)
         VALUES ('r1','o1','alice','d1','c1','topic','completed',$1,$1)`,
        [iso(now - 200 * DAY)],
      )
      // The #59 legacy rows: a permanent share link, a delivered copy
      // of a personal secret nothing flagged, and an assistant memory
      // nobody approved.
      await db.run(
        `INSERT INTO rich_artifacts (id, org_id, kind, title, origin, org_share_token, org_shared_at, org_share_expires_at, created_at, updated_at)
         VALUES ('old','o1','document','old','user','tok-old',$1,NULL,$1,$1),
                ('recent','o1','document','recent','user','tok-recent',$2,NULL,$2,$2)`,
        [iso(now - 200 * DAY), iso(now - 2 * DAY)],
      )
      await db.run(
        `INSERT INTO user_mcp_credentials (org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, definition_sha256, updated_at)
         VALUES ('o1','alice','github','sealed',NULL,NULL,$1)`,
        [iso(now)],
      )
      await db.run(
        `INSERT INTO device_mcp_servers (org_id, device_id, name, type, config_sha256, credentials_stale, delivered_at, updated_at)
         VALUES ('o1','d1','github','local','x',1,$1,$1)`,
        [iso(now)],
      )
      await db.run(
        `INSERT INTO user_memories (id, org_id, user_id, content, source, enabled, created_at, updated_at)
         VALUES ('m-assistant','o1','alice','poisoned','assistant',1,$1,$1),
                ('m-user','o1','alice','mine','user',1,$1,$1)`,
        [iso(now)],
      )

      await migrate(db)

      // Every cluster's DDL arrived, in the one version.
      const tables = new Set(
        (await db.all<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
        )).map((row) => row.table_name),
      )
      for (const table of [
        'device_mcp_selections',
        'conversation_cold_archives',
        'conversation_cold_archive_chunks',
        'siem_outbox',
        'siem_delivery_state',
      ]) {
        expect(tables.has(table), table).toBe(true)
      }
      const columns = new Set(
        (await db.all<{ table_name: string; column_name: string }>(
          `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'`,
        )).map((row) => `${row.table_name}.${row.column_name}`),
      )
      for (const column of [
        'research_runs.owner_process_id',
        'research_runs.heartbeat_at',
        'research_runs.cancel_requested_at',
        'sessions.auth_method',
        'memberships.role_source',
        'oidc_states.link_user_id',
        'oidc_states.link_session_token_hash',
        'device_mcp_servers.credentials_stale_reason',
        'conversations.cold_archived_at',
      ]) {
        expect(columns.has(column), column).toBe(true)
      }
      // The chunks keep their cascade, which restore ordering reads.
      expect(
        await db.get(
          `SELECT 1 AS x FROM information_schema.table_constraints
            WHERE table_name = 'conversation_cold_archive_chunks' AND constraint_type = 'FOREIGN KEY'`,
        ),
      ).toBeDefined()

      // Legacy rows read the safe way in every cluster.
      expect(await db.get(`SELECT role_source FROM memberships WHERE user_id = 'alice'`)).toEqual({
        role_source: 'manual',
      })
      expect(await db.get(`SELECT auth_method FROM sessions WHERE token_hash = 's1'`)).toEqual({
        auth_method: null,
      })
      expect(
        await db.get(`SELECT cold_archived_at FROM conversations WHERE id = 'c1'`),
      ).toEqual({ cold_archived_at: null })
      expect(
        await db.get(
          `SELECT owner_process_id, heartbeat_at, cancel_requested_at FROM research_runs WHERE id = 'r1'`,
        ),
      ).toEqual({ owner_process_id: null, heartbeat_at: null, cancel_requested_at: null })
      // A row flagged stale before reasons existed keeps its flag and
      // no invented reason; the API supplies a generic one.
      expect(
        await db.get(
          `SELECT credentials_stale, credentials_stale_reason, has_personal_credentials
             FROM device_mcp_servers WHERE device_id = 'd1'`,
        ),
      ).toEqual({ credentials_stale: 1, credentials_stale_reason: null, has_personal_credentials: 1 })

      // And the repairs ran in full.
      const links = new Map(
        (await db.all<{ id: string; org_share_expires_at: string }>(
          'SELECT id, org_share_expires_at FROM rich_artifacts',
        )).map((row) => [row.id, row.org_share_expires_at]),
      )
      expect(links.get('old')! < iso(now)).toBe(true)
      expect(links.get('recent')).toBe(iso(now - 2 * DAY + 30 * DAY))
      expect(
        await db.all('SELECT id, enabled FROM user_memories ORDER BY id'),
      ).toEqual([
        { id: 'm-assistant', enabled: 0 },
        { id: 'm-user', enabled: 1 },
      ])
      expect(
        (await db.all<{ version: string }>('SELECT version FROM schema_migrations ORDER BY version')).map(
          (row) => row.version,
        ),
      ).toEqual(['41', '42', '63', '75'])

      // Later boots repeat the pass, because an intermediate build
      // could have written the '42' marker without repairing
      // anything -- but the marker's own time bounds it. A memory
      // re-approved the way the route does it (enabled and a fresh
      // updated_at) stands. A link whose expiry someone cleared gets
      // its bound back, since no current code issues a permanent
      // one, and a delivery made before the marker gets its flag
      // back too. Deliveries the current code recorded after the
      // marker are left exactly as recorded; p2-harden-merge.test.ts
      // covers that half.
      await db.run(`UPDATE user_memories SET enabled = 1, updated_at = $1 WHERE id = 'm-assistant'`, [
        iso(now + DAY),
      ])
      await db.run(`UPDATE rich_artifacts SET org_share_expires_at = NULL WHERE id = 'recent'`)
      await db.run(`UPDATE device_mcp_servers SET has_personal_credentials = 0 WHERE device_id = 'd1'`)
      await db.run(`UPDATE memberships SET role_source = 'scim' WHERE user_id = 'alice'`)
      await migrate(db)
      await migrate(db)
      expect(await db.get(`SELECT enabled FROM user_memories WHERE id = 'm-assistant'`)).toEqual({
        enabled: 1,
      })
      expect(
        await db.get(`SELECT org_share_expires_at FROM rich_artifacts WHERE id = 'recent'`),
      ).toEqual({ org_share_expires_at: iso(now - 2 * DAY + 30 * DAY) })
      expect(
        await db.get(`SELECT has_personal_credentials FROM device_mcp_servers WHERE device_id = 'd1'`),
      ).toEqual({ has_personal_credentials: 1 })
      expect(await db.get(`SELECT role_source FROM memberships WHERE user_id = 'alice'`)).toEqual({
        role_source: 'scim',
      })
      expect(
        (await db.get<{ n: number }>(
          `SELECT COUNT(*)::int AS n FROM schema_migrations WHERE version = '42'`,
        ))?.n,
      ).toBe(1)
    } finally {
      await db.close()
    }
  })
})

describe('the shared run starter refuses before it thaws', () => {
  it('leaves a cold chat cold for an unaccepted account, then thaws it exactly once accepted', async () => {
    const db = await createTestDb()
    const runs = createRunRegistry()
    const app = Fastify({ forceCloseConnections: true })
    await app.register(cookie)
    const chat = registerChatRoutes(app, db, { runs, enforceLegalAcceptance: true })
    await app.ready()
    const previous = process.env[ALLOW_MOCK_HARNESS_ENV]
    process.env[ALLOW_MOCK_HARNESS_ENV] = '1'
    try {
      const now = Date.now()
      await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ('o1','O','o',$1)`, [iso(now)])
      await db.run(
        `INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('alice','a@x.test','Alice','x',$1)`,
        [iso(now)],
      )
      await db.run(`INSERT INTO memberships (org_id, user_id, role) VALUES ('o1','alice','owner')`)
      await db.run(
        `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, created_at)
         VALUES ('d1','o1','alice','D','local','online','[]',$1)`,
        [iso(now)],
      )
      await db.run(
        `INSERT INTO conversations (id, org_id, user_id, device_id, harness, title, created_at, updated_at)
         VALUES ('c1','o1','alice','d1','mock','Quiet chat',$1,$1)`,
        [iso(now - 200 * DAY)],
      )
      await db.run(
        `INSERT INTO messages (id, conversation_id, role, content, created_at)
         VALUES ('msg1','c1','user','the original prompt',$1), ('msg2','c1','assistant','the original answer',$1)`,
        [iso(now - 200 * DAY)],
      )
      // A terminal research row carrying the columns the data branch
      // added after retention wrote its payload list.
      await db.run(
        `INSERT INTO research_runs (id, org_id, user_id, device_id, conversation_id, topic, status, created_at, finished_at, run_id, owner_process_id, heartbeat_at, cancel_requested_at)
         VALUES ('r1','o1','alice','d1','c1','topic','cancelled',$1,$1,'run-1','proc-9',$2,$2)`,
        [iso(now - 200 * DAY), iso(now - 199 * DAY)],
      )
      expect(
        await coldArchiveConversation(db, 'o1', 'c1', { cutoff: iso(now), retentionDays: 30, runs }),
      ).not.toBeNull()
      const cold = await findConversationRow(db, 'o1', 'c1')
      expect(cold?.cold_archived_at).toBeTruthy()

      // A truncation planned against hot rows and applied after
      // retention claimed the chat refuses with the retryable 409,
      // through the helper regenerate shares -- it must not delete
      // zero rows and call that a truncation.
      const plan = {
        target: { id: 'msg1' },
        idsToDelete: ['msg1', 'msg2'],
        restoredText: 'the original prompt',
        restoredAttachments: [],
      } as unknown as Parameters<typeof applyMessageTruncation>[3]
      await expect(
        withTransaction(db, (tx) => applyMessageTruncation(tx, 'o1', 'c1', plan)),
      ).rejects.toThrow(/compressed by retention/)

      // The unattended path: nobody accepted the terms, so the run
      // never starts, and a daily fire must not keep undoing
      // retention by decompressing the chat on its way to a refusal.
      await expect(
        chat.startRun({
          actor: { orgId: 'o1', userId: 'alice', userName: 'Alice' },
          conversation: cold!,
          text: 'nightly',
        }),
      ).rejects.toThrow(/terms acceptance is required/)
      expect((await findConversationRow(db, 'o1', 'c1'))?.cold_archived_at).toBeTruthy()
      expect(
        (await db.get<{ n: number }>(`SELECT COUNT(*)::int AS n FROM messages WHERE conversation_id = 'c1'`))?.n,
      ).toBe(0)

      await db.run(
        'INSERT INTO legal_acceptances (user_id, org_id, terms_version, accepted_at) VALUES ($1,$2,$3,$4)',
        ['alice', 'o1', CURRENT_TERMS_VERSION, nowIso()],
      )
      await chat.startRun({
        actor: { orgId: 'o1', userId: 'alice', userName: 'Alice' },
        conversation: cold!,
        text: 'nightly',
      })
      // Thawed before the run read anything, history and all, and the
      // research row came back with its owner and cancel intact.
      expect((await findConversationRow(db, 'o1', 'c1'))?.cold_archived_at).toBeNull()
      const contents = (
        await db.all<{ content: string }>(
          `SELECT content FROM messages WHERE conversation_id = 'c1' AND role = 'user' ORDER BY created_at, ctid`,
        )
      ).map((row) => row.content)
      expect(contents).toEqual(['the original prompt', 'nightly'])
      expect(
        await db.get(
          `SELECT owner_process_id, heartbeat_at, cancel_requested_at FROM research_runs WHERE id = 'r1'`,
        ),
      ).toEqual({
        owner_process_id: 'proc-9',
        heartbeat_at: iso(now - 199 * DAY),
        cancel_requested_at: iso(now - 199 * DAY),
      })
      // The truncation plan is honest again now that the rows are hot.
      expect((await planMessageTruncation(db, 'o1', 'c1', 'msg1')).idsToDelete).toContain('msg2')
    } finally {
      await runs.cancelAll(0)
      if (previous === undefined) delete process.env[ALLOW_MOCK_HARNESS_ENV]
      else process.env[ALLOW_MOCK_HARNESS_ENV] = previous
      await app.close()
      await db.close()
    }
  })
})

describe('credentials another branch minted stay out of logs and stale devices', () => {
  it('redacts artifact share tokens in paths and deep links', () => {
    expect(redactSensitiveUrl('/api/artifacts/shared/tok-secret-123/versions/2')).toBe(
      '/api/artifacts/shared/[redacted]/versions/2',
    )
    expect(redactSensitiveUrl('/api/artifacts/shared/tok-secret-123/export?format=pdf')).toBe(
      '/api/artifacts/shared/[redacted]/export?format=pdf',
    )
    expect(redactSensitiveUrl('/?artifact=tok-secret-123&view=chat')).toBe(
      '/?artifact=[redacted]&view=chat',
    )
    // Ordinary artifact ids are not credentials and stay readable.
    expect(redactSensitiveUrl('/api/artifacts/abc-123/versions')).toBe('/api/artifacts/abc-123/versions')
  })

  it('flags delivered personal MCP copies stale when offboarding deletes the credentials', async () => {
    const db = await createTestDb()
    try {
      const now = iso(Date.now())
      await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ('o1','O','o',$1)`, [now])
      await db.run(`INSERT INTO memberships (org_id, user_id, role) VALUES ('o1','alice','member')`)
      await db.run(
        `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, created_at)
         VALUES ('d1','o1','alice','D','open-terminal','online','[]',$1),
                ('d2','o1','alice','L','local','online','[]',$1),
                ('d3','o1','bob','B','open-terminal','online','[]',$1)`,
        [now],
      )
      await db.run(
        `INSERT INTO user_mcp_credentials (org_id, user_id, server_name, environment_ciphertext, updated_at)
         VALUES ('o1','alice','github','sealed',$1)`,
        [now],
      )
      await db.run(
        `INSERT INTO device_mcp_servers (org_id, device_id, name, type, config_sha256, has_personal_credentials, delivered_at, updated_at)
         VALUES ('o1','d1','github','local','x',1,$1,$1),
                ('o1','d1','linear','local','x',0,$1,$1),
                ('o1','d2','github','local','x',1,$1,$1),
                ('o1','d3','github','local','x',1,$1,$1)`,
        [now],
      )
      await withTransaction(db, (tx) => cleanupOrgMemberData(tx, 'o1', 'alice', now))
      const rows = await db.all<{
        device_id: string
        name: string
        credentials_stale: number
        credentials_stale_reason: string | null
      }>(
        'SELECT device_id, name, credentials_stale, credentials_stale_reason FROM device_mcp_servers ORDER BY device_id, name',
      )
      // Only the copy that really sits in a severed device's config:
      // org-only entries, hub-local phantoms, and other members'
      // devices are untouched.
      expect(rows.map((row) => [row.device_id, row.name, row.credentials_stale])).toEqual([
        ['d1', 'github', 1],
        ['d1', 'linear', 0],
        ['d2', 'github', 0],
        ['d3', 'github', 0],
      ])
      expect(rows[0]?.credentials_stale_reason).toContain('removed from the workspace')
      expect(
        (await db.get<{ n: number }>(`SELECT COUNT(*)::int AS n FROM user_mcp_credentials`))?.n,
      ).toBe(0)
    } finally {
      await db.close()
    }
  })
})
