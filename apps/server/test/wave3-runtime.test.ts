/**
 * Focused Wave 3 tests for:
 *  - #93: Podman/K8s container detection (`isContainerizedHub`)
 *  - #105: duplicate pending device grant request returns 409, and
 *          context inspector hides creator MCP names / steering-note details from sharees
 *  - #98: context inspector clarifies uncounted/inlined attachment tokens
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { createSession, hashPassword, SESSION_COOKIE } from '../src/auth.js'
import { saveContextSnapshot } from '../src/context-blocks.js'
import { newId, nowIso, type Db } from '../src/db.js'
import { isContainerizedHub } from '../src/routes/system.js'
import { createTestDb } from './helpers/db.js'

const TEST_PASSWORD = 'correct-horse-battery-staple'

async function seedUser(
  db: Db,
  orgId: string,
  email: string,
  name: string,
  role: 'owner' | 'admin' | 'member',
): Promise<{ userId: string; cookie: string }> {
  const userId = `usr_${newId()}`
  const now = nowIso()
  const passwordHash = await hashPassword(TEST_PASSWORD)
  await db.run(
    `INSERT INTO users (id, email, name, password_hash, created_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [userId, email, name, passwordHash, now],
  )
  await db.run(
    `INSERT INTO memberships (org_id, user_id, role)
     VALUES ($1, $2, $3)`,
    [orgId, userId, role],
  )
  const token = await createSession(db, userId, 'password')
  return { userId, cookie: `${SESSION_COOKIE}=${token}` }
}

describe('wave3 runtime fixes', () => {
  let db: Db
  let app: FastifyInstance

  beforeEach(async () => {
    db = await createTestDb()
    app = buildApp(db)
    await app.ready()
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  describe('#93 isContainerizedHub', () => {
    it('detects Kubernetes via KUBERNETES_SERVICE_HOST and honours explicit overrides', () => {
      expect(isContainerizedHub({ KUBERNETES_SERVICE_HOST: '10.96.0.1' })).toBe(true)
      expect(
        isContainerizedHub({
          KUBERNETES_SERVICE_HOST: '10.96.0.1',
          OVERSEEKER_DEPLOYMENT_MODE: 'native',
        }),
      ).toBe(false)
      expect(
        isContainerizedHub({
          KUBERNETES_SERVICE_HOST: '10.96.0.1',
          OVERSEEKER_CONTAINERIZED: '0',
        }),
      ).toBe(false)
      expect(isContainerizedHub({ OVERSEEKER_DEPLOYMENT_MODE: 'container' })).toBe(true)
      expect(isContainerizedHub({ OVERSEEKER_CONTAINERIZED: '1' })).toBe(true)
    })
  })

  describe('#105 duplicate pending grant request dedup', () => {
    it('returns 409 on a second pending request from the same requester for the same device', async () => {
      const orgId = `org_${newId()}`
      const now = nowIso()
      await db.run(
        `INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, 'Acme', $2, $3)`,
        [orgId, `acme-${newId()}`, now],
      )
      const owner = await seedUser(db, orgId, 'owner@example.com', 'Owner', 'owner')
      const member = await seedUser(db, orgId, 'member@example.com', 'Member', 'member')
      const deviceId = `dev_${newId()}`
      await db.run(
        `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, requestable, created_at)
         VALUES ($1, $2, $3, 'Owner Mac', 'paired', 'online', '[]', 1, $4)`,
        [deviceId, orgId, owner.userId, now],
      )

      const first = await app.inject({
        method: 'POST',
        url: `/api/devices/${deviceId}/grant-requests`,
        headers: { cookie: member.cookie },
        payload: { requestedLevel: 'read', reason: 'Need to inspect logs', requestedDurationHours: 4 },
      })
      expect(first.statusCode).toBe(201)
      const firstId = (first.json() as { id: string }).id

      const duplicate = await app.inject({
        method: 'POST',
        url: `/api/devices/${deviceId}/grant-requests`,
        headers: { cookie: member.cookie },
        payload: { requestedLevel: 'read', reason: 'Duplicate request', requestedDurationHours: 4 },
      })
      expect(duplicate.statusCode).toBe(409)
      expect((duplicate.json() as { error: string }).error).toMatch(/pending access request/i)

      // Once denied, the requester can submit a new request again.
      const deny = await app.inject({
        method: 'POST',
        url: `/api/devices/${deviceId}/grant-requests/${firstId}/resolve`,
        headers: { cookie: owner.cookie },
        payload: { decision: 'deny' },
      })
      expect(deny.statusCode).toBe(200)

      const retry = await app.inject({
        method: 'POST',
        url: `/api/devices/${deviceId}/grant-requests`,
        headers: { cookie: member.cookie },
        payload: { requestedLevel: 'read', reason: 'Follow-up after deny', requestedDurationHours: 2 },
      })
      expect(retry.statusCode).toBe(201)
    })
  })

  describe('#98 & #105 context inspector viewer scoping', () => {
    it('hides creator MCP names and steering-note details from sharees and clarifies uncounted attachment tokens', async () => {
      const orgId = `org_${newId()}`
      const now = nowIso()
      await db.run(
        `INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, 'Acme', $2, $3)`,
        [orgId, `acme-${newId()}`, now],
      )
      const creator = await seedUser(db, orgId, 'creator@example.com', 'Creator', 'owner')
      const sharee = await seedUser(db, orgId, 'sharee@example.com', 'Sharee', 'member')
      const convId = `conv_${newId()}`
      const deviceId = `dev_${newId()}`
      await db.run(
        `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, requestable, created_at)
         VALUES ($1, $2, $3, 'Creator Mac', 'paired', 'online', '[]', 0, $4)`,
        [deviceId, orgId, creator.userId, now],
      )
      await db.run(
        `INSERT INTO conversations
           (id, org_id, device_id, user_id, title, harness, steering_note, steering_note_budget_tokens, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'Shared chat', 'opencode', 'Keep answers terse', 250, $5, $5)`,
        [convId, orgId, deviceId, creator.userId, now],
      )
      await db.run(
        `INSERT INTO conversation_shares (conversation_id, org_id, shared_with_user_id, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [convId, orgId, sharee.userId, creator.userId, now],
      )

      const baseBlocks = [
        {
          id: 'attachments',
          label: 'Attachments',
          kind: 'sources' as const,
          placement: 'body' as const,
          order: 30,
          status: 'included' as const,
          chars: 0,
          estimatedTokens: 0,
          originalEstimatedTokens: 0,
          tokenSource: 'estimate' as const,
          meta: '1 project file(s), 2 message attachment(s)',
        },
        {
          id: 'mcp-tools',
          label: 'Connected tool servers',
          kind: 'tools' as const,
          placement: 'body' as const,
          order: 40,
          status: 'included' as const,
          chars: 0,
          estimatedTokens: 0,
          originalEstimatedTokens: 0,
          tokenSource: 'estimate' as const,
          meta: 'private-creator-mcp, internal-finance-mcp',
        },
      ]

      await saveContextSnapshot(db, {
        orgId,
        conversationId: convId,
        runId: 'run_1',
        model: 'test-model',
        promptBudgetTokens: 4000,
        totalEstimatedTokens: 50,
        blocks: baseBlocks,
        dropped: [],
      })

      await new Promise((resolve) => setTimeout(resolve, 5))

      await saveContextSnapshot(db, {
        orgId,
        conversationId: convId,
        runId: 'run_2',
        model: 'test-model',
        promptBudgetTokens: 4000,
        totalEstimatedTokens: 70,
        blocks: [
          ...baseBlocks,
          {
            id: 'steering-note',
            label: 'Steering note',
            kind: 'steering' as const,
            placement: 'end' as const,
            order: 10,
            status: 'included' as const,
            chars: 80,
            estimatedTokens: 20,
            originalEstimatedTokens: 20,
            tokenSource: 'estimate' as const,
            budgetTokens: 250,
          },
        ],
        dropped: [],
      })

      const creatorRes = await app.inject({
        method: 'GET',
        url: `/api/conversations/${convId}/context/inspector`,
        headers: { cookie: creator.cookie },
      })
      expect(creatorRes.statusCode).toBe(200)
      const creatorBody = creatorRes.json() as {
        latest: { blocks: Array<{ id: string; meta?: string; budgetTokens?: number }> }
        diff: { items: Array<{ id: string }> }
        steeringNote: string | null
        steeringNoteBudgetTokens: number | null
      }
      expect(creatorBody.steeringNote).toBe('Keep answers terse')
      expect(creatorBody.steeringNoteBudgetTokens).toBe(250)
      expect(creatorBody.latest.blocks.find((b) => b.id === 'mcp-tools')?.meta).toBe(
        'private-creator-mcp, internal-finance-mcp',
      )
      expect(creatorBody.latest.blocks.find((b) => b.id === 'steering-note')).toBeTruthy()
      expect(creatorBody.diff.items.some((i) => i.id === 'steering-note')).toBe(true)
      expect(creatorBody.latest.blocks.find((b) => b.id === 'attachments')?.meta).toContain(
        'not counted',
      )

      const shareeRes = await app.inject({
        method: 'GET',
        url: `/api/conversations/${convId}/context/inspector`,
        headers: { cookie: sharee.cookie },
      })
      expect(shareeRes.statusCode).toBe(200)
      const shareeRaw = shareeRes.body
      expect(shareeRaw).not.toContain('private-creator-mcp')
      expect(shareeRaw).not.toContain('internal-finance-mcp')
      expect(shareeRaw).not.toContain('Keep answers terse')
      const shareeBody = shareeRes.json() as {
        latest: { blocks: Array<{ id: string; meta?: string }> }
        diff: { items: Array<{ id: string }> }
        steeringNote: string | null
        steeringNoteBudgetTokens: number | null
      }
      expect(shareeBody.steeringNote).toBeNull()
      expect(shareeBody.steeringNoteBudgetTokens).toBeNull()
      expect(shareeBody.latest.blocks.find((b) => b.id === 'mcp-tools')?.meta).toBeUndefined()
      expect(shareeBody.latest.blocks.find((b) => b.id === 'steering-note')).toBeUndefined()
      expect(shareeBody.diff.items.some((i) => i.id === 'steering-note')).toBe(false)
      expect(shareeBody.latest.blocks.find((b) => b.id === 'attachments')?.meta).toContain(
        'not counted',
      )
    })
  })
})
