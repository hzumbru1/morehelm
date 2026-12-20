/**
 * Retention as cold archival (#53/#74, schema v42).
 *
 * Design specification: retention never hard-deletes
 * a prior chat, its derived artifacts, or cross-chat memories, and it
 * stays off by default. These tests hold the implementation to that —
 * a lossless round trip through gzip (unicode, same-timestamp order,
 * attachments, checkpoints, research, the lot), artifacts and
 * memories intact and linked while the chat is cold, a chat resumed
 * in the snapshot window left strictly alone, backups carrying cold
 * archives that restore and thaw on another hub, and the explicit
 * delete path still really deleting.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { newId, nowIso } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { archiveInactiveConversations } from '../src/org-governance.js'
import { thawConversation } from '../src/conversation-cold-archive.js'
import { createRunRegistry } from '../src/runs.js'
import { exportBackup, restoreBackup, validateBackup } from '../src/backup.js'

const OLD = new Date(Date.now() - 60 * 24 * 60 * 60_000).toISOString()
const OLDER = new Date(Date.now() - 61 * 24 * 60 * 60_000).toISOString()

interface Seeded {
  orgId: string
  userId: string
  otherUserId: string
  deviceId: string
  conversationId: string
  ids: Record<string, string>
}

/** Org, users, device, and one old conversation with every kind of baggage. */
async function seed(db: Db, options: { attachmentBase64?: string } = {}): Promise<Seeded> {
  const orgId = newId()
  const userId = newId()
  const otherUserId = newId()
  const deviceId = newId()
  const conversationId = newId()
  const ids: Record<string, string> = {}
  await db.run('INSERT INTO orgs (id, name, slug, created_at) VALUES ($1, $2, $3, $4)', [
    orgId,
    'Cold Org',
    `cold-org-${orgId.slice(0, 8)}`,
    OLD,
  ])
  for (const [id, email] of [
    [userId, 'cold-alice@example.com'],
    [otherUserId, 'cold-bob@example.com'],
  ] as const) {
    await db.run(
      'INSERT INTO users (id, email, name, password_hash, created_at) VALUES ($1, $2, $3, $4, $5)',
      [id, email, email, 'x', OLD],
    )
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      orgId,
      id,
      id === userId ? 'owner' : 'member',
    ])
  }
  await db.run(
    `INSERT INTO devices (id, org_id, owner_user_id, name, kind, status, capabilities_json, created_at)
     VALUES ($1, $2, $3, 'Mac', 'local', 'online', '[]', $4)`,
    [deviceId, orgId, userId, OLD],
  )
  await db.run(
    `INSERT INTO conversations
       (id, org_id, user_id, device_id, harness, model, cwd, plan_mode, title, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'mock', 'openai/gpt-4.1-mini', '/tmp/work', 0, $5, $6, $7)`,
    [conversationId, orgId, userId, deviceId, 'Zebra migration notes 🦓', OLDER, OLD],
  )

  // Messages: unicode, emoji, a rewound turn, a tool call, attachment
  // metadata, and two rows sharing a timestamp so order rides on ctid.
  ids.attachment = newId()
  const attachmentMeta = JSON.stringify([
    {
      id: ids.attachment,
      filename: 'résumé-📎.bin',
      mimeType: 'application/octet-stream',
      sizeBytes: 1234,
      createdAt: OLDER,
    },
  ])
  const messages: Array<[string, string, string, string | null, string | null, number, string]> = [
    ['m1', 'user', 'Héllo — 日本語と絵文字 🦓🚀, combining e\u0301, and a NUL-free control \u0007', null, attachmentMeta, 0, OLDER],
    ['m2', 'tool', 'tool output\n'.repeat(2000), 'read_file', null, 0, OLDER],
    ['m3', 'assistant', 'Same timestamp as the next message, and first.', null, null, 0, OLD],
    ['m4', 'assistant', 'Same timestamp, second — order must survive. ✓', null, null, 0, OLD],
    ['m5', 'assistant', 'This turn was rewound.', null, null, 1, OLD],
  ]
  for (const [key, role, content, tool, attachments, rewound, created] of messages) {
    ids[key] = newId()
    await db.run(
      `INSERT INTO messages (id, conversation_id, role, content, tool_name, attachments_json, rewound, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [ids[key], conversationId, role, content, tool, attachments, rewound, created],
    )
  }
  await db.run(
    `INSERT INTO chat_attachments
       (id, org_id, conversation_id, project_id, filename, mime_type, size_bytes, data_base64, created_at)
     VALUES ($1, $2, $3, NULL, 'résumé-📎.bin', 'application/octet-stream', 1234, $4, $5)`,
    [
      ids.attachment,
      orgId,
      conversationId,
      options.attachmentBase64 ?? Buffer.from('attachment bytes 🦓'.repeat(500)).toString('base64'),
      OLDER,
    ],
  )

  ids.checkpoint = newId()
  await db.run(
    `INSERT INTO checkpoints (id, org_id, conversation_id, device_id, user_message_id, cwd, created_at, finished_at, rewound_at)
     VALUES ($1, $2, $3, $4, $5, '/tmp/work', $6, $6, $6)`,
    [ids.checkpoint, orgId, conversationId, deviceId, ids.m1, OLD],
  )
  ids.checkpointFile = newId()
  await db.run(
    `INSERT INTO checkpoint_files
       (id, checkpoint_id, position, path, kind, existed_before, preimage_base64, captured, capture, reason, size_bytes)
     VALUES ($1, $2, 0, '/tmp/work/ünïcode.ts', 'modified', 1, $3, 1, 'snapshot', NULL, 42)`,
    [ids.checkpointFile, ids.checkpoint, Buffer.from('pre-image ✓'.repeat(300)).toString('base64')],
  )
  ids.queued = newId()
  await db.run(
    `INSERT INTO queued_prompts
       (id, org_id, conversation_id, user_id, device_id, text, attachment_ids_json, status, error, created_at, expires_at, resolved_at)
     VALUES ($1, $2, $3, $4, $5, 'an expired prompt', '[]', 'expired', 'device away', $6, $6, $6)`,
    [ids.queued, orgId, conversationId, userId, deviceId, OLD],
  )
  ids.finished = newId()
  await db.run(
    `INSERT INTO finished_runs
       (id, org_id, conversation_id, device_id, user_id, model, harness, started_at, finished_at, outcome, scheduled_task_name, error, assistant_message_id)
     VALUES ($1, $2, $3, $4, $5, 'openai/gpt-4.1-mini', 'mock', $6, $6, 'completed', NULL, NULL, $7)`,
    [ids.finished, orgId, conversationId, deviceId, userId, OLD, ids.m4],
  )
  ids.research = newId()
  await db.run(
    `INSERT INTO research_runs
       (id, org_id, user_id, device_id, conversation_id, project_id, topic, depth, sources_json, status, report_artifact_id, error, created_at, finished_at, run_id)
     VALUES ($1, $2, $3, $4, $5, NULL, 'Zebras', 'standard', '[{"url":"https://example.com"}]', 'completed', NULL, NULL, $6, $6, $7)`,
    [ids.research, orgId, userId, deviceId, conversationId, OLD, ids.finished],
  )

  // The rows retention must not touch at all.
  ids.artifact = newId()
  await db.run(
    `INSERT INTO rich_artifacts
       (id, org_id, conversation_id, project_id, source_message_id, source_ref, kind, title, origin, created_by, current_version, org_share_token, org_shared_at, org_share_expires_at, created_at, updated_at)
     VALUES ($1, $2, $3, NULL, $4, $5, 'document', 'Zebra report', 'run', $6, 2, 'share-token-keep-me', $7, NULL, $7, $7)`,
    [ids.artifact, orgId, conversationId, ids.m4, `${ids.m4}#artifact-0`, userId, OLD],
  )
  for (const version of [1, 2]) {
    await db.run(
      'INSERT INTO rich_artifact_versions (id, artifact_id, version, content, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
      [newId(), ids.artifact, version, `# Zebra v${version}`, userId, OLD],
    )
  }
  ids.memory = newId()
  await db.run(
    `INSERT INTO user_memories (id, org_id, user_id, content, category, source, source_conversation_id, enabled, created_at, updated_at)
     VALUES ($1, $2, $3, 'Prefers zebra examples', 'preference', 'extracted', $4, 1, $5, $5)`,
    [ids.memory, orgId, userId, conversationId, OLD],
  )
  await db.run(
    'INSERT INTO conversation_shares (conversation_id, org_id, shared_with_user_id, created_by, created_at) VALUES ($1, $2, $3, $4, $5)',
    [conversationId, orgId, otherUserId, userId, OLD],
  )
  ids.usage = newId()
  await db.run(
    `INSERT INTO usage_events (id, org_id, conversation_id, user_id, device_id, model, input_tokens, output_tokens, created_at)
     VALUES ($1, $2, $3, $4, $5, 'openai/gpt-4.1-mini', 100, 50, $6)`,
    [ids.usage, orgId, conversationId, userId, deviceId, OLD],
  )
  ids.task = newId()
  await db.run(
    `INSERT INTO scheduled_tasks (id, org_id, user_id, name, prompt, harness, device_id, cron, timezone, enabled, conversation_id, created_at, updated_at)
     VALUES ($1, $2, $3, 'Nightly', 'hi', 'mock', $4, '0 0 * * *', 'UTC', 1, $5, $6, $6)`,
    [ids.task, orgId, userId, deviceId, conversationId, OLD],
  )
  ids.taskRun = newId()
  await db.run(
    'INSERT INTO scheduled_task_runs (id, task_id, org_id, fired_at, kind, status, conversation_id) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [ids.taskRun, ids.task, orgId, OLD, 'scheduled', 'completed', conversationId],
  )
  ids.notification = newId()
  await db.run(
    `INSERT INTO notifications (id, user_id, org_id, type, title, body, conversation_id, created_at)
     VALUES ($1, $2, $3, 'run_finished', 'Done', 'Zebra', $4, $5)`,
    [ids.notification, userId, orgId, conversationId, OLD],
  )
  return { orgId, userId, otherUserId, deviceId, conversationId, ids }
}

async function setRetention(db: Db, orgId: string, days: number | null): Promise<void> {
  await db.run(
    `INSERT INTO org_governance_policies (org_id, conversation_retention_days, updated_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (org_id) DO UPDATE SET conversation_retention_days = EXCLUDED.conversation_retention_days`,
    [orgId, days, nowIso()],
  )
}

const PAYLOAD_TABLES = [
  ['messages', 'id, conversation_id, role, content, tool_name, attachments_json, rewound, created_at', 'created_at ASC, ctid ASC'],
  ['chat_attachments', 'id, org_id, conversation_id, project_id, filename, mime_type, size_bytes, data_base64, created_at', 'id ASC'],
  ['checkpoints', 'id, org_id, conversation_id, device_id, user_message_id, cwd, created_at, finished_at, rewound_at', 'id ASC'],
  ['checkpoint_files', 'id, checkpoint_id, position, path, kind, existed_before, preimage_base64, captured, capture, reason, size_bytes', 'id ASC'],
  ['queued_prompts', 'id, org_id, conversation_id, user_id, device_id, text, attachment_ids_json, status, error, created_at, expires_at, resolved_at', 'id ASC'],
  ['finished_runs', 'id, org_id, conversation_id, device_id, user_id, model, harness, started_at, finished_at, outcome, scheduled_task_name, error, assistant_message_id', 'id ASC'],
  ['research_runs', 'id, org_id, user_id, device_id, conversation_id, project_id, topic, depth, sources_json, status, report_artifact_id, error, created_at, finished_at, run_id', 'id ASC'],
] as const

async function snapshotPayload(db: Db): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {}
  for (const [table, columns, order] of PAYLOAD_TABLES) {
    out[table] = await db.all(`SELECT ${columns} FROM ${table} ORDER BY ${order}`)
  }
  return out
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

async function signup(app: FastifyInstance, email: string, orgName: string) {
  resetRateLimits()
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, name: 'Alice', password: 'Password123!', orgName },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { user: body.user, org: body.org, headers: { cookie: sessionCookie(res) } }
}

describe('retention cold archival (#53/#74)', () => {
  it('is off by default: no policy and a null window both archive nothing', async () => {
    const db = await createTestDb()
    try {
      const s = await seed(db)
      expect(await archiveInactiveConversations(db, s.orgId)).toBe(0)
      await setRetention(db, s.orgId, null)
      expect(await archiveInactiveConversations(db, s.orgId)).toBe(0)
      expect(await db.all('SELECT id FROM messages')).toHaveLength(5)
      expect(await db.all('SELECT conversation_id FROM conversation_cold_archives')).toHaveLength(0)
    } finally {
      await db.close()
    }
  })

  it('round-trips losslessly, and artifacts, memories, links and usage never move', async () => {
    const db = await createTestDb()
    try {
      const s = await seed(db)
      const before = await snapshotPayload(db)
      await setRetention(db, s.orgId, 30)

      expect(await archiveInactiveConversations(db, s.orgId)).toBe(1)

      // The payload left the hot tables; the chat did not.
      for (const [table] of PAYLOAD_TABLES) {
        // Research/finished history stays hot: machinery discovers it by scanning hot rows.
        const hot = table==='finished_runs'||table==='research_runs'
        expect(await db.all(`SELECT id FROM ${table}`), table).toHaveLength(hot?1:0)
      }
      const conversation = await db.get<{
        title: string
        cold_archived_at: string | null
        archived_at: string | null
        updated_at: string
      }>(
        'SELECT title, cold_archived_at, archived_at, updated_at FROM conversations WHERE id = $1',
        [s.conversationId],
      )
      expect(conversation?.title).toBe('Zebra migration notes 🦓')
      expect(conversation?.cold_archived_at).toBeTruthy()
      // Not the user's archive action, and the timestamps didn't move.
      expect(conversation?.archived_at).toBeNull()
      expect(conversation?.updated_at).toBe(OLD)

      const archive = await db.get<{
        message_count: number
        uncompressed_bytes: string | number
        compressed_bytes: string | number
        retention_days: number
      }>(
        'SELECT message_count, uncompressed_bytes, compressed_bytes, retention_days FROM conversation_cold_archives WHERE conversation_id = $1',
        [s.conversationId],
      )
      expect(archive?.message_count).toBe(5)
      expect(archive?.retention_days).toBe(30)
      expect(Number(archive?.compressed_bytes)).toBeLessThan(Number(archive?.uncompressed_bytes))

      // Everything derived stays intact, linked, and usable while cold.
      const artifact = await db.get<{
        conversation_id: string
        source_message_id: string
        org_share_token: string
        current_version: number
      }>(
        'SELECT conversation_id, source_message_id, org_share_token, current_version FROM rich_artifacts WHERE id = $1',
        [s.ids.artifact],
      )
      expect(artifact).toEqual({
        conversation_id: s.conversationId,
        source_message_id: s.ids.m4,
        org_share_token: 'share-token-keep-me',
        current_version: 2,
      })
      expect(
        await db.all('SELECT id FROM rich_artifact_versions WHERE artifact_id = $1', [s.ids.artifact]),
      ).toHaveLength(2)
      const memory = await db.get<{ source_conversation_id: string; content: string }>(
        'SELECT source_conversation_id, content FROM user_memories WHERE id = $1',
        [s.ids.memory],
      )
      expect(memory).toEqual({
        source_conversation_id: s.conversationId,
        content: 'Prefers zebra examples',
      })
      expect(
        await db.all('SELECT conversation_id FROM conversation_shares WHERE conversation_id = $1', [
          s.conversationId,
        ]),
      ).toHaveLength(1)
      expect(await db.all('SELECT id FROM usage_events')).toHaveLength(1)
      const task = await db.get<{ enabled: number; conversation_id: string }>(
        'SELECT enabled, conversation_id FROM scheduled_tasks WHERE id = $1',
        [s.ids.task],
      )
      expect(task).toEqual({ enabled: 1, conversation_id: s.conversationId })
      expect(await db.all('SELECT id FROM scheduled_task_runs')).toHaveLength(1)
      expect(await db.all('SELECT id FROM notifications')).toHaveLength(1)

      // A second pass finds nothing to do.
      expect(await archiveInactiveConversations(db, s.orgId)).toBe(0)

      // Thaw: byte-for-byte the rows we started with, order included.
      expect(await thawConversation(db, s.orgId, s.conversationId)).toBe(true)
      expect(await snapshotPayload(db)).toEqual(before)
      expect(await db.all('SELECT conversation_id FROM conversation_cold_archives')).toHaveLength(0)
      expect(await db.all('SELECT conversation_id FROM conversation_cold_archive_chunks')).toHaveLength(0)
      const thawed = await db.get<{ cold_archived_at: string | null; updated_at: string }>(
        'SELECT cold_archived_at, updated_at FROM conversations WHERE id = $1',
        [s.conversationId],
      )
      expect(thawed?.cold_archived_at).toBeNull()
      // Reading an old chat doesn't reorder the sidebar.
      expect(thawed?.updated_at).toBe(OLD)
      // Thawing a hot chat is a no-op, and the next pass re-compresses
      // a chat that was only looked at.
      expect(await thawConversation(db, s.orgId, s.conversationId)).toBe(false)
      expect(await archiveInactiveConversations(db, s.orgId)).toBe(1)
      expect(await thawConversation(db, s.orgId, s.conversationId)).toBe(true)
      expect(await snapshotPayload(db)).toEqual(before)
    } finally {
      await db.close()
    }
  })

  it('never archives a chat resumed, reserved, queued, or researching after the snapshot (#53)', async () => {
    const db = await createTestDb()
    try {
      const s = await seed(db)
      await setRetention(db, s.orgId, 30)
      const runs = createRunRegistry()

      // Resumed in the window: a prompt landed and bumped updated_at.
      expect(
        await archiveInactiveConversations(db, s.orgId, {
          runs,
          afterSnapshot: async (candidates) => {
            expect(candidates).toContain(s.conversationId)
            await db.run('UPDATE conversations SET updated_at = $1 WHERE id = $2', [
              nowIso(),
              s.conversationId,
            ])
          },
        }),
      ).toBe(0)
      expect(await db.all('SELECT id FROM messages')).toHaveLength(5)

      // Old again, but a run reserved its start in the window. The
      // cutoff recheck alone wouldn't save this one — updated_at only
      // moves when the user message lands, later in setup.
      await db.run('UPDATE conversations SET updated_at = $1 WHERE id = $2', [OLD, s.conversationId])
      expect(
        await archiveInactiveConversations(db, s.orgId, {
          runs,
          afterSnapshot: async () => {
            runs.reserveStart(s.conversationId, { orgId: s.orgId, userId: s.userId })
          },
        }),
      ).toBe(0)
      runs.releaseStart(s.conversationId)
      expect(await db.all('SELECT id FROM messages')).toHaveLength(5)

      // A queued prompt arriving in the window keeps it hot, because
      // the drain discovers work by scanning hot rows.
      const queuedId = newId()
      expect(
        await archiveInactiveConversations(db, s.orgId, {
          runs,
          afterSnapshot: async () => {
            await db.run(
              `INSERT INTO queued_prompts (id, org_id, conversation_id, user_id, device_id, text, status, created_at, expires_at)
               VALUES ($1, $2, $3, $4, $5, 'waiting', 'queued', $6, $6)`,
              [queuedId, s.orgId, s.conversationId, s.userId, s.deviceId, nowIso()],
            )
          },
        }),
      ).toBe(0)
      await db.run('DELETE FROM queued_prompts WHERE id = $1', [queuedId])

      // Running research likewise.
      await db.run("UPDATE research_runs SET status = 'running' WHERE id = $1", [s.ids.research])
      expect(await archiveInactiveConversations(db, s.orgId, { runs })).toBe(0)
      await db.run("UPDATE research_runs SET status = 'completed' WHERE id = $1", [s.ids.research])

      // And once it's genuinely inactive, it goes cold.
      expect(await archiveInactiveConversations(db, s.orgId, { runs })).toBe(1)
    } finally {
      await db.close()
    }
  })

  it('keeps rows that arrive while a chat is cold, and merges them on thaw', async () => {
    const db = await createTestDb()
    try {
      const s = await seed(db)
      await setRetention(db, s.orgId, 30)
      expect(await archiveInactiveConversations(db, s.orgId)).toBe(1)
      const lateId = newId()
      await db.run(
        `INSERT INTO queued_prompts (id, org_id, conversation_id, user_id, device_id, text, status, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, 'queued while cold', 'queued', $6, $6)`,
        [lateId, s.orgId, s.conversationId, s.userId, s.deviceId, nowIso()],
      )
      expect(await thawConversation(db, s.orgId, s.conversationId)).toBe(true)
      const queued = await db.all<{ id: string }>('SELECT id FROM queued_prompts ORDER BY created_at')
      expect(queued.map((q) => q.id).sort()).toEqual([s.ids.queued, lateId].sort())
      expect(await db.all('SELECT id FROM messages')).toHaveLength(5)
    } finally {
      await db.close()
    }
  })

  it('refuses to thaw a corrupted archive, and leaves the chat cold', async () => {
    const db = await createTestDb()
    try {
      const s = await seed(db)
      await setRetention(db, s.orgId, 30)
      expect(await archiveInactiveConversations(db, s.orgId)).toBe(1)
      await db.run(
        "UPDATE conversation_cold_archive_chunks SET data_base64 = 'AAAA' || substr(data_base64, 5) WHERE conversation_id = $1",
        [s.conversationId],
      )
      await expect(thawConversation(db, s.orgId, s.conversationId)).rejects.toThrow(/integrity/)
      const row = await db.get<{ cold_archived_at: string | null }>(
        'SELECT cold_archived_at FROM conversations WHERE id = $1',
        [s.conversationId],
      )
      expect(row?.cold_archived_at).toBeTruthy()
      expect(await db.all('SELECT conversation_id FROM conversation_cold_archives')).toHaveLength(1)
    } finally {
      await db.close()
    }
  })

  it('backups carry a large cold archive in chunks, and it restores and thaws elsewhere', async () => {
    const db = await createTestDb()
    const restored = await createTestDb()
    try {
      // ~4.5 MB of incompressible bytes: base64 alone passes backup
      // validation's 5,000,000-character string cap, so a single-row
      // payload would make the hub's own backup unrestorable.
      const bytes = randomBytes(4_500_000)
      const digest = createHash('sha256').update(bytes).digest('hex')
      const s = await seed(db, { attachmentBase64: bytes.toString('base64') })
      await setRetention(db, s.orgId, 30)
      expect(await archiveInactiveConversations(db, s.orgId)).toBe(1)

      const chunks = await db.all<{ position: number; data_base64: string }>(
        'SELECT position, data_base64 FROM conversation_cold_archive_chunks ORDER BY position',
      )
      expect(chunks.length).toBeGreaterThan(1)
      for (const chunk of chunks) expect(chunk.data_base64.length).toBeLessThan(5_000_000)

      const archive = await exportBackup(db)
      expect(archive.tables.conversation_cold_archives).toHaveLength(1)
      expect(archive.tables.conversation_cold_archive_chunks?.length).toBe(chunks.length)
      expect(archive.tables.messages).toHaveLength(0)

      const validated = await validateBackup(restored, JSON.parse(JSON.stringify(archive)))
      await restoreBackup(restored, validated)

      expect(await thawConversation(restored, s.orgId, s.conversationId)).toBe(true)
      expect(await restored.all('SELECT id FROM messages')).toHaveLength(5)
      const attachment = await restored.get<{ data_base64: string; filename: string }>(
        'SELECT data_base64, filename FROM chat_attachments WHERE id = $1',
        [s.ids.attachment],
      )
      expect(attachment?.filename).toBe('résumé-📎.bin')
      expect(
        createHash('sha256')
          .update(Buffer.from(attachment?.data_base64 ?? '', 'base64'))
          .digest('hex'),
      ).toBe(digest)
      // The artifact came across still linked to the chat.
      const artifact = await restored.get<{ conversation_id: string }>(
        'SELECT conversation_id FROM rich_artifacts WHERE id = $1',
        [s.ids.artifact],
      )
      expect(artifact?.conversation_id).toBe(s.conversationId)
    } finally {
      await db.close()
      await restored.close()
    }
  })

  it('lists a cold chat with its marker, thaws it on open, and explicit delete removes the archive', async () => {
    const db = await createTestDb()
    const app = buildApp(db)
    await app.ready()
    try {
      const alice = await signup(app, 'cold-app@example.com', 'Cold App Org')
      const device = (
        await app.inject({
          method: 'POST',
          url: '/api/devices',
          headers: alice.headers,
          payload: { name: 'Mac', kind: 'local' },
        })
      ).json() as { id: string }
      const conversationId = newId()
      await db.run(
        `INSERT INTO conversations (id, org_id, user_id, device_id, harness, plan_mode, title, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'mock', 0, 'Zebra chat', $5, $5)`,
        [conversationId, alice.org.id, alice.user.id, device.id, OLD],
      )
      await db.run(
        'INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES ($1, $2, $3, $4, $5)',
        [newId(), conversationId, 'user', 'remember the zebra 🦓', OLD],
      )
      await setRetention(db, alice.org.id, 30)
      const archiveRes = await app.inject({
        method: 'POST',
        url: '/api/org/governance/archive-retention',
        headers: alice.headers,
      })
      expect(archiveRes.statusCode).toBe(200)
      expect(archiveRes.json().archivedConversations).toBe(1)

      // Still listed, now marked compressed.
      const list = (
        await app.inject({ method: 'GET', url: '/api/conversations', headers: alice.headers })
      ).json() as Array<{ id: string; coldArchivedAt?: string }>
      expect(list.find((c) => c.id === conversationId)?.coldArchivedAt).toBeTruthy()
      // Title search still finds it while cold.
      const search = await app.inject({
        method: 'GET',
        url: '/api/search?q=zebra',
        headers: alice.headers,
      })
      expect(search.statusCode).toBe(200)
      expect(JSON.stringify(search.json())).toContain(conversationId)

      // Opening it restores everything, with no restore button to find.
      const messages = await app.inject({
        method: 'GET',
        url: `/api/conversations/${conversationId}/messages`,
        headers: alice.headers,
      })
      expect(messages.statusCode).toBe(200)
      expect(messages.json()).toEqual([
        expect.objectContaining({ role: 'user', content: 'remember the zebra 🦓' }),
      ])
      const after = (
        await app.inject({ method: 'GET', url: '/api/conversations', headers: alice.headers })
      ).json() as Array<{ id: string; coldArchivedAt?: string }>
      expect(after.find((c) => c.id === conversationId)?.coldArchivedAt).toBeUndefined()

      // Cold again, and now nobody opens it: a scheduled task bound to
      // the chat fires through the shared run starter, which thaws it
      // before reading any history.
      expect(await archiveInactiveConversations(db, alice.org.id)).toBe(1)
      expect(await db.all('SELECT id FROM messages')).toHaveLength(0)
      const taskId = newId()
      await db.run(
        `INSERT INTO scheduled_tasks (id, org_id, user_id, name, prompt, harness, device_id, cron, timezone, enabled, conversation_id, created_at, updated_at)
         VALUES ($1, $2, $3, 'Nightly zebra', 'status please', 'mock', $4, '0 0 * * *', 'UTC', 1, $5, $6, $6)`,
        [taskId, alice.org.id, alice.user.id, device.id, conversationId, OLD],
      )
      const fire = await app.inject({
        method: 'POST',
        url: `/api/scheduled-tasks/${taskId}/run-now`,
        headers: alice.headers,
      })
      expect(fire.statusCode).toBe(200)
      const contents = (
        await db.all<{ content: string }>(
          'SELECT content FROM messages WHERE conversation_id = $1 ORDER BY created_at, ctid',
          [conversationId],
        )
      ).map((m) => m.content)
      expect(contents).toContain('remember the zebra 🦓')
      expect(contents).toContain('status please')
      const coldAfterFire = await db.get<{ cold_archived_at: string | null }>(
        'SELECT cold_archived_at FROM conversations WHERE id = $1',
        [conversationId],
      )
      expect(coldAfterFire?.cold_archived_at).toBeNull()
      // The mock run is waiting on a permission; cancel it so the chat
      // can go cold and then be deleted below.
      await app.inject({
        method: 'POST',
        url: `/api/conversations/${conversationId}/cancel`,
        headers: alice.headers,
      })
      for (let i = 0; i < 60; i += 1) {
        const done = await db.get('SELECT id FROM finished_runs WHERE conversation_id = $1', [
          conversationId,
        ])
        if (done) break
        await new Promise((r) => setTimeout(r, 25))
      }
      await db.run('UPDATE conversations SET updated_at = $1 WHERE id = $2', [OLD, conversationId])

      // Cold once more, then a person deletes it explicitly: the
      // compressed copy goes too, or "deleted" would be a lie.
      expect(await archiveInactiveConversations(db, alice.org.id)).toBe(1)
      const deleteRes = await app.inject({
        method: 'DELETE',
        url: `/api/conversations/${conversationId}`,
        headers: alice.headers,
      })
      expect(deleteRes.statusCode).toBe(200)
      expect(await db.all('SELECT conversation_id FROM conversation_cold_archives')).toHaveLength(0)
      expect(await db.all('SELECT conversation_id FROM conversation_cold_archive_chunks')).toHaveLength(0)
      expect(await db.all('SELECT id FROM conversations WHERE id = $1', [conversationId])).toHaveLength(0)
    } finally {
      await app.close()
      await db.close()
    }
  })
})
