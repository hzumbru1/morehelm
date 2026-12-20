/**
 * Org-internal artifact links tests (schema v32).
 *
 * Covers:
 *   - Opt-in publish (`POST /api/artifacts/:id/publish`) returns a stable link token
 *   - Strictly inside the org: signed-in org colleague gets 200 read-only;
 *     anonymous gets 401; foreign-org user gets 404
 *   - Read-only enforcement for non-creator viewers (edit/rename/delete/unpublish -> 403)
 *   - Unpublish (`DELETE /api/artifacts/:id/publish`) immediately revokes link (404)
 *   - Audit hygiene (records publish/unpublish without leaking token or content)
 */
import type { FastifyInstance } from 'fastify'
import { describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function signup(app: FastifyInstance, email: string, name: string, orgName: string) {
  resetRateLimits()
  const prev = process.env[ALLOW_REGISTRATION_ENV]
  process.env[ALLOW_REGISTRATION_ENV] = '1'
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, name, password: 'Password123!', orgName },
    })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { user: { id: string }; org: { id: string } }
    return { user: body.user, org: body.org, headers: { cookie: sessionCookie(res) } }
  } finally {
    if (prev === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = prev
  }
}

async function addMember(app: FastifyInstance, db: Db, orgId: string, email: string, name: string) {
  resetRateLimits()
  const prev = process.env[ALLOW_REGISTRATION_ENV]
  process.env[ALLOW_REGISTRATION_ENV] = '1'
  try {
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, name, password: 'Password123!' },
    })
    expect(reg.statusCode).toBe(200)
    const body = reg.json() as { user: { id: string } }
    await db.run('DELETE FROM memberships WHERE user_id = $1', [body.user.id])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      orgId,
      body.user.id,
      'member',
    ])
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: 'Password123!' },
    })
    expect(login.statusCode).toBe(200)
    return { user: body.user, headers: { cookie: sessionCookie(login) } }
  } finally {
    if (prev === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = prev
  }
}

describe('org-internal artifact links (#12)', () => {
  it('publishes opt-in org-only links, blocks anonymous and foreign orgs, enforces read-only for viewers, and revokes on unpublish', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const alice = await signup(app, 'art-alice@example.com', 'Alice', 'Org One')
      const bob = await addMember(app, db, alice.org.id, 'art-bob@example.com', 'Bob')
      const mallory = await signup(app, 'art-mallory@example.com', 'Mallory', 'Foreign Org')

      // Create private standalone artifact (no project)
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/artifacts',
        headers: alice.headers,
        payload: {
          kind: 'document',
          title: 'Internal Runbook',
          content: '# Internal Runbook\n\nSecret internal procedure.',
        },
      })
      expect(createRes.statusCode).toBe(200)
      const artifact = createRes.json() as { id: string; orgShareToken?: string }
      expect(artifact.orgShareToken).toBeUndefined()

      // Before publish: Bob cannot see it
      const bobBefore = await app.inject({
        method: 'GET',
        url: `/api/artifacts/${artifact.id}`,
        headers: bob.headers,
      })
      expect(bobBefore.statusCode).toBe(404)

      // Publish by Alice (idempotent stable token with default 30d expiry)
      const pub1 = await app.inject({
        method: 'POST',
        url: `/api/artifacts/${artifact.id}/publish`,
        headers: alice.headers,
      })
      expect(pub1.statusCode).toBe(200)
      const link1 = pub1.json() as {
        orgShareToken: string
        orgSharedAt: string
        orgShareExpiresAt?: string
        url: string
      }
      expect(link1.orgShareToken.length).toBeGreaterThanOrEqual(24)
      expect(link1.orgShareExpiresAt).toBeTruthy()
      expect(link1.url).toBe(`/#artifact=${link1.orgShareToken}`)

      const pub2 = await app.inject({
        method: 'POST',
        url: `/api/artifacts/${artifact.id}/publish`,
        headers: alice.headers,
      })
      expect(pub2.statusCode).toBe(200)
      expect(pub2.json().orgShareToken).toBe(link1.orgShareToken)

      // Anonymous caller -> 401 (never public!)
      const anonRes = await app.inject({
        method: 'GET',
        url: `/api/artifacts/shared/${link1.orgShareToken}`,
      })
      expect(anonRes.statusCode).toBe(401)

      // Foreign org user -> 404 (org-internal only!)
      const malloryRes = await app.inject({
        method: 'GET',
        url: `/api/artifacts/shared/${link1.orgShareToken}`,
        headers: mallory.headers,
      })
      expect(malloryRes.statusCode).toBe(404)

      // #29: Token is the access control — Bob cannot read or export by ID alone without token!
      const bobDirectById = await app.inject({
        method: 'GET',
        url: `/api/artifacts/${artifact.id}`,
        headers: bob.headers,
      })
      expect(bobDirectById.statusCode).toBe(404)

      const bobDirectExport = await app.inject({
        method: 'GET',
        url: `/api/artifacts/${artifact.id}/export?format=source`,
        headers: bob.headers,
      })
      expect(bobDirectExport.statusCode).toBe(404)

      // Same-org colleague Bob -> 200 read-only via token, orgShareToken omitted (#14)
      const bobShared = await app.inject({
        method: 'GET',
        url: `/api/artifacts/shared/${link1.orgShareToken}`,
        headers: bob.headers,
      })
      expect(bobShared.statusCode).toBe(200)
      const bobSharedBody = bobShared.json() as {
        title: string
        content: string
        orgShareToken?: string
        orgSharedAt?: string
      }
      expect(bobSharedBody.title).toBe('Internal Runbook')
      expect(bobSharedBody.content).toContain('Secret internal procedure.')
      expect(bobSharedBody.orgShareToken).toBeUndefined()
      expect(bobSharedBody.orgSharedAt).toBeTruthy()

      // Bob can read versions and export via the token-scoped endpoints with sandbox CSP + no-store (NEW-33)
      const bobVersion = await app.inject({
        method: 'GET',
        url: `/api/artifacts/shared/${link1.orgShareToken}/versions/1`,
        headers: bob.headers,
      })
      expect(bobVersion.statusCode).toBe(200)
      expect(bobVersion.json().content).toContain('Secret internal procedure.')

      const bobExport = await app.inject({
        method: 'GET',
        url: `/api/artifacts/shared/${link1.orgShareToken}/export?format=source`,
        headers: bob.headers,
      })
      expect(bobExport.statusCode).toBe(200)
      expect(bobExport.headers['cache-control']).toBe('no-store')
      expect(bobExport.headers['content-security-policy']).toContain('sandbox')

      // Bob cannot edit, delete, or unpublish -> 404 (not visible by ID without token)
      const bobRename = await app.inject({
        method: 'PATCH',
        url: `/api/artifacts/${artifact.id}`,
        headers: bob.headers,
        payload: { title: 'Hijacked' },
      })
      expect(bobRename.statusCode).toBe(404)

      const bobUnpub = await app.inject({
        method: 'DELETE',
        url: `/api/artifacts/${artifact.id}/publish`,
        headers: bob.headers,
      })
      expect(bobUnpub.statusCode).toBe(404)

      // Token rotation revokes the previous token immediately (#14)
      const rotatedRes = await app.inject({
        method: 'POST',
        url: `/api/artifacts/${artifact.id}/publish`,
        headers: alice.headers,
        payload: { rotate: true, expiresInDays: 7 },
      })
      expect(rotatedRes.statusCode).toBe(200)
      const rotated = rotatedRes.json() as { orgShareToken: string }
      expect(rotated.orgShareToken).not.toBe(link1.orgShareToken)

      const oldTokenRes = await app.inject({
        method: 'GET',
        url: `/api/artifacts/shared/${link1.orgShareToken}`,
        headers: bob.headers,
      })
      expect(oldTokenRes.statusCode).toBe(404)

      // Expired tokens are rejected with 404 (#14)
      await db.run(
        `UPDATE rich_artifacts SET org_share_expires_at = '2020-01-01T00:00:00.000Z' WHERE id = $1`,
        [artifact.id],
      )
      const expiredRes = await app.inject({
        method: 'GET',
        url: `/api/artifacts/shared/${rotated.orgShareToken}`,
        headers: bob.headers,
      })
      expect(expiredRes.statusCode).toBe(404)

      // Re-publish after expiry works, then Alice unpublishes -> link revoked immediately
      const repub = await app.inject({
        method: 'POST',
        url: `/api/artifacts/${artifact.id}/publish`,
        headers: alice.headers,
      })
      expect(repub.statusCode).toBe(200)
      const activeToken = (repub.json() as { orgShareToken: string }).orgShareToken

      const unpub = await app.inject({
        method: 'DELETE',
        url: `/api/artifacts/${artifact.id}/publish`,
        headers: alice.headers,
      })
      expect(unpub.statusCode).toBe(200)

      const bobAfterUnpub = await app.inject({
        method: 'GET',
        url: `/api/artifacts/shared/${activeToken}`,
        headers: bob.headers,
      })
      expect(bobAfterUnpub.statusCode).toBe(404)

      // Audit log records publish, shared reads, and unpublish without leaking any token (#14)
      const audits = await db.all<{ action: string; metadata_json: string }>(
        `SELECT action, metadata_json FROM audit_events
          WHERE org_id = $1 AND action IN ('artifact.publish', 'artifact.shared_read', 'artifact.unpublish')`,
        [alice.org.id],
      )
      expect(audits.some((a) => a.action === 'artifact.publish')).toBe(true)
      expect(audits.some((a) => a.action === 'artifact.shared_read')).toBe(true)
      expect(audits.some((a) => a.action === 'artifact.unpublish')).toBe(true)
      expect(audits.every((a) => !a.metadata_json.includes(link1.orgShareToken))).toBe(true)
      expect(audits.every((a) => !a.metadata_json.includes(rotated.orgShareToken))).toBe(true)
      expect(audits.every((a) => !a.metadata_json.includes(activeToken))).toBe(true)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('redacts private conversation metadata on shared links (NEW-13) and revokes share link on conversation delete (#29)', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const alice = await signup(app, 'art-conv-alice@example.com', 'Alice', 'Org Two')
      const bob = await addMember(app, db, alice.org.id, 'art-conv-bob@example.com', 'Bob')

      const devRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: alice.headers,
        payload: { name: 'Alice Box', kind: 'local' },
      })
      const device = devRes.json() as { id: string }

      const convRes = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: alice.headers,
        payload: { deviceId: device.id, harness: 'opencode', title: 'Confidential M&A Discussion' },
      })
      const conv = convRes.json() as { id: string }

      const artRes = await app.inject({
        method: 'POST',
        url: '/api/artifacts',
        headers: alice.headers,
        payload: {
          kind: 'document',
          title: 'Public Summary',
          content: '# Public Summary\n\nSafe to share.',
          conversationId: conv.id,
        },
      })
      expect(artRes.statusCode).toBe(200)
      const artifact = artRes.json() as { id: string }

      const pubRes = await app.inject({
        method: 'POST',
        url: `/api/artifacts/${artifact.id}/publish`,
        headers: alice.headers,
      })
      const { orgShareToken } = pubRes.json() as { orgShareToken: string }

      // Bob opening the shared link must NOT see Alice's private conversation title/id (NEW-13)
      const bobShared = await app.inject({
        method: 'GET',
        url: `/api/artifacts/shared/${orgShareToken}`,
        headers: bob.headers,
      })
      expect(bobShared.statusCode).toBe(200)
      const sharedBody = bobShared.json() as {
        conversationId?: string
        conversationTitle?: string
        sourceMessageId?: string
      }
      expect(sharedBody.conversationId).toBeUndefined()
      expect(sharedBody.conversationTitle).toBeUndefined()
      expect(sharedBody.sourceMessageId).toBeUndefined()

      // Deleting the source conversation revokes the org share link (#29)
      const delConv = await app.inject({
        method: 'DELETE',
        url: `/api/conversations/${conv.id}`,
        headers: alice.headers,
      })
      expect(delConv.statusCode).toBe(200)

      const bobAfterDelete = await app.inject({
        method: 'GET',
        url: `/api/artifacts/shared/${orgShareToken}`,
        headers: bob.headers,
      })
      expect(bobAfterDelete.statusCode).toBe(404)
    } finally {
      await app.close()
      await db.close()
    }
  })
})
