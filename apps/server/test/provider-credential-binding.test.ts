/**
 * Provider-credential binding tests (C10).
 *
 * Sealed provider credentials are bound to their row (org, provider,
 * env var) as GCM additional authenticated data: a ciphertext copied
 * into another provider's row — the adjudicated probe swapped two rows'
 * ciphertexts in SQL and both decrypted to each other's secrets — must
 * fail authentication instead of silently substituting credentials.
 *
 * Compatibility is part of the contract: credentials sealed before the
 * binding existed (the unbound `v1` format) still open, and are
 * re-sealed bound to their row the first time they are loaded.
 *
 * Run from `apps/server`:
 *   npx vitest run test/provider-credential-binding.test.ts
 */
import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { assertBackupSecretsReadable, type BackupArchive } from '../src/backup.js'
import type { Db } from '../src/db.js'
import {
  loadProviderCredentialEnv,
  openProviderCredential,
  sealProviderCredential,
  type ProviderCredentialIdentity,
} from '../src/providers.js'
import { createTestDb } from './helpers/db.js'

const ENV: NodeJS.ProcessEnv = { INSTANCE_SECRET_KEY: 'ab'.repeat(32) }
const ORG = 'org-1'
const ANTHROPIC: ProviderCredentialIdentity = {
  orgId: ORG,
  provider: 'anthropic',
  envVar: 'ANTHROPIC_API_KEY',
}
const OPENAI: ProviderCredentialIdentity = { orgId: ORG, provider: 'openai', envVar: 'OPENAI_API_KEY' }
const NOW = '2026-12-14T00:00:00.000Z'

async function insertCredential(
  db: Db,
  identity: ProviderCredentialIdentity,
  ciphertext: string,
): Promise<void> {
  await db.run(
    `INSERT INTO provider_credentials (org_id, provider, env_var, secret_ciphertext, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $5)`,
    [identity.orgId, identity.provider, identity.envVar, ciphertext, NOW],
  )
}

async function storedCiphertext(db: Db, provider: string): Promise<string> {
  const row = await db.get<{ secret_ciphertext: string }>(
    'SELECT secret_ciphertext FROM provider_credentials WHERE org_id = $1 AND provider = $2',
    [ORG, provider],
  )
  return row!.secret_ciphertext
}

describe('provider credential AAD binding (C10)', () => {
  it('seals bound credentials in the v2 format and opens them for their own row only', () => {
    const ciphertext = sealProviderCredential('sk-ant', ANTHROPIC, ENV)
    expect(ciphertext.startsWith('v2.')).toBe(true)
    expect(openProviderCredential(ciphertext, ANTHROPIC, ENV)).toBe('sk-ant')
    // Another row's identity — or no identity at all — cannot open it.
    expect(openProviderCredential(ciphertext, OPENAI, ENV)).toBeNull()
    expect(openProviderCredential(ciphertext, undefined, ENV)).toBeNull()
  })

  it('a ciphertext transplanted into another provider row no longer decrypts', async () => {
    const db = await createTestDb()
    try {
      await insertCredential(db, ANTHROPIC, sealProviderCredential('sk-ant-secret', ANTHROPIC, ENV))
      await insertCredential(db, OPENAI, sealProviderCredential('sk-oai-secret', OPENAI, ENV))
      // Control: both load under their own env vars.
      expect(await loadProviderCredentialEnv(db, ORG, ENV)).toEqual({
        ANTHROPIC_API_KEY: 'sk-ant-secret',
        OPENAI_API_KEY: 'sk-oai-secret',
      })
      // The adjudicated attack: swap the two rows' ciphertexts in SQL.
      const a = await storedCiphertext(db, 'anthropic')
      const b = await storedCiphertext(db, 'openai')
      await db.run('UPDATE provider_credentials SET secret_ciphertext = $1 WHERE provider = $2', [b, 'anthropic'])
      await db.run('UPDATE provider_credentials SET secret_ciphertext = $1 WHERE provider = $2', [a, 'openai'])
      // Neither row opens now — the swap is detected, not silently served.
      expect(await loadProviderCredentialEnv(db, ORG, ENV)).toEqual({})
    } finally {
      await db.close()
    }
  })

  it('legacy unbound credentials still open and are upgraded to the bound format on load', async () => {
    const db = await createTestDb()
    try {
      // Exactly what pre-binding code wrote: seal with no identity (v1).
      const legacy = sealProviderCredential('sk-legacy', undefined, ENV)
      expect(legacy.startsWith('v1.')).toBe(true)
      await insertCredential(db, ANTHROPIC, legacy)
      expect(await loadProviderCredentialEnv(db, ORG, ENV)).toEqual({
        ANTHROPIC_API_KEY: 'sk-legacy',
      })
      // The load re-sealed the row bound to its identity…
      const upgraded = await storedCiphertext(db, 'anthropic')
      expect(upgraded.startsWith('v2.')).toBe(true)
      // …so transplanting it now fails like any bound ciphertext.
      await insertCredential(db, OPENAI, sealProviderCredential('sk-oai-secret', OPENAI, ENV))
      await db.run('UPDATE provider_credentials SET secret_ciphertext = $1 WHERE provider = $2', [
        upgraded,
        'openai',
      ])
      const env = await loadProviderCredentialEnv(db, ORG, ENV)
      expect(env.OPENAI_API_KEY).toBeUndefined()
      expect(env.ANTHROPIC_API_KEY).toBe('sk-legacy')
    } finally {
      await db.close()
    }
  })

  it('the restore key check understands bound credentials (right key passes, wrong key refuses)', () => {
    const ciphertext = sealProviderCredential('sk-bound', ANTHROPIC, ENV)
    const archive = {
      format: 'overseeker-backup',
      formatVersion: 1,
      manifest: { schemaVersion: '24', createdAt: NOW, appVersion: '0.2.0', tables: 1, rows: 1 },
      tables: {
        provider_credentials: [
          {
            org_id: ORG,
            provider: 'anthropic',
            env_var: 'ANTHROPIC_API_KEY',
            secret_ciphertext: ciphertext,
            created_at: NOW,
            updated_at: NOW,
          },
        ],
      },
    } as unknown as BackupArchive
    expect(() => assertBackupSecretsReadable(archive, ENV)).not.toThrow()
    expect(() =>
      assertBackupSecretsReadable(archive, {
        INSTANCE_SECRET_KEY: randomBytes(32).toString('hex'),
      }),
    ).toThrow(/INSTANCE_SECRET_KEY/)
  })
})
