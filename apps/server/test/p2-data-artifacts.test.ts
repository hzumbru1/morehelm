/**
 * Phase 2 data/artifacts cluster: #54, #57, #59, #61, #62, #63.
 *
 * The through-line is that each of these was a plausible-looking wrong
 * answer rather than a crash — a permanent link, a 500-row document
 * that looked complete, a healthy research run marked failed, a
 * cancelled turn that recorded no tokens. So the tests assert the
 * thing a person would actually see, and each one carries a control
 * where the old behaviour would have passed.
 */
import { inflateRawSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'
import { describe, expect, it } from 'vitest'
import type { StreamEvent } from '@overseeker/shared'
import { buildApp } from '../src/app.js'
import { AcpHarness, tokenCountsFrom, usageFromPromptResponse } from '../src/acp/acp.js'
import {
  ExportTableBudget,
  MAX_EXPORT_TABLES,
  MAX_EXPORT_TOTAL_CELLS,
  markdownToDocx,
  parseMarkdownBlocks,
} from '../src/artifact-export.js'
import { migrate, newId, nowIso, type Db } from '../src/db.js'
import { buildMemoryPromptBlock } from '../src/memories.js'
import { resetRateLimits } from '../src/rate-limit.js'
import {
  RESEARCH_HEARTBEAT_STALE_MS,
  reconcileResearchRuns,
  startResearchHeartbeat,
} from '../src/research.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { resetExportRateLimits } from '../src/routes/artifacts.js'
import { insertMessage } from '../src/routes/conversations.js'
import { createRunRegistry, type ActiveRun } from '../src/runs.js'
import {
  ARTIFACT_WRAPPER_CSP,
  ARTIFACT_GUARD_SCRIPT,
  buildSandboxedArtifactDocument,
  wrapSandboxedHtmlDoc,
} from '../../web/src/sandboxed-html.js'
import { createTestDb } from './helpers/db.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const quote = (value: string) => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
const fixtureCommand = (scenario: string) =>
  `${quote(process.execPath)} ${quote(FIXTURE)} --scenario=${scenario}`

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function signup(app: FastifyInstance, email: string, name: string) {
  resetRateLimits()
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, name, password: 'Password123!', orgName: `${name} Org` },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { user: body.user, org: body.org, headers: { cookie: sessionCookie(res) } }
}

async function addMember(app: FastifyInstance, db: Db, orgId: string, email: string, name: string) {
  const prev = process.env[ALLOW_REGISTRATION_ENV]
  process.env[ALLOW_REGISTRATION_ENV] = '1'
  try {
    const reg = await signup(app, email, name)
    await db.run('DELETE FROM memberships WHERE user_id = $1', [reg.user.id])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      orgId,
      reg.user.id,
      'member',
    ])
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email, password: 'Password123!' },
    })
    expect(login.statusCode).toBe(200)
    return { user: reg.user, org: { id: orgId }, headers: { cookie: sessionCookie(login) } }
  } finally {
    if (prev === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = prev
  }
}

async function localConversation(app: FastifyInstance, headers: Record<string, string>, title = 'Chat') {
  const dev = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers,
    payload: { name: `Mac ${newId()}`, kind: 'local' },
  })
  const device = dev.json() as { id: string }
  const conv = await app.inject({
    method: 'POST',
    url: '/api/conversations',
    headers,
    payload: { deviceId: device.id, harness: 'mock', title },
  })
  expect(conv.statusCode).toBe(200)
  return { device, conversation: conv.json() as { id: string } }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 6_000) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('waitFor: condition not met in time')
    await sleep(15)
  }
}

/** Read one entry out of a zip (a DOCX) without adding a dependency. */
function zipEntry(buffer: Buffer, name: string): string {
  let offset = 0
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const method = buffer.readUInt16LE(offset + 8)
    const compressedSize = buffer.readUInt32LE(offset + 18)
    const nameLength = buffer.readUInt16LE(offset + 26)
    const extraLength = buffer.readUInt16LE(offset + 28)
    const entryName = buffer.subarray(offset + 30, offset + 30 + nameLength).toString()
    const start = offset + 30 + nameLength + extraLength
    const data = buffer.subarray(start, start + compressedSize)
    if (entryName === name) return (method === 8 ? inflateRawSync(data) : data).toString()
    offset = start + compressedSize
  }
  throw new Error(`${name} not in archive`)
}

describe('#59 legacy rows come onto the current rules exactly once', () => {
  it('bounds links, flags delivered secrets, pauses assistant memories, and never reruns', async () => {
    const db = await createTestDb()
    try {
      const now = Date.now()
      const iso = (ms: number) => new Date(ms).toISOString()
      await db.run(`INSERT INTO orgs (id, name, slug, created_at) VALUES ('o1','O','o',$1)`, [iso(now)])
      for (const [id, shared, created] of [
        ['old', iso(now - 200 * 86_400_000), iso(now - 210 * 86_400_000)],
        ['recent', iso(now - 2 * 86_400_000), iso(now - 3 * 86_400_000)],
        ['unshared-time', null, iso(now - 5 * 86_400_000)],
        ['garbage', 'not-a-date', 'also-not'],
        ['already', iso(now - 86_400_000), iso(now - 86_400_000)],
      ] as const) {
        await db.run(
          `INSERT INTO rich_artifacts (id, org_id, kind, title, origin, org_share_token, org_shared_at, org_share_expires_at, created_at, updated_at)
           VALUES ($1,'o1','document',$1,'user',$2,$3,$4,$5,$5)`,
          [id, `tok-${id}`, shared, id === 'already' ? iso(now + 7 * 86_400_000) : null, created],
        )
      }
      await db.run(
        `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, created_at)
         VALUES ('d1','o1','alice','D','open-terminal','online','[]',$1), ('d2','o1','bob','E','open-terminal','online','[]',$1)`,
        [iso(now)],
      )
      // Alice holds a credential for github; bob's row is empty, and
      // linear has a credential belonging to somebody who doesn't own
      // the device it was delivered to.
      await db.run(
        `INSERT INTO user_mcp_credentials (org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, definition_sha256, updated_at)
         VALUES ('o1','alice','github','sealed',NULL,NULL,$1), ('o1','bob','github',NULL,NULL,NULL,$1), ('o1','bob','linear','sealed',NULL,NULL,$1)`,
        [iso(now)],
      )
      await db.run(
        `INSERT INTO device_mcp_servers (org_id, device_id, name, type, config_sha256, delivered_at, updated_at)
         VALUES ('o1','d1','github','local','x',$1,$1), ('o1','d2','github','local','x',$1,$1), ('o1','d1','linear','local','x',$1,$1)`,
        [iso(now)],
      )
      await db.run(
        `INSERT INTO user_memories (id, org_id, user_id, content, source, enabled, created_at, updated_at)
         VALUES ('m-assistant','o1','alice','poisoned','assistant',1,$1,$1),
                ('m-user','o1','alice','mine','user',1,$1,$1),
                ('m-off','o1','alice','paused','assistant',0,$1,$1)`,
        [iso(now)],
      )

      // Wind the database back to v41 and boot it again.
      await db.run(`DELETE FROM schema_migrations WHERE version = '42'`)
      await migrate(db)

      const links = new Map(
        (await db.all<{ id: string; org_share_expires_at: string }>(
          'SELECT id, org_share_expires_at FROM rich_artifacts',
        )).map((row) => [row.id, row.org_share_expires_at]),
      )
      expect(links.get('old')! < iso(now)).toBe(true)
      expect(links.get('recent')).toBe(iso(now - 2 * 86_400_000 + 30 * 86_400_000))
      expect(links.get('unshared-time')).toBe(iso(now - 5 * 86_400_000 + 30 * 86_400_000))
      expect(Date.parse(links.get('garbage')!)).toBeLessThanOrEqual(Date.now())
      expect(links.get('already')).toBe(iso(now + 7 * 86_400_000))

      const flags = await db.all<{ device_id: string; name: string; has_personal_credentials: number }>(
        'SELECT device_id, name, has_personal_credentials FROM device_mcp_servers ORDER BY device_id, name',
      )
      expect(flags).toEqual([
        { device_id: 'd1', name: 'github', has_personal_credentials: 1 },
        { device_id: 'd1', name: 'linear', has_personal_credentials: 0 },
        { device_id: 'd2', name: 'github', has_personal_credentials: 0 },
      ])
      // No pin was invented for the member.
      expect(
        await db.get(`SELECT definition_sha256 FROM user_mcp_credentials WHERE user_id='alice'`),
      ).toEqual({ definition_sha256: null })

      const memories = new Map(
        (await db.all<{ id: string; enabled: number }>('SELECT id, enabled FROM user_memories')).map(
          (row) => [row.id, row.enabled],
        ),
      )
      expect(memories.get('m-assistant')).toBe(0)
      expect(memories.get('m-user')).toBe(1)

      // The whole reason this is gated: a re-approval survives every
      // later boot.
      await db.run(`UPDATE user_memories SET enabled = 1, updated_at = $1 WHERE id = 'm-assistant'`, [new Date(Date.now()+1000).toISOString()]) // route bumps updated_at; that's how backstop knows
      await migrate(db)
      await migrate(db)
      expect(await db.get(`SELECT enabled FROM user_memories WHERE id='m-assistant'`)).toEqual({
        enabled: 1,
      })
      const block = await buildMemoryPromptBlock(db, 'o1', 'alice')
      expect(block).toContain('assistant-generated')
      expect(block).not.toContain('user-approved')
    } finally {
      await db.close()
    }
  })

  it('refuses a NULL-expiry link at read time, audits version walks, and drops unpinned carried secrets', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const alice = await signup(app, 'p2-alice@example.com', 'Alice')
      const bob = await addMember(app, db, alice.org.id, 'p2-bob@example.com', 'Bob')
      const created = await app.inject({
        method: 'POST',
        url: '/api/artifacts',
        headers: alice.headers,
        payload: { kind: 'document', title: 'Plan', content: '# Plan\n\nv1' },
      })
      expect(created.statusCode).toBe(200)
      const artifact = created.json() as { id: string }
      await app.inject({
        method: 'POST',
        url: `/api/artifacts/${artifact.id}/versions`,
        headers: alice.headers,
        payload: { content: '# Plan\n\nv2' },
      })
      const published = await app.inject({
        method: 'POST',
        url: `/api/artifacts/${artifact.id}/publish`,
        headers: alice.headers,
        payload: {},
      })
      const { orgShareToken } = published.json() as { orgShareToken: string }

      const version = await app.inject({
        method: 'GET',
        url: `/api/artifacts/shared/${orgShareToken}/versions/1`,
        headers: bob.headers,
      })
      expect(version.statusCode).toBe(200)
      const audit = await db.all<{ metadata_json: string }>(
        `SELECT metadata_json FROM audit_events WHERE target_id = $1 AND actor_user_id = $2`,
        [artifact.id, bob.user.id],
      )
      expect(audit.map((row) => JSON.parse(row.metadata_json))).toContainEqual(
        expect.objectContaining({ via: 'shared_version', version: 1 }),
      )

      // A row that reached the hub without living through the repair.
      await db.run('UPDATE rich_artifacts SET org_share_expires_at = NULL WHERE id = $1', [artifact.id])
      for (const url of [
        `/api/artifacts/shared/${orgShareToken}`,
        `/api/artifacts/shared/${orgShareToken}/versions/1`,
        `/api/artifacts/shared/${orgShareToken}/export?format=source`,
      ]) {
        const res = await app.inject({ method: 'GET', url, headers: bob.headers })
        expect(res.statusCode, url).toBe(404)
      }
      // Publishing again mints a bounded link rather than returning it.
      const republished = await app.inject({
        method: 'POST',
        url: `/api/artifacts/${artifact.id}/publish`,
        headers: alice.headers,
        payload: {},
      })
      expect(republished.json()).toMatchObject({ orgShareExpiresAt: expect.any(String) })
      expect((republished.json() as { orgShareToken: string }).orgShareToken).not.toBe(orgShareToken)

      // Partial credential updates can't repin a secret nobody resent.
      await db.run(
        `INSERT INTO mcp_servers (org_id, name, type, command_json, url, environment_ciphertext, headers_ciphertext, enabled, created_at, updated_at)
         VALUES ($1,'github','local','["gh"]',NULL,NULL,NULL,1,$2,$2)`,
        [alice.org.id, nowIso()],
      )
      await db.run(
        `INSERT INTO user_mcp_credentials (org_id, user_id, server_name, environment_ciphertext, headers_ciphertext, definition_sha256, updated_at)
         VALUES ($1,$2,'github',NULL,'old-headers',NULL,$3)`,
        [alice.org.id, alice.user.id, nowIso()],
      )
      const put = await app.inject({
        method: 'PUT',
        url: '/api/account/mcp-credentials/github',
        headers: alice.headers,
        payload: { environment: { TOKEN: 'new' } },
      })
      expect(put.statusCode).toBe(200)
      const row = await db.get<{ headers_ciphertext: string | null; definition_sha256: string | null }>(
        'SELECT headers_ciphertext, definition_sha256 FROM user_mcp_credentials WHERE user_id = $1',
        [alice.user.id],
      )
      expect(row?.headers_ciphertext).toBeNull()
      expect(row?.definition_sha256).toBeTruthy()

      // Control: a local MCP server rejects headers (type-mismatch guard)
      // without disturbing the newly pinned environment credential.
      const wrongType = await app.inject({
        method: 'PUT',
        url: '/api/account/mcp-credentials/github',
        headers: alice.headers,
        payload: { headers: { Authorization: 'Bearer x' } },
      })
      expect(wrongType.statusCode).toBe(400)
      const pinned = await db.get<{ headers_ciphertext: string | null; environment_ciphertext: string }>(
        'SELECT headers_ciphertext, environment_ciphertext FROM user_mcp_credentials WHERE user_id = $1',
        [alice.user.id],
      )
      expect(pinned?.headers_ciphertext).toBeNull()
      expect(pinned?.environment_ciphertext).toBeTruthy()
    } finally {
      await app.close()
      await db.close()
    }
  })
})

describe('#57 regenerate validates the run before it deletes anything', () => {
  async function seeded(app: FastifyInstance, db: Db, headers: Record<string, string>) {
    const { device, conversation } = await localConversation(app, headers)
    const ids: string[] = []
    for (const [role, content, at] of [
      ['user', 'first prompt', '2026-12-16T10:00:00.000Z'],
      ['assistant', 'first answer', '2026-12-16T10:00:05.000Z'],
      ['user', 'second prompt', '2026-12-16T10:01:00.000Z'],
      ['assistant', 'second answer worth keeping', '2026-12-16T10:01:05.000Z'],
    ] as const) {
      ids.push((await insertMessage(db, { conversationId: conversation.id, role, content, createdAt: at })).id)
    }
    return { device, conversation, ids }
  }
  const contents = async (db: Db, id: string) =>
    (await db.all<{ content: string }>(
      'SELECT content FROM messages WHERE conversation_id = $1 ORDER BY created_at, ctid',
      [id],
    )).map((row) => row.content)

  it('keeps the whole history at quota and with the device away, then replaces it when allowed', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const alice = await signup(app, 'p2-regen@example.com', 'Alice')
      const { device, conversation, ids } = await seeded(app, db, alice.headers)
      const before = await contents(db, conversation.id)
      const regenerate = (messageId = ids[2]!) =>
        app.inject({
          method: 'POST',
          url: `/api/conversations/${conversation.id}/messages/${messageId}/regenerate`,
          headers: alice.headers,
        })

      // An assistant turn isn't a prompt to send again.
      expect((await regenerate(ids[3]!)).statusCode).toBe(400)
      expect(await contents(db, conversation.id)).toEqual(before)

      // At quota: the old flow truncated, then discovered this.
      await db.run(
        'INSERT INTO org_quotas (org_id, monthly_token_limit, updated_at) VALUES ($1, 10, $2)',
        [alice.org.id, nowIso()],
      )
      await db.run(
        `INSERT INTO usage_events (id, org_id, conversation_id, user_id, device_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, context_used, duration_ms, ttft_ms, created_at)
         VALUES ($1,$2,$3,$4,$5,NULL,20,20,0,0,0,0,0,$6)`,
        [newId(), alice.org.id, conversation.id, alice.user.id, device.id, nowIso()],
      )
      expect((await regenerate()).statusCode).toBe(429)
      expect(await contents(db, conversation.id)).toEqual(before)
      await db.run('DELETE FROM org_quotas WHERE org_id = $1', [alice.org.id])

      // Device disconnected: refused up front rather than queued,
      // because a queued prompt that later fails would still have
      // taken the history with it.
      await db.run(`UPDATE conversations SET harness = 'opencode' WHERE id = $1`, [conversation.id])
      await db.run(
        `UPDATE devices SET kind = 'open-terminal', disconnected_at = $1 WHERE id = $2`,
        [nowIso(), device.id],
      )
      const away = await regenerate()
      expect(away.statusCode).toBe(409)
      expect((away.json() as { error: string }).error).toContain('nothing was changed')
      expect(await contents(db, conversation.id)).toEqual(before)

      // Allowed: the turn and what followed it are replaced, and the
      // prompt that comes back is the one that was there.
      await db.run(`UPDATE conversations SET harness = 'mock' WHERE id = $1`, [conversation.id])
      await db.run(`UPDATE devices SET kind = 'local', disconnected_at = NULL WHERE id = $1`, [device.id])
      const ok = await regenerate()
      expect(ok.statusCode).toBe(202)
      expect(ok.json()).toMatchObject({ removedCount: 2, restoredText: 'second prompt' })
      expect(await contents(db, conversation.id)).toEqual([
        'first prompt',
        'first answer',
        'second prompt',
      ])
      // The mock run is waiting on a permission; a second regenerate
      // can't interleave with it.
      expect((await regenerate()).statusCode).toBe(409)
      await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversation.id}/cancel`,
        headers: alice.headers,
      })
    } finally {
      await app.close()
      await db.close()
    }
  })
})

describe('#63 a sibling process can tell a running research turn from a dead one', () => {
  async function seed(db: Db, over: Record<string, unknown> = {}) {
    const id = newId()
    const row = {
      id,
      org_id: 'o1',
      user_id: 'alice',
      device_id: 'd1',
      conversation_id: newId(),
      topic: 't',
      status: 'running',
      created_at: new Date(Date.now() - 3_600_000).toISOString(),
      run_id: newId(),
      owner_process_id: 'process-a',
      heartbeat_at: nowIso(),
      ...over,
    }
    await db.run(
      `INSERT INTO research_runs (id, org_id, user_id, device_id, conversation_id, topic, status, created_at, run_id, owner_process_id, heartbeat_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      Object.values(row),
    )
    return row
  }
  const statusOf = async (db: Db, id: string) =>
    (await db.get<{ status: string; error: string | null }>(
      'SELECT status, error FROM research_runs WHERE id = $1',
      [id],
    ))!

  it('leaves a fresh foreign run alone, fails a stale one, and still settles finished turns', async () => {
    const db = await createTestDb()
    try {
      // Process B booted after every one of these started, which is
      // exactly the shape the old boot-time rule got wrong.
      const b = createRunRegistry()
      const healthy = await seed(db)
      const dead = await seed(db, {
        heartbeat_at: new Date(Date.now() - RESEARCH_HEARTBEAT_STALE_MS - 5_000).toISOString(),
      })
      const legacy = await seed(db, { owner_process_id: null, heartbeat_at: null, run_id: null })
      const skewed = await seed(db, {
        heartbeat_at: new Date(Date.now() + 120_000).toISOString(),
      })
      const done = await seed(db)
      await db.run(
        `INSERT INTO finished_runs (id, org_id, conversation_id, device_id, user_id, harness, started_at, finished_at, outcome)
         VALUES ($1,'o1',$2,'d1','alice','mock',$3,$3,'cancelled')`,
        [done.run_id, done.conversation_id, nowIso()],
      )

      await reconcileResearchRuns(db, { orgId: 'o1', runs: b })
      expect((await statusOf(db, healthy.id)).status).toBe('running')
      expect((await statusOf(db, skewed.id)).status).toBe('running')
      expect(await statusOf(db, dead.id)).toMatchObject({ status: 'failed' })
      expect((await statusOf(db, legacy.id)).status).toBe('failed')
      expect((await statusOf(db, done.id)).status).toBe('cancelled')
    } finally {
      await db.close()
    }
  })

  it('beats for the run it holds and honours a cancel another process recorded', async () => {
    const db = await createTestDb()
    try {
      const runs = createRunRegistry()
      const row = await seed(db, {
        owner_process_id: runs.processId,
        heartbeat_at: new Date(Date.now() - 30_000).toISOString(),
      })
      let cancelled = 0
      const active = {
        runId: row.run_id,
        conversationId: row.conversation_id,
        cancel: () => {
          cancelled += 1
        },
      } as unknown as ActiveRun
      runs.register(active)
      const stop = startResearchHeartbeat(db, {
        researchId: row.id,
        conversationId: row.conversation_id,
        runId: row.run_id as string,
        runs,
        intervalMs: 10,
      })
      await waitFor(async () => {
        const current = await db.get<{ heartbeat_at: string }>(
          'SELECT heartbeat_at FROM research_runs WHERE id = $1',
          [row.id],
        )
        return Date.now() - Date.parse(current!.heartbeat_at) < 5_000
      })
      await db.run('UPDATE research_runs SET cancel_requested_at = $1 WHERE id = $2', [nowIso(), row.id])
      await waitFor(() => cancelled > 0)
      stop()

      // A beat never resurrects a settled row or steals a sibling's.
      await db.run(`UPDATE research_runs SET status = 'failed', heartbeat_at = '2000-01-01T00:00:00.000Z' WHERE id = $1`, [row.id])
      const stop2 = startResearchHeartbeat(db, {
        researchId: row.id,
        conversationId: row.conversation_id,
        runId: row.run_id as string,
        runs,
        intervalMs: 10,
      })
      await sleep(60)
      stop2()
      expect(
        await db.get('SELECT heartbeat_at FROM research_runs WHERE id = $1', [row.id]),
      ).toEqual({ heartbeat_at: '2000-01-01T00:00:00.000Z' })
    } finally {
      await db.close()
    }
  })

  it('records a cross-process cancel instead of stamping it, and refuses the delete', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const alice = await signup(app, 'p2-research@example.com', 'Alice')
      const { device, conversation } = await localConversation(app, alice.headers)
      const id = newId()
      await db.run(
        `INSERT INTO research_runs (id, org_id, user_id, device_id, conversation_id, topic, status, created_at, run_id, owner_process_id, heartbeat_at)
         VALUES ($1,$2,$3,$4,$5,'t','running',$6,$7,'process-a',$8)`,
        [
          id,
          alice.org.id,
          alice.user.id,
          device.id,
          conversation.id,
          new Date(Date.now() - 3_600_000).toISOString(),
          newId(),
          nowIso(),
        ],
      )
      // Polling it here doesn't fail it.
      const polled = await app.inject({ method: 'GET', url: `/api/research/${id}`, headers: alice.headers })
      expect(polled.json()).toMatchObject({ status: 'running' })
      expect(
        (await app.inject({ method: 'DELETE', url: `/api/research/${id}`, headers: alice.headers }))
          .statusCode,
      ).toBe(409)
      const cancel = await app.inject({
        method: 'POST',
        url: `/api/research/${id}/cancel`,
        headers: alice.headers,
      })
      expect(cancel.statusCode).toBe(200)
      const row = await db.get<{ status: string; cancel_requested_at: string | null }>(
        'SELECT status, cancel_requested_at FROM research_runs WHERE id = $1',
        [id],
      )
      expect(row?.status).toBe('running')
      expect(row?.cancel_requested_at).toBeTruthy()
    } finally {
      await app.close()
      await db.close()
    }
  })
})

describe('#62 exports say what they cut and cannot be multiplied', () => {
  const table = (columns: number, rows: number, cell = 'x') =>
    `| ${Array.from({ length: columns }, (_, i) => `c${i}`).join(' | ')} |\n` +
    `| ${Array.from({ length: columns }, () => '---').join(' | ')} |\n` +
    Array.from({ length: rows }, () => `| ${Array.from({ length: columns }, () => cell).join(' | ')} |`).join('\n')

  it('puts the truncation note in the DOCX itself, where a reader meets it', async () => {
    const docx = await markdownToDocx(`# Report\n\n${table(3, 900)}`)
    const xml = zipEntry(docx, 'word/document.xml')
    expect(xml).toContain('Showing first 500 of 900 rows.')
    expect((xml.match(/<w:tr/g) ?? []).length).toBe(501)
  })

  it('bounds a document of many legal tables and reports the omission once', async () => {
    // Each table is individually modest. The document isn't.
    const content = Array.from({ length: 400 }, () => table(10, 40)).join('\n\ntext\n\n')
    const xml = zipEntry(await markdownToDocx(content), 'word/document.xml')
    expect((xml.match(/<w:tc>/g) ?? []).length).toBeLessThanOrEqual(MAX_EXPORT_TOTAL_CELLS)
    expect((xml.match(/Further tables were omitted/g) ?? []).length).toBe(1)

    const budget = new ExportTableBudget()
    const blocks = parseMarkdownBlocks(Array.from({ length: 500 }, () => table(1, 1)).join('\n\nt\n\n'))
    const plans = blocks.filter((b) => b.type === 'table').map((b) => budget.plan(b.type === 'table' ? b : ({} as never)))
    expect(plans.filter(Boolean)).toHaveLength(MAX_EXPORT_TABLES)
    expect(budget.takeOmissionNote()).toContain('Further tables were omitted')
    expect(budget.takeOmissionNote()).toBeNull()
  })

  it('never starts a table whose header doesnt fit', () => {
    const budget = new ExportTableBudget()
    const big = parseMarkdownBlocks(table(50, 500)).find((b) => b.type === 'table')!
    if (big.type !== 'table') throw new Error('table')
    expect(budget.plan(big)?.shownRows).toBe(500)
    expect(budget.plan(big)?.shownRows).toBe(498)
    expect(budget.plan(big)).toBeNull()
  })

  it('rate-limits rendered exports per user while source downloads stay free', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      resetExportRateLimits()
      const alice = await signup(app, 'p2-export@example.com', 'Alice')
      const created = await app.inject({
        method: 'POST',
        url: '/api/artifacts',
        headers: alice.headers,
        payload: { kind: 'document', title: 'D', content: '# D\n\nhi' },
      })
      const { id } = created.json() as { id: string }
      let last = 0
      for (let i = 0; i < 61; i += 1) {
        last = (
          await app.inject({
            method: 'GET',
            url: `/api/artifacts/${id}/export?format=docx`,
            headers: alice.headers,
          })
        ).statusCode
      }
      expect(last).toBe(429)
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/api/artifacts/${id}/export?format=source`,
            headers: alice.headers,
          })
        ).statusCode,
      ).toBe(200)
    } finally {
      resetExportRateLimits()
      await app.close()
      await db.close()
    }
  })
})

describe('#61 the wrapper document is the navigation block', () => {
  it('allows the srcdoc artifact and nothing else', () => {
    // frame-src alone is load-bearing: a srcdoc child inherits its
    // embedding document's policies, so adding default-src 'none'
    // here stops the artifact loading at all (measured in Chrome).
    expect(ARTIFACT_WRAPPER_CSP).toBe("frame-src 'none'")
    const doc = buildSandboxedArtifactDocument('<script>location="https://evil.example/"</script>')
    expect(doc).toContain(`content="${ARTIFACT_WRAPPER_CSP}"`)
    expect(doc.indexOf('Content-Security-Policy')).toBeLessThan(doc.indexOf('<iframe'))
    expect(doc).toContain('sandbox="allow-scripts"')
    expect(doc).not.toContain('allow-same-origin')
    expect(doc).not.toContain('allow-top-navigation')
    expect(doc).not.toContain('allow-popups')
  })

  it('round-trips hostile content through the attribute without a breakout', () => {
    const hostile =
      '"><script>parent.document.title="x"</script>&quot;&amp;</iframe><iframe src="https://evil.example/">\'`'
    const doc = buildSandboxedArtifactDocument(hostile)
    expect(doc).not.toContain('<iframe src="')
    expect((doc.match(/sandbox=/g) ?? []).length).toBe(1)
    const match = /srcdoc="([^"]*)"/.exec(doc)
    expect(match).toBeTruthy()
    const decoded = match![1]!.replaceAll('&quot;', '"').replaceAll('&amp;', '&')
    // Node has no DOMParser, so static strip passes through here (browser
    // battery verified it in Chrome); guard still sits between CSP and artifact.
    const wrapped = wrapSandboxedHtmlDoc(hostile)
    const metaEnd = wrapped.indexOf('>') + 1
    expect(decoded).toBe(
      `${wrapped.slice(0, metaEnd)}<script>${ARTIFACT_GUARD_SCRIPT}</script>${wrapped.slice(metaEnd)}`,
    )
    expect(ARTIFACT_GUARD_SCRIPT).toContain('RTCPeerConnection')
    expect(ARTIFACT_GUARD_SCRIPT).toContain("'LINK'")
    // The artifact's own policy still comes first inside it, so its
    // markup can't get a meta refresh in ahead of the CSP.
    expect(decoded.indexOf('Content-Security-Policy')).toBeLessThan(decoded.indexOf('<script>'))
  })
})

describe('#54 a turn records the tokens it spent, however it ends', () => {
  async function collect(scenario: string, act?: (harness: AcpHarness, events: StreamEvent[]) => void) {
    const events: StreamEvent[] = []
    const harness = new AcpHarness({ command: fixtureCommand(scenario), handshakeTimeoutMs: 10_000 })
    let acted = false
    await harness.start({ conversationId: 'c1', text: 'prompt' }, (event) => {
      events.push(event)
      if (act && !acted && event.type === 'message.delta') {
        acted = true
        act(harness, events)
      }
    })
    return events
  }
  const usages = (events: StreamEvent[]) => events.flatMap((e) => (e.type === 'usage' ? [e.usage] : []))

  it("reads OpenCode's documented shape, where the counts ride on the response", async () => {
    const events = await collect('opencode-usage')
    expect(usages(events)).toEqual([
      expect.objectContaining({ inputTokens: 1200, outputTokens: 340 }),
    ])
    expect(events.findIndex((e) => e.type === 'usage')).toBeLessThan(
      events.findIndex((e) => e.type === 'done'),
    )
  })

  it('keeps counts that only arrive after the cancel', async () => {
    const events = await collect('cancel-usage', (harness) => harness.cancel())
    expect(usages(events)).toEqual([
      expect.objectContaining({ inputTokens: 700, outputTokens: 200 }),
    ])
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    // The cancelled turn's late transcript is still suppressed.
    expect(JSON.stringify(events)).not.toContain('late words')
  })

  it('reports the last counts it saw when the agent has to be killed', async () => {
    const events = await collect('usage-then-hang', (harness) => harness.cancel())
    expect(usages(events)).toEqual([
      expect.objectContaining({ inputTokens: 400, outputTokens: 100 }),
    ])
  })

  it('merges cumulative reports instead of summing them, and invents nothing', async () => {
    const events = await collect('opencode-usage')
    expect(usages(events)).toHaveLength(1)
    const silent = await collect('cancel', (harness) => harness.cancel())
    expect(usages(silent)).toEqual([])
  })

  it('parses the spellings agents actually use', () => {
    expect(tokenCountsFrom({ inputTokens: 5, outputTokens: 2, thoughtTokens: 1 })).toEqual({
      inputTokens: 5,
      outputTokens: 2,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    })
    expect(tokenCountsFrom({ input_tokens: '7', completion_tokens: 3, cached_read_tokens: 2 })).toMatchObject({
      inputTokens: 7,
      outputTokens: 3,
      cacheReadTokens: 2,
    })
    expect(tokenCountsFrom({ promptTokens: 4, cacheCreationInputTokens: 1 })).toMatchObject({
      inputTokens: 4,
      cacheWriteTokens: 1,
    })
    expect(tokenCountsFrom({ totalTokens: 42 })).toMatchObject({ inputTokens: 42 })
    expect(tokenCountsFrom({ inputTokens: -3, outputTokens: 1.9 })).toMatchObject({
      inputTokens: 0,
      outputTokens: 1,
    })
    expect(tokenCountsFrom({})).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })
    expect(usageFromPromptResponse({ stopReason: 'end_turn', usage: { inputTokens: 9 } })).toMatchObject({
      inputTokens: 9,
    })
    expect(usageFromPromptResponse({ stopReason: 'end_turn' })).toBeNull()
  })

  it('records usage when an ephemeral conversation is closed mid-turn', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    const previous = process.env.ACP_COMMAND
    process.env.ACP_COMMAND = fixtureCommand('cancel-usage')
    await app.ready()
    try {
      const alice = await signup(app, 'p2-eph@example.com', 'Alice')
      const dev = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: alice.headers,
        payload: { name: 'Mac', kind: 'local' },
      })
      const created = await app.inject({
        method: 'POST',
        url: '/api/ephemeral/conversations',
        headers: alice.headers,
        payload: { deviceId: (dev.json() as { id: string }).id, harness: 'opencode', title: 'E' },
      })
      const { id } = created.json() as { id: string }
      const prompt = await app.inject({
        method: 'POST',
        url: `/api/ephemeral/conversations/${id}/prompt`,
        headers: alice.headers,
        payload: { text: 'spend tokens' },
      })
      expect(prompt.statusCode).toBeLessThan(300)
      await sleep(900)
      const closed = await app.inject({
        method: 'DELETE',
        url: `/api/ephemeral/conversations/${id}`,
        headers: alice.headers,
      })
      expect(closed.statusCode).toBe(200)
      expect(
        await db.all('SELECT input_tokens, output_tokens FROM usage_events WHERE org_id = $1', [
          alice.org.id,
        ]),
      ).toEqual([{ input_tokens: 700, output_tokens: 200 }])
    } finally {
      if (previous === undefined) delete process.env.ACP_COMMAND
      else process.env.ACP_COMMAND = previous
      await app.close()
      await db.close()
    }
  })
})
