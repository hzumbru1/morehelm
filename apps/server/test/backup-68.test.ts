/**
 * Backup hardening tests (#68): transient credentials never leave in an
 * archive, an admin session alone can't download or restore one, and
 * the backup taken right before an upgrade restores after it.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { TRANSIENT_TABLES, exportBackup, restoreBackup, validateBackup } from '../src/backup.js'
import { SCHEMA_VERSION, migrate, type Db } from '../src/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerBackupRoutes } from '../src/routes/backup.js'
import { generateTotpCode, generateTotpSecret, sealTotpSecret } from '../src/totp.js'
import { createTestDb } from './helpers/db.js'

let db: Db
let app: FastifyInstance
let adminCookie = ''
let adminId = ''
let orgId = ''
const NOW = '2026-12-17T12:00:00.000Z'

beforeEach(async () => {
  process.env.INSTANCE_SECRET_KEY = randomBytes(32).toString('hex')
  db = await createTestDb()
  app = Fastify()
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerBackupRoutes(app, db)
  await app.ready()
  resetRateLimits()
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'admin68@example.com', password: 'password12345', name: 'Admin' },
  })
  expect(res.statusCode).toBe(200)
  const raw = res.headers['set-cookie']
  adminCookie = (Array.isArray(raw) ? raw[0] : raw)?.split(';')[0] ?? ''
  adminId = res.json().user.id
  orgId = res.json().org.id
  await db.run(
    'INSERT INTO devices (id, org_id, name, kind, status, capabilities_json, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    ['dev-1', orgId, 'Mac', 'open-terminal', 'offline', '{}', NOW],
  )
})
afterEach(async () => {
  await app.close()
  await db.close()
  delete process.env.INSTANCE_SECRET_KEY
})

function download(payload: unknown = { password: 'password12345' }) {
  return app.inject({ method: 'POST', url: '/api/admin/backup', headers: { cookie: adminCookie }, payload: payload as never })
}

describe('transient tables (#68)', () => {
  it('keeps sessions, OIDC state and unclaimed pairing codes out of the archive entirely', async () => {
    await db.run(
      'INSERT INTO oidc_states (state, nonce, code_verifier, redirect_uri, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,$5)',
      ['raw-state', 'raw-nonce', 'raw-pkce-verifier', 'https://hub/cb', NOW],
    )
    await db.run(
      'INSERT INTO pairing_codes (id, org_id, code_hash, created_by, created_at, expires_at) VALUES ($1,$2,$3,$4,$5,$5)',
      ['pc-1', orgId, 'pairing-hash', adminId, NOW],
    )
    const archive = await exportBackup(db)
    for (const table of TRANSIENT_TABLES) expect(archive.tables).not.toHaveProperty(table)
    const json = JSON.stringify(archive)
    for (const secret of ['raw-state', 'raw-nonce', 'raw-pkce-verifier', 'pairing-hash']) {
      expect(json).not.toContain(secret)
    }
    expect(archive.manifest.tables).toBe(Object.keys(archive.tables).length)
  })
})

describe('fresh re-authentication (#68)', () => {
  it('refuses download and restore on the session cookie alone', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/admin/backup', headers: { cookie: adminCookie } })).statusCode).toBe(404)
    expect((await download({})).statusCode).toBe(401)
    expect((await download({ password: 'wrong-password' })).statusCode).toBe(401)
    const ok = await download()
    expect(ok.statusCode).toBe(200)
    const archive = JSON.parse(ok.body)

    const refused = await app.inject({
      method: 'POST',
      url: '/api/admin/backup/restore',
      headers: { cookie: adminCookie },
      payload: { confirmation: 'RESTORE', archive },
    })
    expect(refused.statusCode).toBe(401)
    expect(await db.all('SELECT id FROM devices')).toHaveLength(1)
    const audits = await db.all<{ action: string; metadata_json: string }>(
      "SELECT action, metadata_json FROM audit_events WHERE action = 'backup.reauth_failed'",
    )
    expect(audits.length).toBeGreaterThanOrEqual(3)
    expect(JSON.stringify(audits)).not.toContain('wrong-password')
  })

  it('requires a two-factor code when one is enabled, and each code works once', async () => {
    const secret = generateTotpSecret()
    await db.run(
      'INSERT INTO user_totp (user_id, secret_ciphertext, enabled, recovery_hashes_json, enabled_at, updated_at) VALUES ($1,$2,1,$3,$4,$4)',
      [adminId, sealTotpSecret(secret), '[]', NOW],
    )
    expect((await download()).statusCode).toBe(401)
    const code = generateTotpCode(secret)
    expect((await download({ password: 'password12345', totpCode: code })).statusCode).toBe(200)
    // Replay of the same code is not a second authorization.
    expect((await download({ password: 'password12345', totpCode: code })).statusCode).toBe(401)
  })

  it('lets an SSO-only admin in on a fresh session and refuses an old one', async () => {
    await db.run("UPDATE users SET password_hash = 'oidc$sso-only' WHERE id = $1", [adminId])
    expect((await download({})).statusCode).toBe(200)
    await db.run('UPDATE sessions SET created_at = $1 WHERE user_id = $2', [
      new Date(Date.now() - 11 * 60_000).toISOString(),
      adminId,
    ])
    const stale = await download({})
    expect(stale.statusCode).toBe(401)
    expect(stale.json().error).toContain('fresh sign-in')
  })

  it('still requires the authenticator for an SSO admin who enrolled one (Phase 1 integration)', async () => {
    // The fresh session replaces the missing password, never the
    // second factor — the admin-recovery re-authentication (#35)
    // holds the same line, and backup must not be the weaker door.
    await db.run("UPDATE users SET password_hash = 'oidc$sso-only' WHERE id = $1", [adminId])
    const secret = generateTotpSecret()
    await db.run(
      'INSERT INTO user_totp (user_id, secret_ciphertext, enabled, recovery_hashes_json, enabled_at, updated_at) VALUES ($1,$2,1,$3,$4,$4)',
      [adminId, sealTotpSecret(secret), '[]', NOW],
    )
    expect((await download({})).statusCode).toBe(401)
    expect((await download({ totpCode: generateTotpCode(secret) })).statusCode).toBe(200)
  })
})

describe('older backups (#68)', () => {
  it('restores a pre-upgrade archive and migrates its rows on the way in', async () => {
    await db.run(
      `INSERT INTO conversations (id, org_id, user_id, device_id, harness, title, created_at, updated_at)
       VALUES ('conv-1', $1, $2, 'dev-1', 'mock', 'Old chat', $3, $3)`,
      [orgId, adminId, NOW],
    )
    await db.run(
      `INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('m1', 'conv-1', 'user', 'hello', $1)`,
      [NOW],
    )
    const current = await exportBackup(db)
    // Rewind the archive to a schema-24 shape: later tables absent,
    // later columns absent, transient credentials present the way old
    // exports wrote them.
    const old = JSON.parse(JSON.stringify(current)) as typeof current
    old.manifest.schemaVersion = '24'
    for (const table of [
      'conversation_shares', 'user_memories', 'user_memory_settings', 'research_runs',
      'user_instructions', 'user_mcp_credentials', 'org_skills', 'device_org_skills',
      'org_plugins', 'org_governance_policies', 'legal_acceptances', 'scim_tokens',
      'scim_user_links', 'scim_groups', 'scim_group_members', 'user_totp',
      'user_org_skill_settings', 'instance_admins',
    ]) delete old.tables[table]
    const drop = (table: string, ...cols: string[]) =>
      old.tables[table]?.forEach((row) => cols.forEach((c) => delete row[c]))
    drop('devices', 'owner_user_id', 'disconnected_at')
    drop('orgs', 'device_registration_roles_json', 'device_registration_updated_at')
    drop('conversations', 'computer_use', 'enabled_mcp_servers_json', 'plan_mode')
    drop('messages', 'rewound')
    drop('finished_runs', 'error', 'assistant_message_id')
    drop('rich_artifacts', 'org_share_token', 'org_shared_at', 'org_share_expires_at')
    old.tables.schema_migrations = [{ version: '24', applied_at: NOW }]
    old.tables.sessions = [{ token_hash: 'old-session-hash', user_id: adminId, expires_at: NOW, created_at: NOW }]
    old.tables.oidc_states = [{
      state: 's', nonce: 'n', code_verifier: 'v', redirect_uri: 'https://hub/cb', created_at: NOW, expires_at: NOW,
    }]

    const target = await createTestDb()
    try {
      const validated = await validateBackup(target, old)
      expect(validated.manifest.schemaVersion).toBe('24')
      expect(validated.tables.sessions).toEqual([])
      await restoreBackup(target, validated)

      // The device predates per-user isolation; the migration backfill
      // must give it an owner rather than leaving it org-shared.
      const device = await target.get<{ owner_user_id: string | null }>(
        "SELECT owner_user_id FROM devices WHERE id = 'dev-1'",
      )
      expect(device?.owner_user_id).toBe(adminId)
      const conv = await target.get<{ plan_mode: number; computer_use: number }>(
        "SELECT plan_mode, computer_use FROM conversations WHERE id = 'conv-1'",
      )
      expect(conv).toEqual({ plan_mode: 0, computer_use: 0 })
      expect(await target.all('SELECT token_hash FROM sessions')).toEqual([])
      expect(await target.all('SELECT state FROM oidc_states')).toEqual([])
      // instance_admins didn't exist yet: the earliest account is promoted.
      expect(await target.all<{ user_id: string }>('SELECT user_id FROM instance_admins')).toEqual([
        { user_id: adminId },
      ])
      const versions = await target.all<{ version: string }>('SELECT version FROM schema_migrations')
      expect(versions.map((v) => v.version)).toContain(SCHEMA_VERSION)
      expect(await target.all('SELECT id FROM messages')).toHaveLength(1)
    } finally {
      await target.close()
    }
  })

  it('still refuses a newer hub, unknown shapes, and same-version corruption', async () => {
    const current = await exportBackup(db)
    const newer = { ...current, manifest: { ...current.manifest, schemaVersion: '999' } }
    await expect(validateBackup(db, newer)).rejects.toThrow(/newer hub/)

    const unknownTable = JSON.parse(JSON.stringify(current))
    unknownTable.manifest.schemaVersion = '24'
    unknownTable.tables.evil_table = []
    await expect(validateBackup(db, unknownTable)).rejects.toThrow(/unknown table/)

    const unknownColumn = JSON.parse(JSON.stringify(current))
    unknownColumn.manifest.schemaVersion = '24'
    unknownColumn.tables.devices[0].hacker = 'x'
    await expect(validateBackup(db, unknownColumn)).rejects.toThrow(/unknown column/)

    const missing = JSON.parse(JSON.stringify(current))
    delete missing.tables.devices
    await expect(validateBackup(db, missing)).rejects.toThrow(/missing table "devices"/)

    const truncated = JSON.parse(JSON.stringify(current))
    truncated.tables.devices = [{ id: 'dev-1' }]
    await expect(validateBackup(db, truncated)).rejects.toThrow(/missing column/)
  })

  it('refuses an old archive whose rows cannot satisfy a later NOT NULL column without a default', async () => {
    // No such column exists in the additive history today, so simulate
    // the shape by checking the default parser's contract directly:
    // literals are honoured, expressions are not invented.
    const { literalColumnDefault } = await import('../src/backup.js')
    expect(literalColumnDefault({ defaultExpr: '0' })).toBe(0)
    expect(literalColumnDefault({ defaultExpr: "'[]'::text" })).toBe('[]')
    expect(literalColumnDefault({ defaultExpr: "'it''s'::text" })).toBe("it's")
    expect(literalColumnDefault({ defaultExpr: 'true' })).toBe(true)
    expect(literalColumnDefault({ defaultExpr: 'now()' })).toBeUndefined()
    expect(literalColumnDefault({ defaultExpr: null })).toBeUndefined()
  })

  it('restores a pre-v40 archive with case-duplicate SCIM groups and an overlong research title (Phase 1 integration)', async () => {
    // #58 made the hub boot with 'Admins'/'admins' by reconciling
    // before the unique index, and #73 repairs overlong titles at
    // boot — but a backup written before those fixes carries both
    // defects in the file, where the live index and the strict title
    // check would reject exactly the pre-upgrade restore #68 promises.
    const current = await exportBackup(db)
    const old = JSON.parse(JSON.stringify(current)) as typeof current
    old.manifest.schemaVersion = '39'
    old.tables.scim_groups = [
      { id: 'g-early', org_id: orgId, display_name: 'Admins', external_id: null, mapped_role: 'admin', created_at: '2026-01-01T00:00:00.000Z', updated_at: NOW },
      { id: 'g-late', org_id: orgId, display_name: 'admins', external_id: 'ext-1', mapped_role: 'member', created_at: '2026-02-01T00:00:00.000Z', updated_at: NOW },
    ]
    old.tables.scim_group_members = [
      { org_id: orgId, group_id: 'g-late', user_id: adminId, added_at: NOW },
    ]
    old.tables.rich_artifacts = [{
      id: 'art-1', org_id: orgId, conversation_id: null, project_id: null,
      source_message_id: null, source_ref: null, kind: 'document',
      title: 'R'.repeat(260), origin: 'run', created_by: adminId, current_version: 1,
      org_share_token: null, org_shared_at: null, org_share_expires_at: null,
      created_at: NOW, updated_at: NOW,
    }]
    const target = await createTestDb()
    try {
      const validated = await validateBackup(target, old)
      expect([...(validated.tables.rich_artifacts![0]!.title as string)]).toHaveLength(200)
      await restoreBackup(target, validated)
      const groups = await target.all<{ id: string; display_name: string; mapped_role: string | null }>(
        'SELECT id, display_name, mapped_role FROM scim_groups',
      )
      // Earliest survives; disagreement on the role leaves it unmapped.
      expect(groups).toEqual([{ id: 'g-early', display_name: 'Admins', mapped_role: null }])
      expect(await target.all('SELECT group_id, user_id FROM scim_group_members')).toEqual([
        { group_id: 'g-early', user_id: adminId },
      ])
      // The index is back before the restore returns.
      const idx = await target.all("SELECT indexname FROM pg_indexes WHERE indexname = 'idx_scim_groups_org_lower_name'")
      expect(idx).toHaveLength(1)
      const art = await target.get<{ title: string }>("SELECT title FROM rich_artifacts WHERE id = 'art-1'")
      expect([...(art?.title ?? '')]).toHaveLength(200)
      expect(art?.title.endsWith('…')).toBe(true)
    } finally {
      await target.close()
    }
    // Same-version archives keep the strict title check.
    const strict = JSON.parse(JSON.stringify(current)) as typeof current
    strict.tables.rich_artifacts = old.tables.rich_artifacts!.map((r) => ({
      ...r,
      org_editable: 0,
      title: 'R'.repeat(260),
    }))
    await expect(validateBackup(db, strict)).rejects.toThrow(/title exceeds/)
  })
})

describe('claimed pairing codes, astral titles, orphans, and migration rollback', () => {
  const artifact = (id: string, title: string) => ({
    id, org_id: orgId, conversation_id: null, project_id: null,
    source_message_id: null, source_ref: null, kind: 'document',
    title, origin: 'run', created_by: adminId, current_version: 1,
    org_share_token: null, org_shared_at: null, org_share_expires_at: null,
    created_at: NOW, updated_at: NOW,
  })

  it('a pre-v25 restore gives a paired device to the member who paired it, not the org owner', async () => {
    // Bob is a plain member with no audit trail for the device: the
    // claimed pairing code is the only record naming him, and dropping
    // the whole table handed his device to the org owner.
    const bob = 'bob-member'
    await db.run('INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1,$2,$3,$4,$5)',
      [bob, 'bob68@example.com', 'Bob', 'x', NOW])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,$3)', [orgId, bob, 'member'])
    await db.run(
      `INSERT INTO pairing_codes (id, org_id, code_hash, created_by, created_at, expires_at, claimed_at, device_id)
       VALUES ('pc-claimed',$1,'claimed-hash',$2,$3,$3,$3,'dev-1')`,
      [orgId, bob, NOW],
    )
    await db.run(
      `INSERT INTO pairing_codes (id, org_id, code_hash, created_by, created_at, expires_at)
       VALUES ('pc-live',$1,'live-hash',$2,$3,$3)`,
      [orgId, bob, NOW],
    )
    const current = await exportBackup(db)
    // Spent history travels; the live credential doesn't.
    expect(current.tables.pairing_codes!.map((r) => r.id)).toEqual(['pc-claimed'])
    expect(JSON.stringify(current)).not.toContain('live-hash')

    const old = JSON.parse(JSON.stringify(current)) as typeof current
    old.manifest.schemaVersion = '24'
    old.tables.devices!.forEach((row) => { delete row.owner_user_id; delete row.disconnected_at })
    old.tables.audit_events = []
    // An old export carried the live code too; validation must drop it.
    old.tables.pairing_codes!.push({
      id: 'pc-live', org_id: orgId, code_hash: 'live-hash', created_by: bob,
      created_at: NOW, expires_at: NOW, claimed_at: null, device_id: null,
    })
    const target = await createTestDb()
    try {
      const validated = await validateBackup(target, old)
      expect(validated.tables.pairing_codes!.map((r) => r.id)).toEqual(['pc-claimed'])
      await restoreBackup(target, validated)
      expect(
        (await target.get<{ owner_user_id: string }>("SELECT owner_user_id FROM devices WHERE id = 'dev-1'"))?.owner_user_id,
      ).toBe(bob)
      expect(await target.all('SELECT id FROM pairing_codes')).toEqual([{ id: 'pc-claimed' }])
    } finally {
      await target.close()
    }
    // A same-version export from before claimed codes travelled has no
    // table at all; that still restores.
    const before = JSON.parse(JSON.stringify(current)) as typeof current
    delete before.tables.pairing_codes
    await expect(validateBackup(db, before)).resolves.toBeTruthy()
  })

  it('the boot repair caps an emoji title in UTF-16 units, so the hub\'s own backup restores', async () => {
    // 150 emoji: 150 code points to Postgres LENGTH, 300 UTF-16 units
    // to every JavaScript cap. The SQL repair saw a title that fit.
    const title = '🧠'.repeat(150)
    expect(title.length).toBe(300)
    await db.run(
      `INSERT INTO rich_artifacts (id, org_id, kind, title, origin, created_by, current_version, created_at, updated_at)
       VALUES ('art-emoji',$1,'document',$2,'run',$3,1,$4,$4)`,
      [orgId, title, adminId, NOW],
    )
    await migrate(db)
    const repaired = (await db.get<{ title: string }>("SELECT title FROM rich_artifacts WHERE id = 'art-emoji'"))!.title
    expect(repaired.length).toBeLessThanOrEqual(200)
    expect(repaired.endsWith('…')).toBe(true)
    // No lone surrogate at the cut.
    expect((repaired as unknown as { isWellFormed(): boolean }).isWellFormed()).toBe(true)
    // Same-version validation is strict, and now it passes.
    await expect(validateBackup(db, await exportBackup(db))).resolves.toBeTruthy()
  })

  it('drops pre-v23 orphan artifact versions like the boot migration, and keeps the real ones', async () => {
    const current = await exportBackup(db)
    const old = JSON.parse(JSON.stringify(current)) as typeof current
    old.manifest.schemaVersion = '22'
    old.tables.rich_artifacts = [artifact('art-1', 'Kept')]
    old.tables.rich_artifact_versions = [
      { id: 'v-1', artifact_id: 'art-1', version: 1, content: '# Kept', created_by: adminId, created_at: NOW },
      { id: 'v-orphan', artifact_id: 'art-deleted', version: 1, content: '# Gone', created_by: adminId, created_at: NOW },
    ]
    const target = await createTestDb()
    try {
      const validated = await validateBackup(target, old)
      expect(validated.tables.rich_artifact_versions!.map((r) => r.id)).toEqual(['v-1'])
      await restoreBackup(target, validated)
      expect(await target.all('SELECT id FROM rich_artifact_versions')).toEqual([{ id: 'v-1' }])
    } finally {
      await target.close()
    }
    // From v23 on the foreign key makes orphans impossible in a real
    // database, so one in an archive is still corruption.
    const newer = JSON.parse(JSON.stringify(old)) as typeof current
    newer.manifest.schemaVersion = '23'
    await expect(validateBackup(db, newer)).rejects.toThrow(/not in the archive/)
  })

  it('a migration failure over restored rows rolls the whole restore back', async () => {
    const current = await exportBackup(db)
    const validated = await validateBackup(db, JSON.parse(JSON.stringify(current)))
    // Rows the load will accept (the target's kind constraint is gone,
    // the way a hand-repaired database might be) but the migration
    // won't: it re-adds the constraint, and this kind can't satisfy it.
    validated.tables.rich_artifacts = [{ ...artifact('art-evil', 'Evil'), kind: 'evil' }]
    validated.tables.devices = []
    await db.run('ALTER TABLE rich_artifacts DROP CONSTRAINT IF EXISTS rich_artifacts_kind_check')
    await expect(restoreBackup(db, validated)).rejects.toThrow()
    // The hub keeps serving what it had: device intact, evil row absent.
    expect(await db.all('SELECT id FROM devices')).toEqual([{ id: 'dev-1' }])
    expect(await db.all('SELECT id FROM rich_artifacts')).toEqual([])
  })
})
