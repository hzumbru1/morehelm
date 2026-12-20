/**
 * Test database helpers.
 *
 * Every call to `createTestDb()` opens its own embedded in-memory Postgres
 * (PGlite `:memory:`) and applies the app schema, so each test file/suite is
 * fully isolated: rows never leak between suites and suites can run in
 * parallel. All access is async and uses Postgres `$1...` placeholders (see
 * `src/db.ts`); there is no SQLite path.
 */
import { createDb, type Db } from '../../src/db.js'

/**
 * Tables in child-first order. `resetTestDb` empties them while keeping the
 * schema, which is handy when one test wants a clean slate in the same
 * instance. `createTestDb` is cheap enough that a fresh instance is usually
 * clearer, though.
 */
const TABLES = [
  'user_totp',
  'scim_group_members',
  'scim_groups',
  'scim_user_links',
  'scim_tokens',
  'legal_acceptances',
  'org_governance_policies',
  'org_plugins',
  'device_org_skills',
  'org_skills',
  'user_mcp_credentials',
  'user_instructions',
  'research_runs',
  'user_memories',
  'user_memory_settings',
  'rich_artifact_versions',
  'rich_artifacts',
  'saved_prompts',
  'usage_events',
  'chat_attachments',
  'checkpoint_files',
  'checkpoints',
  'messages',
  'conversations',
  'conversation_shares',
  'provider_credentials',
  'device_mcp_servers',
  'mcp_servers',
  'devices',
  'sessions',
  'org_invites',
  'org_oidc_settings',
  'memberships',
  'orgs',
  'users',
] as const

/** Open a fresh isolated PGlite database with the Overseeker schema applied. */
export function createTestDb(): Promise<Db> {
  return createDb(':memory:')
}

/** Delete every row from every table, keeping the schema (and the instance). */
export async function resetTestDb(db: Db): Promise<void> {
  await db.exec(`TRUNCATE TABLE ${TABLES.join(', ')}`)
}

/** Close a test database. */
export async function closeTestDb(db: Db): Promise<void> {
  await db.close()
}
