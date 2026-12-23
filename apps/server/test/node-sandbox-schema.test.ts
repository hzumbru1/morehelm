/**
 * Schema v56 tests for device sandbox policies, conversation approval modes,
 * org governance flags, and audit action constants.
 */
import { describe, expect, it } from 'vitest'
import type {
  Conversation,
  ConversationApprovalMode,
  Device,
  DeviceSandboxBackend,
  DeviceSandboxMode,
  DeviceSandboxNetwork,
  DeviceSandboxPolicy,
  OrgGovernancePolicy,
} from '@overseeker/shared'
import { buildApp } from '../src/app.js'
import { AUDIT_ACTIONS } from '../src/audit.js'
import { SCHEMA_VERSION, migrate, newId, nowIso } from '../src/db.js'
import {
  DEFAULT_ORG_GOVERNANCE,
  getOrgGovernancePolicy,
  getOrgGovernanceRow,
  rowToOrgGovernance,
} from '../src/org-governance.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { createTestDb } from './helpers/db.js'

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

describe('schema v56 node sandboxing & auto-approval', () => {
  it('adds device sandbox columns, conversation approval_mode, and org governance flags with safe defaults', async () => {
    const db = await createTestDb()
    try {
      expect(SCHEMA_VERSION).toBe('59')

      const migrations = await db.all<{ version: string }>(
        'SELECT version FROM schema_migrations ORDER BY version',
      )
      expect(migrations.map((row) => row.version)).toContain(SCHEMA_VERSION)

      // Repeated migration must remain idempotent with inline CHECK constraints.
      await migrate(db)

      const now = nowIso()
      const orgId = newId()
      const userId = newId()
      const deviceId = newId()
      const convId = newId()

      await db.run(
        'INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)',
        [orgId, 'Sandbox Org', `sandbox-${orgId.slice(0, 8)}`, now],
      )
      await db.run(
        'INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)',
        [userId, `u-${userId.slice(0, 8)}@example.com`, 'Tester', 'hash', now],
      )

      // Legacy-style device insert omitting sandbox columns.
      await db.run(
        `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, created_at)
         VALUES ($1, $2, $3, 'Dev', 'open-terminal', 'unknown', '{}', $4)`,
        [deviceId, orgId, userId, now],
      )
      const deviceRow = await db.get<{
        sandbox_mode: string
        sandbox_backend: string
        sandbox_network: string
        sandbox_workspace_root: string | null
      }>(
        `SELECT sandbox_mode, sandbox_backend, sandbox_network, sandbox_workspace_root
           FROM devices WHERE id = $1`,
        [deviceId],
      )
      expect(deviceRow).toEqual({
        sandbox_mode: 'none',
        sandbox_backend: 'auto',
        sandbox_network: 'none',
        sandbox_workspace_root: null,
      })

      // Legacy-style conversation insert omitting approval_mode.
      await db.run(
        `INSERT INTO conversations (id, org_id, user_id, device_id, harness, title, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'mock', 'Legacy Chat', $5, $5)`,
        [convId, orgId, userId, deviceId, now],
      )
      const convRow = await db.get<{ approval_mode: string }>(
        'SELECT approval_mode FROM conversations WHERE id = $1',
        [convId],
      )
      expect(convRow).toEqual({ approval_mode: 'ask' })

      // CHECK constraints reject invalid enum/flag values.
      await expect(
        db.run("UPDATE devices SET sandbox_mode = 'invalid' WHERE id = $1", [deviceId]),
      ).rejects.toThrow()
      await expect(
        db.run("UPDATE devices SET sandbox_backend = 'invalid' WHERE id = $1", [deviceId]),
      ).rejects.toThrow()
      await expect(
        db.run("UPDATE devices SET sandbox_network = 'invalid' WHERE id = $1", [deviceId]),
      ).rejects.toThrow()
      await expect(
        db.run("UPDATE conversations SET approval_mode = 'invalid' WHERE id = $1", [convId]),
      ).rejects.toThrow()

      // Default OrgGovernancePolicy (no row in table yet).
      expect(DEFAULT_ORG_GOVERNANCE.requireSandboxedDevices).toBe(false)
      expect(DEFAULT_ORG_GOVERNANCE.allowAutoApproveUnsandboxed).toBe(true)
      const defaultPolicy = await getOrgGovernancePolicy(db, orgId)
      expect(defaultPolicy.requireSandboxedDevices).toBe(false)
      expect(defaultPolicy.allowAutoApproveUnsandboxed).toBe(true)

      // Legacy-style org_governance_policies insert omitting new booleans.
      await db.run(
        'INSERT INTO org_governance_policies (org_id, updated_at) VALUES ($1, $2)',
        [orgId, now],
      )
      const row = await getOrgGovernanceRow(db, orgId)
      expect(row?.require_sandboxed_devices).toBe(0)
      expect(row?.allow_auto_approve_unsandboxed).toBe(1)
      const mapped = rowToOrgGovernance(row)
      expect(mapped.requireSandboxedDevices).toBe(false)
      expect(mapped.allowAutoApproveUnsandboxed).toBe(true)

      await expect(
        db.run('UPDATE org_governance_policies SET require_sandboxed_devices = 2 WHERE org_id = $1', [orgId]),
      ).rejects.toThrow()
      await expect(
        db.run('UPDATE org_governance_policies SET allow_auto_approve_unsandboxed = -1 WHERE org_id = $1', [orgId]),
      ).rejects.toThrow()

      // Audit constants.
      expect(AUDIT_ACTIONS.toolAutoApproved).toBe('chat.tool_auto_approved')
      expect(AUDIT_ACTIONS.deviceSandboxUpdate).toBe('device.sandbox_update')

      // Compile-time check for shared types.
      const mode: DeviceSandboxMode = 'workspace'
      const backend: DeviceSandboxBackend = 'container'
      const network: DeviceSandboxNetwork = 'allowlist'
      const approvalMode: ConversationApprovalMode = 'auto_sandbox'
      const sandbox: DeviceSandboxPolicy = { mode, backend, network, workspaceRoot: '/workspace' }
      const deviceShape: Pick<Device, 'sandbox'> = { sandbox }
      const convShape: Pick<Conversation, 'approvalMode'> = { approvalMode }
      const govShape: Pick<
        OrgGovernancePolicy,
        'requireSandboxedDevices' | 'allowAutoApproveUnsandboxed'
      > = {
        requireSandboxedDevices: false,
        allowAutoApproveUnsandboxed: true,
      }
      expect(deviceShape.sandbox?.mode).toBe('workspace')
      expect(convShape.approvalMode).toBe('auto_sandbox')
      expect(govShape.allowAutoApproveUnsandboxed).toBe(true)
    } finally {
      await db.close()
    }
  })

  it('persists requireSandboxedDevices and allowAutoApproveUnsandboxed via GET/PUT /api/org/governance', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      resetRateLimits()
      const reg = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: {
          email: 'sandbox-gov@example.com',
          name: 'Owner',
          password: 'Password123!',
          orgName: 'Sandbox Gov Org',
        },
      })
      expect(reg.statusCode).toBe(200)
      const orgId = (reg.json() as { org: { id: string } }).org.id
      const headers = { cookie: sessionCookie(reg) }

      const initial = await app.inject({
        method: 'GET',
        url: '/api/org/governance',
        headers,
      })
      expect(initial.statusCode).toBe(200)
      expect(initial.json()).toMatchObject({
        requireSandboxedDevices: false,
        allowAutoApproveUnsandboxed: true,
      })

      const updated = await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers,
        payload: {
          requireSandboxedDevices: true,
          allowAutoApproveUnsandboxed: false,
        },
      })
      expect(updated.statusCode).toBe(200)
      expect(updated.json()).toMatchObject({
        requireSandboxedDevices: true,
        allowAutoApproveUnsandboxed: false,
      })

      // Omitting fields preserves stored values.
      const partial = await app.inject({
        method: 'PUT',
        url: '/api/org/governance',
        headers,
        payload: { allowEphemeralChats: false },
      })
      expect(partial.statusCode).toBe(200)
      expect(partial.json()).toMatchObject({
        allowEphemeralChats: false,
        requireSandboxedDevices: true,
        allowAutoApproveUnsandboxed: false,
      })

      const fetched = await app.inject({
        method: 'GET',
        url: '/api/org/governance',
        headers,
      })
      expect(fetched.statusCode).toBe(200)
      expect(fetched.json()).toMatchObject({
        requireSandboxedDevices: true,
        allowAutoApproveUnsandboxed: false,
      })

      const audit = await db.get<{ metadata_json: string | null }>(
        `SELECT metadata_json FROM audit_events
          WHERE org_id = $1 AND action = 'org.governance.update'
          ORDER BY created_at DESC LIMIT 1`,
        [orgId],
      )
      expect(audit?.metadata_json).toContain('"requireSandboxedDevices":true')
      expect(audit?.metadata_json).toContain('"allowAutoApproveUnsandboxed":false')
    } finally {
      await app.close()
      await db.close()
    }
  })
})
