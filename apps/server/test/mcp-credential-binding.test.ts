/**
 * MCP credential AAD identity-binding tests (#28).
 *
 * Mirrors `test/provider-credential-binding.test.ts` (C10):
 *   - Org MCP server maps (`mcp_servers`) and per-user MCP credential maps
 *     (`user_mcp_credentials`) are sealed as v2 AAD-bound ciphertexts tied to
 *     their exact row and column identity (`orgId`, `userId`, `serverName`, `field`).
 *   - Transplanting ciphertext across users, orgs, server names, or columns
 *     (`environment` <-> `headers`) fails GCM authentication.
 *   - Legacy v1 unbound ciphertexts still open and lazily upgrade to v2 on load.
 *   - `assertBackupSecretsReadable` validates v2 AAD rows for both tables.
 */
import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { assertBackupSecretsReadable, type BackupArchive } from '../src/backup.js'
import {
  currentMcpServerConsents,
  mcpServerTargetHash,
  mergeUserMcpCredentials,
  openMcpServerDefinition,
  openMcpServerMap,
  orgMcpServerAad,
  resolveEffectiveMcpDefinitions,
  sealMcpServerMap,
  userMcpCredentialAad,
  type McpServerRow,
  type UserMcpCredentialRow,
} from '../src/mcp.js'
import { createTestDb } from './helpers/db.js'

const ENV: NodeJS.ProcessEnv = { INSTANCE_SECRET_KEY: 'cd'.repeat(32) }
const NOW = '2026-12-16T00:00:00.000Z'

describe('MCP credential AAD identity binding (#28)', () => {
  it('seals org and user MCP maps in v2 format and rejects wrong identities or swapped columns', () => {
    const orgEnvAad = orgMcpServerAad({ orgId: 'org-1', name: 'github', field: 'environment' })
    const orgHdrAad = orgMcpServerAad({ orgId: 'org-1', name: 'github', field: 'headers' })
    const otherOrgAad = orgMcpServerAad({ orgId: 'org-2', name: 'github', field: 'environment' })

    const orgCipher = sealMcpServerMap({ TOKEN: 'org-secret' }, orgEnvAad, ENV)!
    expect(orgCipher.startsWith('v2.')).toBe(true)
    expect(openMcpServerMap(orgCipher, orgEnvAad, ENV)).toEqual({ TOKEN: 'org-secret' })
    expect(openMcpServerMap(orgCipher, orgHdrAad, ENV)).toBeNull()
    expect(openMcpServerMap(orgCipher, otherOrgAad, ENV)).toBeNull()
    expect(openMcpServerMap(orgCipher, undefined, ENV)).toBeNull()

    const aliceAad = userMcpCredentialAad({
      orgId: 'org-1',
      userId: 'alice',
      serverName: 'github',
      field: 'environment',
    })
    const bobAad = userMcpCredentialAad({
      orgId: 'org-1',
      userId: 'bob',
      serverName: 'github',
      field: 'environment',
    })
    const aliceLinearAad = userMcpCredentialAad({
      orgId: 'org-1',
      userId: 'alice',
      serverName: 'linear',
      field: 'environment',
    })
    const aliceHdrAad = userMcpCredentialAad({
      orgId: 'org-1',
      userId: 'alice',
      serverName: 'github',
      field: 'headers',
    })

    const aliceCipher = sealMcpServerMap({ GITHUB_TOKEN: 'ghp_alice' }, aliceAad, ENV)!
    expect(aliceCipher.startsWith('v2.')).toBe(true)
    expect(openMcpServerMap(aliceCipher, aliceAad, ENV)).toEqual({ GITHUB_TOKEN: 'ghp_alice' })
    expect(openMcpServerMap(aliceCipher, bobAad, ENV)).toBeNull()
    expect(openMcpServerMap(aliceCipher, aliceLinearAad, ENV)).toBeNull()
    expect(openMcpServerMap(aliceCipher, aliceHdrAad, ENV)).toBeNull()
    expect(openMcpServerMap(aliceCipher, orgEnvAad, ENV)).toBeNull()
  })

  it('rejects transplanted user_mcp_credentials ciphertexts across users in SQL', async () => {
    const db = await createTestDb()
    try {
      const orgEnvCipher = sealMcpServerMap(
        { SHARED: '1' },
        orgMcpServerAad({ orgId: 'org-1', name: 'github', field: 'environment' }),
        ENV,
      )
      await db.run(
        `INSERT INTO mcp_servers (org_id, name, type, command_json, url, environment_ciphertext, headers_ciphertext, enabled, created_at, updated_at)
         VALUES ('org-1', 'github', 'local', '["npx","-y","gh"]', NULL, $1, NULL, 1, $2, $2)`,
        [orgEnvCipher, NOW],
      )

      const aliceCipher = sealMcpServerMap(
        { GITHUB_TOKEN: 'alice-pat' },
        userMcpCredentialAad({ orgId: 'org-1', userId: 'alice', serverName: 'github', field: 'environment' }),
        ENV,
      )
      const pin = mcpServerTargetHash(
        {
          type: 'local',
          command: ['npx', '-y', 'gh'],
          url: null,
          environment: { SHARED: '1' },
          headers: {},
        },
        ENV,
      )
      await db.run(
        `INSERT INTO user_mcp_credentials (org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, definition_sha256, updated_at)
         VALUES ('org-1', 'alice', 'github', $1, NULL, $2, $3)`,
        [aliceCipher, pin, NOW],
      )

      // Control: Alice opens her own credential
      const consents = await currentMcpServerConsents(db, 'org-1', ['github'], ENV)
      const aliceDefs = await resolveEffectiveMcpDefinitions(db, 'org-1', 'alice', consents, ENV)
      expect(aliceDefs).toHaveLength(1)
      expect(aliceDefs[0]?.environment).toEqual({ SHARED: '1', GITHUB_TOKEN: 'alice-pat' })

      // Transplant Alice's ciphertext into Bob's row in SQL
      await db.run(
        `INSERT INTO user_mcp_credentials (org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, definition_sha256, updated_at)
         VALUES ('org-1', 'bob', 'github', $1, NULL, $2, $3)`,
        [aliceCipher, pin, NOW],
      )
      // Bob cannot decrypt Alice's transplanted secret
      const bobDefs = await resolveEffectiveMcpDefinitions(db, 'org-1', 'bob', consents, ENV)
      expect(bobDefs).toEqual([])

      // Direct unit check on mergeUserMcpCredentials & openMcpServerDefinition
      const serverRow: McpServerRow = {
        org_id: 'org-1',
        name: 'github',
        type: 'local',
        command_json: '["npx","-y","gh"]',
        url: null,
        environment_ciphertext: orgEnvCipher,
        headers_ciphertext: null,
        enabled: 1,
        created_at: NOW,
        updated_at: NOW,
      }
      const baseDef = openMcpServerDefinition(serverRow, ENV)!
      const stolenCred: UserMcpCredentialRow = {
        org_id: 'org-1',
        user_id: 'bob',
        server_name: 'github',
        environment_ciphertext: aliceCipher,
        headers_ciphertext: null,
        definition_sha256: pin,
        updated_at: NOW,
      }
      expect(mergeUserMcpCredentials(baseDef, stolenCred, ENV)).toBeNull()
    } finally {
      await db.close()
    }
  })

  it('opens legacy v1 MCP ciphertexts and lazily upgrades both tables to v2 on load', async () => {
    const db = await createTestDb()
    try {
      const legacyOrg = sealMcpServerMap({ SHARED: 'legacy-org' }, undefined, ENV)!
      const legacyUser = sealMcpServerMap({ GITHUB_TOKEN: 'legacy-user' }, undefined, ENV)!
      expect(legacyOrg.startsWith('v1.')).toBe(true)
      expect(legacyUser.startsWith('v1.')).toBe(true)

      await db.run(
        `INSERT INTO mcp_servers (org_id, name, type, command_json, url, environment_ciphertext, headers_ciphertext, enabled, created_at, updated_at)
         VALUES ('org-1', 'github', 'local', '["npx","-y","gh"]', NULL, $1, NULL, 1, $2, $2)`,
        [legacyOrg, NOW],
      )
      await db.run(
        `INSERT INTO user_mcp_credentials (org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, definition_sha256, updated_at)
         VALUES ('org-1', 'alice', 'github', $1, NULL, $2, $3)`,
        [
          legacyUser,
          mcpServerTargetHash(
            {
              type: 'local',
              command: ['npx', '-y', 'gh'],
              url: null,
              environment: { SHARED: 'legacy-org' },
              headers: {},
            },
            ENV,
          ),
          NOW,
        ],
      )

      const defs = await resolveEffectiveMcpDefinitions(
        db,
        'org-1',
        'alice',
        await currentMcpServerConsents(db, 'org-1', ['github'], ENV),
        ENV,
      )
      expect(defs).toHaveLength(1)
      expect(defs[0]?.environment).toEqual({ SHARED: 'legacy-org', GITHUB_TOKEN: 'legacy-user' })

      const upgradedOrg = await db.get<{ environment_ciphertext: string }>(
        `SELECT environment_ciphertext FROM mcp_servers WHERE org_id = 'org-1' AND name = 'github'`,
      )
      const upgradedUser = await db.get<{ environment_ciphertext: string }>(
        `SELECT environment_ciphertext FROM user_mcp_credentials WHERE org_id = 'org-1' AND user_id = 'alice' AND server_name = 'github'`,
      )
      expect(upgradedOrg?.environment_ciphertext.startsWith('v2.')).toBe(true)
      expect(upgradedUser?.environment_ciphertext.startsWith('v2.')).toBe(true)
    } finally {
      await db.close()
    }
  })

  it('backup restore key check validates v2 AAD-bound mcp_servers and user_mcp_credentials rows', () => {
    const orgCipher = sealMcpServerMap(
      { API_KEY: 'org-val' },
      orgMcpServerAad({ orgId: 'org-1', name: 'linear', field: 'headers' }),
      ENV,
    )!
    const userCipher = sealMcpServerMap(
      { Authorization: 'Bearer user-val' },
      userMcpCredentialAad({ orgId: 'org-1', userId: 'u1', serverName: 'linear', field: 'headers' }),
      ENV,
    )!

    const archive = {
      format: 'overseeker-backup',
      formatVersion: 1,
      manifest: { schemaVersion: '40', createdAt: NOW, appVersion: '0.2.0', tables: 2, rows: 2 },
      tables: {
        mcp_servers: [
          {
            org_id: 'org-1',
            name: 'linear',
            type: 'remote',
            command_json: null,
            url: 'https://mcp.linear.example/sse',
            environment_ciphertext: null,
            headers_ciphertext: orgCipher,
            enabled: 1,
            created_at: NOW,
            updated_at: NOW,
          },
        ],
        user_mcp_credentials: [
          {
            org_id: 'org-1',
            user_id: 'u1',
            server_name: 'linear',
            environment_ciphertext: null,
            headers_ciphertext: userCipher,
            definition_sha256: null,
            updated_at: NOW,
          },
        ],
      },
    } as unknown as BackupArchive

    // Valid archive with matching key passes
    expect(() => assertBackupSecretsReadable(archive, ENV)).not.toThrow()

    // Wrong key fails
    expect(() =>
      assertBackupSecretsReadable(archive, {
        INSTANCE_SECRET_KEY: randomBytes(32).toString('hex'),
      }),
    ).toThrow(/INSTANCE_SECRET_KEY/)

    // Transplanted row inside backup archive fails even under the right key
    const tampered = {
      ...archive,
      tables: {
        ...archive.tables,
        user_mcp_credentials: [
          {
            ...archive.tables.user_mcp_credentials[0],
            user_id: 'attacker',
          },
        ],
      },
    } as unknown as BackupArchive
    expect(() => assertBackupSecretsReadable(tampered, ENV)).toThrow(/cannot be decrypted/)
  })
})
