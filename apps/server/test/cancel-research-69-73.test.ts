/**
 * Cancel-path tests (#69, #73).
 *
 * #69: cancelling a run revokes its computer-use grant immediately,
 * and the desktop MCP endpoint re-reads the conversation's live
 * toggles on every tool call instead of trusting the grant's
 * snapshot.
 *
 * #73: a research run names its own chat turn by stored identity, so
 * a stale cancel can't kill an unrelated follow-up, attribution
 * doesn't guess from timestamps, and a 500-character topic still
 * produces a report the hub's own backup will restore.
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { createServer, type Server } from 'node:http'
import * as fc from 'fast-check'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MAX_RICH_ARTIFACT_TITLE_LENGTH } from '@overseeker/shared'
import { buildApp } from '../src/app.js'
import { exportBackup, validateBackup } from '../src/backup.js'
import { createComputerUseRegistry } from '../src/computer-use.js'
import { newId, type Db } from '../src/db.js'
import { ALLOW_MOCK_HARNESS_ENV } from '../src/harness.js'
import { resetRateLimits } from '../src/rate-limit.js'
import {
  reconcileResearchRuns,
  researchReportContent,
  researchReportTitle,
} from '../src/research.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerComputerUseRoutes } from '../src/routes/computer-use.js'
import { registerResearchRoutes } from '../src/routes/research.js'
import { createRunRegistry, recordFinishedRun, type ActiveRun } from '../src/runs.js'
import { createTestDb } from './helpers/db.js'

const NOW = new Date().toISOString()
const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)

function cookieOf(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  return (Array.isArray(raw) ? raw[0] : raw)?.split(';')[0] ?? ''
}

async function signup(app: FastifyInstance, email: string) {
  resetRateLimits()
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, name: 'Alice', password: 'password12345' },
  })
  expect(res.statusCode).toBe(200)
  return { userId: res.json().user.id as string, orgId: res.json().org.id as string, cookie: cookieOf(res) }
}

async function seedConversation(
  db: Db,
  id: string,
  orgId: string,
  userId: string,
  deviceId: string,
  opts: { computerUse?: number; planMode?: number } = {},
) {
  await db.run(
    `INSERT INTO conversations (id, org_id, user_id, device_id, harness, computer_use, plan_mode, title, created_at, updated_at)
     VALUES ($1,$2,$3,$4,'mock',$5,$6,$1,$7,$7)`,
    [id, orgId, userId, deviceId, opts.computerUse ?? 0, opts.planMode ?? 0, NOW],
  )
}

describe('computer-use grant revocation and live toggles (#69)', () => {
  let desktop: Server
  let baseUrl = ''
  let actions = 0
  const prevSecret = process.env.INSTANCE_SECRET_KEY

  beforeAll(async () => {
    process.env.INSTANCE_SECRET_KEY = 'a'.repeat(64)
    desktop = createServer((req, res) => {
      if (req.url === '/desktop') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ width: 800, height: 600, platform: 'linux', transport: 'x11', available: true }))
      } else if (req.url === '/desktop/action') {
        actions += 1
        req.resume()
        req.on('end', () => {
          res.writeHead(200, { 'content-type': 'image/png' })
          res.end(PNG)
        })
      } else {
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(PNG)
      }
    })
    await new Promise<void>((r) => desktop.listen(0, '127.0.0.1', r))
    baseUrl = `http://127.0.0.1:${(desktop.address() as { port: number }).port}`
  })
  afterAll(async () => {
    await new Promise<void>((r) => desktop.close(() => r()))
    if (prevSecret === undefined) delete process.env.INSTANCE_SECRET_KEY
    else process.env.INSTANCE_SECRET_KEY = prevSecret
  })

  async function setup() {
    const db = await createTestDb()
    const computerUse = createComputerUseRegistry()
    const app = buildApp(db, { computerUse })
    await app.ready()
    const alice = await signup(app, `cu69-${newId()}@example.com`)
    const dev = await app.inject({
      method: 'POST',
      url: '/api/devices',
      headers: { cookie: alice.cookie },
      payload: { name: 'GUI', kind: 'open-terminal', baseUrl, token: 'desk-token' },
    })
    expect(dev.statusCode).toBe(200)
    const deviceId = dev.json().id as string
    const call = (token: string, name: string, args: unknown = {}) =>
      app.inject({
        method: 'POST',
        url: '/api/computer-use/mcp',
        headers: { authorization: `Bearer ${token}` },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      })
    return { db, app, computerUse, alice, deviceId, call }
  }

  it('switching computer use off mid-run revokes the grant on the next call', async () => {
    const { db, app, computerUse, alice, deviceId, call } = await setup()
    try {
      await seedConversation(db, 'conv-off', alice.orgId, alice.userId, deviceId, { computerUse: 1 })
      const grant = computerUse.issueGrant({
        runId: 'run-test',
        orgId: alice.orgId, userId: alice.userId, deviceId, conversationId: 'conv-off', planMode: false,
      })
      expect((await call(grant.token, 'desktop_status')).json().result.isError).toBeUndefined()
      await db.run("UPDATE conversations SET computer_use = 0 WHERE id = 'conv-off'")
      const refused = await call(grant.token, 'desktop_click', { x: 1, y: 1 })
      expect(refused.json().result.isError).toBe(true)
      expect(computerUse.resolveGrant(grant.token)).toBeNull()
      expect(actions).toBe(0)
    } finally {
      await app.close(); await db.close()
    }
  })

  it('turning plan mode on mid-run blocks mutation, and turning it off does not grant it', async () => {
    const { db, app, computerUse, alice, deviceId, call } = await setup()
    try {
      await seedConversation(db, 'conv-plan', alice.orgId, alice.userId, deviceId, { computerUse: 1 })
      const grant = computerUse.issueGrant({
        runId: 'run-test',
        orgId: alice.orgId, userId: alice.userId, deviceId, conversationId: 'conv-plan', planMode: false,
      })
      await db.run("UPDATE conversations SET plan_mode = 1 WHERE id = 'conv-plan'")
      const blocked = await call(grant.token, 'desktop_click', { x: 1, y: 1 })
      expect(blocked.json().result.isError).toBe(true)
      expect(JSON.stringify(blocked.json())).toContain('plan mode')
      // Read-only inspection still works in plan mode.
      expect((await call(grant.token, 'desktop_status')).json().result.isError).toBeUndefined()

      // A run that STARTED in plan mode stays read-only even if the
      // toggle flips off underneath it.
      await db.run("UPDATE conversations SET plan_mode = 0 WHERE id = 'conv-plan'")
      const planGrant = computerUse.issueGrant({
        runId: 'run-test',
        orgId: alice.orgId, userId: alice.userId, deviceId, conversationId: 'conv-plan', planMode: true,
      })
      expect((await call(planGrant.token, 'desktop_click', { x: 1, y: 1 })).json().result.isError).toBe(true)
      expect(actions).toBe(0)
    } finally {
      await app.close(); await db.close()
    }
  })

  it('cancelling a live run leaves no grant behind', async () => {
    process.env[ALLOW_MOCK_HARNESS_ENV] = '1'
    const { db, app, computerUse, alice, deviceId } = await setup()
    try {
      await seedConversation(db, 'conv-cancel', alice.orgId, alice.userId, deviceId, { computerUse: 1 })
      const prompt = await app.inject({
        method: 'POST',
        url: '/api/conversations/conv-cancel/prompt',
        headers: { cookie: alice.cookie },
        payload: { text: 'operate the desktop', queueIfOffline: false },
      })
      expect(prompt.statusCode).toBe(202)
      // The mock harness is parked on its permission request: the run
      // is live and holding a grant.
      expect(computerUse.activeCount()).toBe(1)
      const cancel = await app.inject({
        method: 'POST',
        url: '/api/conversations/conv-cancel/cancel',
        headers: { cookie: alice.cookie },
        payload: {},
      })
      expect(cancel.statusCode).toBe(200)
      expect(computerUse.activeCount()).toBe(0)
    } finally {
      delete process.env[ALLOW_MOCK_HARNESS_ENV]
      await app.close(); await db.close()
    }
  })
  it('a toggle-off landing while the device load awaits still stops that call', async () => {
    // The wrapped database flips the toggle at the exact moment the
    // handler loads the device — after its up-front conversation
    // check, before dispatch. A toggle-off doesn't revoke the grant,
    // so only a final conversation recheck can catch this call.
    const real = await createTestDb()
    const computerUse = createComputerUseRegistry()
    let flipOnDeviceLoad = false
    const db: Db = {
      ...real,
      get: (async (sql: string, params?: readonly unknown[]) => {
        if (flipOnDeviceLoad && sql.includes('FROM devices')) {
          flipOnDeviceLoad = false
          await real.run("UPDATE conversations SET computer_use = 0 WHERE id = 'conv-race'")
        }
        return real.get(sql, params)
      }) as Db['get'],
    }
    const app = Fastify()
    registerComputerUseRoutes(app, db, computerUse)
    await app.ready()
    try {
      await real.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1,$2,$3)', ['org-race', 'alice-race', 'owner'])
      await real.run(
        `INSERT INTO devices (id, org_id, name, kind, status, capabilities_json, config_json, owner_user_id, created_at)
         VALUES ('dev-race','org-race','GUI','open-terminal','online','{}',$1,'alice-race',$2)`,
        [JSON.stringify({ baseUrl }), NOW],
      )
      await seedConversation(real, 'conv-race', 'org-race', 'alice-race', 'dev-race', { computerUse: 1 })
      const grant = computerUse.issueGrant({
        runId: 'run-test',
        orgId: 'org-race', userId: 'alice-race', deviceId: 'dev-race', conversationId: 'conv-race', planMode: false,
      })
      const before = actions
      flipOnDeviceLoad = true
      const refused = await app.inject({
        method: 'POST',
        url: '/api/computer-use/mcp',
        headers: { authorization: `Bearer ${grant.token}` },
        payload: {
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'desktop_click', arguments: { x: 1, y: 1 } },
        },
      })
      expect(refused.json().result.isError).toBe(true)
      expect(actions).toBe(before)
      expect(computerUse.resolveGrant(grant.token)).toBeNull()
    } finally {
      await app.close()
      await real.close()
    }
  })

})

describe('research turn identity (#73)', () => {
  let db: Db
  let app: FastifyInstance
  let alice: { userId: string; orgId: string; cookie: string }
  let runs: ReturnType<typeof createRunRegistry>
  const deviceId = 'dev-research'

  beforeEach(async () => {
    db = await createTestDb()
    runs = createRunRegistry()
    app = Fastify()
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerResearchRoutes(app, db, { startRun: async () => {}, runs })
    await app.ready()
    alice = await signup(app, 'res73@example.com')
    await db.run(
      'INSERT INTO devices (id, org_id, name, kind, status, capabilities_json, owner_user_id, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [deviceId, alice.orgId, 'Mac', 'local', 'online', '{}', alice.userId, NOW],
    )
  })
  afterEach(async () => {
    await app.close()
    await db.close()
  })

  function fakeActive(conversationId: string, runId: string, onCancel: () => void): ActiveRun {
    return {
      runId,
      conversationId,
      orgId: alice.orgId,
      userId: alice.userId,
      userName: 'Alice',
      deviceId,
      deviceName: 'Mac',
      conversationTitle: 't',
      model: null,
      harness: 'mock',
      scheduledTaskName: null,
      startedAt: NOW,
      pendingApprovals: () => [],
      isFinished: () => false,
      outcome: () => null,
      answerPermission: () => false,
      cancel: onCancel,
      hasSettled: () => false,
      hasRecorded: () => false,
    }
  }

  async function seedResearch(id: string, conversationId: string, runId: string | null, topic = 'Topic') {
    await seedConversation(db, conversationId, alice.orgId, alice.userId, deviceId)
    await db.run(
      `INSERT INTO research_runs (id, org_id, user_id, device_id, conversation_id, topic, depth, status, created_at, run_id)
       VALUES ($1,$2,$3,$4,$5,$6,'standard','running',$7,$8)`,
      [id, alice.orgId, alice.userId, deviceId, conversationId, topic, new Date().toISOString(), runId],
    )
  }

  const cancel = (id: string) =>
    app.inject({ method: 'POST', url: `/api/research/${id}/cancel`, headers: { cookie: alice.cookie }, payload: {} })

  it('a stale cancel reconciles first and never kills the follow-up', async () => {
    await seedResearch('res-1', 'conv-1', 'run-research')
    await db.run(
      `INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('m-res', 'conv-1', 'assistant', 'the synthesis', $1)`,
      [NOW],
    )
    await recordFinishedRun(db, {
      runId: 'run-research', orgId: alice.orgId, conversationId: 'conv-1', deviceId,
      userId: alice.userId, model: null, harness: 'mock', startedAt: NOW, finishedAt: NOW,
      outcome: 'completed', assistantMessageId: 'm-res',
    })
    let followUpCancelled = false
    runs.register(fakeActive('conv-1', 'run-followup', () => { followUpCancelled = true }))

    expect((await cancel('res-1')).statusCode).toBe(200)
    expect(followUpCancelled).toBe(false)
    const row = await db.get<{ status: string; report_artifact_id: string | null }>(
      "SELECT status, report_artifact_id FROM research_runs WHERE id = 'res-1'",
    )
    expect(row?.status).toBe('completed')
    expect(row?.report_artifact_id).toBeTruthy()
  })

  it('a cancel during the finishing span spares the follow-up and does not stamp the run cancelled', async () => {
    // Our turn ended but its finished_runs row hasn't landed yet, and a
    // follow-up already holds the conversation. Identity is the only
    // thing that can tell these apart.
    await seedResearch('res-2', 'conv-2', 'run-research-2')
    let followUpCancelled = false
    runs.register(fakeActive('conv-2', 'run-followup-2', () => { followUpCancelled = true }))
    expect((await cancel('res-2')).statusCode).toBe(200)
    expect(followUpCancelled).toBe(false)
    expect(
      (await db.get<{ status: string }>("SELECT status FROM research_runs WHERE id = 'res-2'"))?.status,
    ).toBe('running')
  })

  it('cancels our own live turn, and only ours', async () => {
    await seedResearch('res-3', 'conv-3', 'run-research-3')
    let cancelled = false
    runs.register(fakeActive('conv-3', 'run-research-3', () => { cancelled = true }))
    expect((await cancel('res-3')).statusCode).toBe(200)
    expect(cancelled).toBe(true)
  })

  it('attributes the report by identity even when a follow-up finished earlier by the clock', async () => {
    // Timestamp correlation would pick the follow-up here: it started
    // inside the old five-second lookback and is the earliest row.
    await seedResearch('res-4', 'conv-4', 'run-research-4')
    await db.run(
      `INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES
       ('m-follow', 'conv-4', 'assistant', 'unrelated follow-up text', $1),
       ('m-ours', 'conv-4', 'assistant', 'our actual synthesis', $1)`,
      [NOW],
    )
    const earlier = new Date(Date.parse(NOW) - 4_000).toISOString()
    await recordFinishedRun(db, {
      runId: 'run-followup-4', orgId: alice.orgId, conversationId: 'conv-4', deviceId,
      userId: alice.userId, model: null, harness: 'mock', startedAt: earlier, finishedAt: NOW,
      outcome: 'completed', assistantMessageId: 'm-follow',
    })
    await recordFinishedRun(db, {
      runId: 'run-research-4', orgId: alice.orgId, conversationId: 'conv-4', deviceId,
      userId: alice.userId, model: null, harness: 'mock', startedAt: NOW, finishedAt: NOW,
      outcome: 'completed', assistantMessageId: 'm-ours',
    })
    await reconcileResearchRuns(db, { orgId: alice.orgId, userId: alice.userId, runs })
    const artifact = await db.get<{ id: string }>(
      "SELECT report_artifact_id AS id FROM research_runs WHERE id = 'res-4'",
    )
    const version = await db.get<{ content: string }>(
      'SELECT content FROM rich_artifact_versions WHERE artifact_id = $1',
      [artifact!.id],
    )
    expect(version?.content).toContain('our actual synthesis')
    expect(version?.content).not.toContain('unrelated follow-up text')
  })

  it('a maximum-length topic still produces a backup the hub will restore', async () => {
    await seedResearch('res-5', 'conv-5', 'run-5', 'x'.repeat(500))
    await db.run(
      `INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ('m-5', 'conv-5', 'assistant', 'body', $1)`,
      [NOW],
    )
    await recordFinishedRun(db, {
      runId: 'run-5', orgId: alice.orgId, conversationId: 'conv-5', deviceId,
      userId: alice.userId, model: null, harness: 'mock', startedAt: NOW, finishedAt: NOW,
      outcome: 'completed', assistantMessageId: 'm-5',
    })
    await reconcileResearchRuns(db, { orgId: alice.orgId, userId: alice.userId, runs })
    const title = await db.get<{ title: string }>('SELECT title FROM rich_artifacts LIMIT 1')
    expect(title!.title.length).toBeLessThanOrEqual(MAX_RICH_ARTIFACT_TITLE_LENGTH)
    // The real regression: the hub's own archive must pass its own
    // restore validation.
    await expect(validateBackup(db, await exportBackup(db))).resolves.toBeTruthy()
  })

  it('title and content caps hold for arbitrary topics and turns', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 2000 }),
        fc.string({ maxLength: 5000 }),
        (topic, turn) => {
          expect(researchReportTitle(topic).length).toBeLessThanOrEqual(MAX_RICH_ARTIFACT_TITLE_LENGTH)
          expect(researchReportTitle(topic).length).toBeGreaterThan(0)
          expect(researchReportContent(topic, turn).length).toBeLessThanOrEqual(1_000_000)
        },
      ),
      { numRuns: 200 },
    )
    const huge = researchReportContent('t', 'y'.repeat(2_000_000))
    expect(huge.length).toBeLessThanOrEqual(1_000_000)
    expect(huge).toContain('truncated')
  })
  it('a cancel during setup cancels the reservation, so the harness never starts', async () => {
    await seedResearch('res-setup', 'conv-setup', 'run-setup')
    // The starter holds the reservation under the run's own identity
    // for the whole pre-registration span; there's no registered run
    // for a cancel to find yet.
    runs.reserveStart('conv-setup', { orgId: alice.orgId, userId: alice.userId }, 'run-setup')
    expect((await cancel('res-setup')).statusCode).toBe(200)
    expect(runs.startCancelReason('conv-setup')).toBe('cancelled')
    expect(
      (await db.get<{ status: string }>("SELECT status FROM research_runs WHERE id = 'res-setup'"))?.status,
    ).toBe('cancelled')
  })

  it('a stale cancel never touches a follow-up that is still setting up', async () => {
    await seedResearch('res-setup-2', 'conv-setup-2', 'run-research-setup-2')
    runs.reserveStart('conv-setup-2', { orgId: alice.orgId, userId: alice.userId }, 'run-followup-setup')
    expect((await cancel('res-setup-2')).statusCode).toBe(200)
    expect(runs.isStartCancelled('conv-setup-2')).toBe(false)
    // Our finished row may still be landing; the row isn't stamped.
    expect(
      (await db.get<{ status: string }>("SELECT status FROM research_runs WHERE id = 'res-setup-2'"))?.status,
    ).toBe('running')
  })

  it('a pre-v41 row never owns the live run, so its stale cancel spares the follow-up', async () => {
    await seedResearch('res-legacy', 'conv-legacy', null)
    let followUpCancelled = false
    runs.register(fakeActive('conv-legacy', 'run-followup-legacy', () => { followUpCancelled = true }))
    expect((await cancel('res-legacy')).statusCode).toBe(200)
    expect(followUpCancelled).toBe(false)
    // Once the row is old enough to judge, reconciliation settles it
    // as a restart orphan instead of keeping it running behind
    // somebody else's live run.
    await db.run('UPDATE research_runs SET created_at = $1 WHERE id = $2', [
      new Date(Date.now() - 10 * 60_000).toISOString(),
      'res-legacy',
    ])
    expect((await cancel('res-legacy')).statusCode).toBe(200)
    expect(followUpCancelled).toBe(false)
    expect(
      (await db.get<{ status: string }>("SELECT status FROM research_runs WHERE id = 'res-legacy'"))?.status,
    ).toBe('failed')
  })

  it('research caps never split a surrogate pair', () => {
    const wellFormed = (v: string) => (v as unknown as { isWellFormed(): boolean }).isWellFormed()
    // Both boundaries fall inside an emoji here: 'Research: ' plus
    // pairs against a 199-unit cut, and the report prefix against
    // the content cap.
    const title = researchReportTitle('🧠'.repeat(300))
    expect(title.length).toBeLessThanOrEqual(MAX_RICH_ARTIFACT_TITLE_LENGTH)
    expect(wellFormed(title)).toBe(true)
    const content = researchReportContent('t', '🧠'.repeat(600_000))
    expect(content.length).toBeLessThanOrEqual(1_000_000)
    expect(wellFormed(content)).toBe(true)
    expect(content).toContain('truncated')
  })
})
