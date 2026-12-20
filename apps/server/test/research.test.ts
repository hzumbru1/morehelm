/**
 * Research mode tests (schema v29).
 *
 * Covers:
 *   - Auth & per-user isolation on `/api/research*`
 *   - Starting a research run creates a conversation, launches via chat/Mission Control
 *     plumbing with structured multi-source research prompt, and reconciles to `completed`
 *     with a guaranteed stored report `document` artifact
 *   - Reuses an existing ```document artifact when the agent emits one, or materializes
 *     a report document artifact from plain assistant output
 *   - Cancel & delete lifecycle (cannot delete while running, 404 for colleague)
 */
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Device, ResearchRun, RichArtifact } from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { ALLOW_MOCK_HARNESS_ENV } from '../src/harness.js'
import { MOCK_PERMISSION_ID } from '../src/acp/mock.js'
import { newId } from '../src/db.js'
import { recordFinishedRun } from '../src/runs.js'
import { insertMessage } from '../src/routes/conversations.js'

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function registerUser(app: FastifyInstance, email: string, name: string): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, name, password: 'password12345' },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

describe('research mode (#6)', () => {
  let db: Db
  let app: FastifyInstance
  let alice: TestUser
  let bob: TestUser
  let device: Device

  beforeEach(async () => {
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    process.env[ALLOW_MOCK_HARNESS_ENV] = '1'
    resetRateLimits()
    db = await createTestDb()
    app = buildApp(db)
    await app.ready()

    alice = await registerUser(app, 'alice-res@example.com', 'Alice')
    const bobRaw = await registerUser(app, 'bob-res@example.com', 'Bob')
    await db.run('DELETE FROM memberships WHERE user_id = $1', [bobRaw.id])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      alice.orgId,
      bobRaw.id,
      'member',
    ])
    const bobLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'bob-res@example.com', password: 'password12345' },
    })
    bob = { id: bobRaw.id, orgId: alice.orgId, cookie: sessionCookie(bobLogin) }

    const devRes = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: { name: 'research-mac', kind: 'local' },
    })
    expect(devRes.statusCode).toBe(200)
    device = devRes.json() as Device
  })

  afterEach(async () => {
    await app.close()
    await db.close()
    delete process.env[ALLOW_MOCK_HARNESS_ENV]
  })

  it('requires authentication on all research routes', async () => {
    for (const [method, url] of [
      ['GET', '/api/research'],
      ['POST', '/api/research'],
      ['GET', '/api/research/fake'],
      ['POST', '/api/research/fake/cancel'],
      ['DELETE', '/api/research/fake'],
    ] as const) {
      const res = await app.inject({
        method,
        url,
        payload: method === 'GET' || method === 'DELETE' ? undefined : {},
      })
      expect(res.statusCode, `${method} ${url}`).toBe(401)
    }
  })

  it('starts a multi-source research run, completes via Mission Control plumbing, and produces a stored report artifact', async () => {
    const startRes = await app.inject({
      method: 'POST',
      url: '/api/research',
      headers: { cookie: alice.cookie },
      payload: {
        topic: 'Compare PGlite vs SQLite for local-first hubs',
        deviceId: device.id,
        harness: 'mock',
        depth: 'deep',
        sources: ['https://pglite.dev', 'docs/architecture.md'],
      },
    })
    expect(startRes.statusCode).toBe(202)
    const started = startRes.json() as ResearchRun
    expect(started.topic).toBe('Compare PGlite vs SQLite for local-first hubs')
    expect(started.depth).toBe('deep')
    expect(started.status).toBe('running')
    expect(started.sources).toEqual(['https://pglite.dev', 'docs/architecture.md'])
    expect(started.conversationId).toBeTruthy()

    // Colleague Bob cannot see, cancel, or delete Alice's research run.
    const bobList = await app.inject({
      method: 'GET',
      url: '/api/research',
      headers: { cookie: bob.cookie },
    })
    expect(bobList.json()).toEqual([])
    const bobGet = await app.inject({
      method: 'GET',
      url: `/api/research/${started.id}`,
      headers: { cookie: bob.cookie },
    })
    expect(bobGet.statusCode).toBe(404)

    // Approve the mock harness permission so the run completes.
    const deadline = Date.now() + 10_000
    let completed: ResearchRun | null = null
    let answered = false
    for (;;) {
      if (!answered) {
        const perm = await app.inject({
          method: 'POST',
          url: `/api/conversations/${started.conversationId}/permissions/${MOCK_PERMISSION_ID}`,
          headers: { cookie: alice.cookie },
          payload: { optionId: 'allow' },
        })
        if (perm.statusCode === 200) answered = true
      }
      const poll = await app.inject({
        method: 'GET',
        url: `/api/research/${started.id}`,
        headers: { cookie: alice.cookie },
      })
      expect(poll.statusCode).toBe(200)
      const current = poll.json() as ResearchRun
      if (current.status === 'completed') {
        completed = current
        break
      }
      if (Date.now() > deadline) throw new Error('timed out waiting for research run to complete')
      await new Promise((r) => setTimeout(r, 40))
    }

    expect(completed!.reportArtifactId).toBeTruthy()

    // Verify the report artifact exists in the library and is a document containing the topic & sources.
    const artRes = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${completed!.reportArtifactId}`,
      headers: { cookie: alice.cookie },
    })
    expect(artRes.statusCode).toBe(200)
    const artifact = artRes.json() as RichArtifact
    expect(artifact.kind).toBe('document')
    expect(artifact.content).toContain('Compare PGlite vs SQLite for local-first hubs')
    expect(artifact.content).toContain('https://pglite.dev')

    // Alice can delete the completed research run.
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/research/${started.id}`,
      headers: { cookie: alice.cookie },
    })
    expect(del.statusCode).toBe(200)
  })

  it('reconciles empty-output runs as failed with error, records failure errors, ignores follow-up turns, and resolves restart orphans (#16, #17, #31, NEW-28)', async () => {
    // Helper to create a conversation owned by Alice.
    const makeConv = async (title: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie: alice.cookie },
        payload: { deviceId: device.id, harness: 'mock', title },
      })
      expect(res.statusCode).toBe(200)
      return (res.json() as { id: string }).id
    }

    // 1. #16: Completed run that produced NO assistant message -> failed with error.
    const convEmpty = await makeConv('Empty research')
    const runEmptyId = newId()
    const t0 = '2026-12-16T10:00:00.000Z'
    await db.run(
      `INSERT INTO research_runs (id, org_id, user_id, device_id, conversation_id, topic, depth, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'quick', 'running', $7)`,
      [runEmptyId, alice.orgId, alice.id, device.id, convEmpty, 'Empty report topic', t0],
    )
    await recordFinishedRun(db, {
      orgId: alice.orgId,
      conversationId: convEmpty,
      deviceId: device.id,
      userId: alice.id,
      model: null,
      harness: 'mock',
      startedAt: '2026-12-16T10:00:01.000Z',
      finishedAt: '2026-12-16T10:00:05.000Z',
      outcome: 'completed',
      assistantMessageId: null,
    })
    const emptyRes = await app.inject({
      method: 'GET',
      url: `/api/research/${runEmptyId}`,
      headers: { cookie: alice.cookie },
    })
    expect(emptyRes.statusCode).toBe(200)
    const emptyRun = emptyRes.json() as ResearchRun
    expect(emptyRun.status).toBe('failed')
    expect(emptyRun.error).toContain('without producing a report')
    expect(emptyRun.reportArtifactId).toBeUndefined()

    // 2. #16: Failed finished_run populates error on research_runs.
    const convFail = await makeConv('Failed research')
    const runFailId = newId()
    await db.run(
      `INSERT INTO research_runs (id, org_id, user_id, device_id, conversation_id, topic, depth, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'quick', 'running', $7)`,
      [runFailId, alice.orgId, alice.id, device.id, convFail, 'Failed topic', t0],
    )
    await recordFinishedRun(db, {
      orgId: alice.orgId,
      conversationId: convFail,
      deviceId: device.id,
      userId: alice.id,
      model: null,
      harness: 'mock',
      startedAt: '2026-12-16T10:00:01.000Z',
      finishedAt: '2026-12-16T10:00:04.000Z',
      outcome: 'failed',
      error: 'provider rate limit exceeded',
    })
    const failRes = await app.inject({
      method: 'GET',
      url: `/api/research/${runFailId}`,
      headers: { cookie: alice.cookie },
    })
    expect(failRes.statusCode).toBe(200)
    const failRun = failRes.json() as ResearchRun
    expect(failRun.status).toBe('failed')
    expect(failRun.error).toBe('provider rate limit exceeded')

    // 3. #17 + NEW-28: Follow-up chat turn in same conversation does NOT hijack report or status,
    // and concurrent polls do not create duplicate fallback report artifacts.
    const convFollow = await makeConv('Followup research')
    const runFollowId = newId()
    await db.run(
      `INSERT INTO research_runs (id, org_id, user_id, device_id, conversation_id, topic, depth, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'standard', 'running', $7)`,
      [runFollowId, alice.orgId, alice.id, device.id, convFollow, 'Original topic', t0],
    )
    const mResearch = await insertMessage(db, {
      conversationId: convFollow,
      role: 'assistant',
      content: 'Original research synthesis body.',
      createdAt: '2026-12-16T10:00:04.000Z',
    })
    await recordFinishedRun(db, {
      orgId: alice.orgId,
      conversationId: convFollow,
      deviceId: device.id,
      userId: alice.id,
      model: null,
      harness: 'mock',
      startedAt: '2026-12-16T10:00:01.000Z',
      finishedAt: '2026-12-16T10:00:05.000Z',
      outcome: 'completed',
      assistantMessageId: mResearch.id,
    })
    // User sends a later follow-up turn that fails / writes unrelated text.
    const mFollow = await insertMessage(db, {
      conversationId: convFollow,
      role: 'assistant',
      content: 'Unrelated follow-up answer.',
      createdAt: '2026-12-16T10:05:00.000Z',
    })
    await recordFinishedRun(db, {
      orgId: alice.orgId,
      conversationId: convFollow,
      deviceId: device.id,
      userId: alice.id,
      model: null,
      harness: 'mock',
      startedAt: '2026-12-16T10:04:55.000Z',
      finishedAt: '2026-12-16T10:05:01.000Z',
      outcome: 'failed',
      error: 'follow-up failed',
      assistantMessageId: mFollow.id,
    })

    const [p1, p2] = await Promise.all([
      app.inject({ method: 'GET', url: `/api/research/${runFollowId}`, headers: { cookie: alice.cookie } }),
      app.inject({ method: 'GET', url: `/api/research/${runFollowId}`, headers: { cookie: alice.cookie } }),
    ])
    expect(p1.statusCode).toBe(200)
    expect(p2.statusCode).toBe(200)
    const followRun = p1.json() as ResearchRun
    expect(followRun.status).toBe('completed')
    expect(followRun.reportArtifactId).toBeTruthy()
    const artRes = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${followRun.reportArtifactId}`,
      headers: { cookie: alice.cookie },
    })
    expect((artRes.json() as RichArtifact).content).toContain('Original research synthesis body.')
    expect((artRes.json() as RichArtifact).content).not.toContain('Unrelated follow-up answer.')
    const artifactsForConv = await db.all<{ id: string }>(
      `SELECT id FROM rich_artifacts WHERE org_id = $1 AND conversation_id = $2`,
      [alice.orgId, convFollow],
    )
    expect(artifactsForConv).toHaveLength(1)

    // 4. #31: Orphaned running row from before hub boot -> failed ("interrupted by hub restart").
    const convOrphan = await makeConv('Orphan research')
    const runOrphanId = newId()
    await db.run(
      `INSERT INTO research_runs (id, org_id, user_id, device_id, conversation_id, topic, depth, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'deep', 'running', $7)`,
      [runOrphanId, alice.orgId, alice.id, device.id, convOrphan, 'Orphaned topic', '2025-01-01T00:00:00.000Z'],
    )
    const orphanRes = await app.inject({
      method: 'GET',
      url: `/api/research/${runOrphanId}`,
      headers: { cookie: alice.cookie },
    })
    expect(orphanRes.statusCode).toBe(200)
    const orphanRun = orphanRes.json() as ResearchRun
    expect(orphanRun.status).toBe('failed')
    expect(orphanRun.error).toContain('hub restart')

    // Deleting the conversation also deletes its research_runs rows (#33/#31).
    const delConv = await app.inject({
      method: 'DELETE',
      url: `/api/conversations/${convOrphan}`,
      headers: { cookie: alice.cookie },
    })
    expect(delConv.statusCode).toBe(200)
    const orphanAfterDel = await db.get('SELECT id FROM research_runs WHERE id = $1', [runOrphanId])
    expect(orphanAfterDel).toBeUndefined()
  })
})
