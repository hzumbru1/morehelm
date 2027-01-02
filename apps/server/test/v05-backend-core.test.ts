/**
 * v0.5 Backend Core tests:
 *   1. Star / Pin Conversations (schema v58, PATCH /api/conversations/:id/pin,
 *      list/detail/project sorting, auth/org/share isolation, audit, backup/restore)
 *   2. Per-Message Thinking Effort & Response Style Controls (shared validators,
 *      POST /api/conversations/:id/prompt validation, context block framing,
 *      AcpHarness thought_level config option & session-pool fingerprinting)
 *   3. Optional Self-Hosted TTS Proxy (GET /api/voice/capabilities,
 *      POST /api/voice/speak auth, rate-limit, input bounds, audio/* & 10 MiB
 *      enforcement, SSRF/IMDS/redirect protection, secret/error hygiene)
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { Buffer } from 'node:buffer'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  PROMPT_EFFORTS,
  PROMPT_RESPONSE_STYLES,
  RESPONSE_STYLES,
  isPromptEffort,
  isPromptResponseStyle,
  type Conversation,
  type Device,
  type StreamEvent,
  type VoiceCapabilities,
} from '@morehelm/shared'
import { buildApp } from '../src/app.js'
import { exportBackup, restoreBackup, validateBackup } from '../src/backup.js'
import { SCHEMA_VERSION, migrate, newId, nowIso, type Db } from '../src/db.js'
import type { AcpProcess } from '../src/acp/acp.js'
import {
  AcpHarness,
  computeAcpConfigFingerprint,
} from '../src/harness.js'
import { AUTH_RATE_LIMIT_MAX_ENV, resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { buildTurnDirectivesBlock } from '../src/routes/chat-prompt.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import {
  MAX_TTS_AUDIO_BYTES,
  MAX_TTS_TEXT_LENGTH,
  MOREHELM_TTS_API_KEY_ENV,
  MOREHELM_TTS_BASE_URL_ENV,
  MOREHELM_TTS_MODEL_ENV,
  MOREHELM_TTS_VOICE_ENV,
  getVoiceCapabilities,
  synthesizeSpeechServer,
} from '../src/transcribe.js'
import { createTestDb } from './helpers/db.js'

const FAKE_AGENT_PATH = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))
const TEST_INSTANCE_SECRET_KEY = '58'.repeat(32)
const MOCK_ENV = 'MOREHELM_ALLOW_MOCK_HARNESS'

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

interface TestUser {
  id: string
  orgId: string
  cookie: string
}

async function registerUser(
  app: FastifyInstance,
  email: string,
  name: string,
): Promise<TestUser> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'password12345', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function createMember(
  app: FastifyInstance,
  ownerCookie: string,
  email: string,
  name: string,
): Promise<TestUser> {
  const created = await app.inject({
    method: 'POST',
    url: '/api/members',
    headers: { cookie: ownerCookie },
    payload: { email, name, password: 'password12345', role: 'member' },
  })
  expect(created.statusCode).toBe(200)
  const loginRes = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password: 'password12345' },
  })
  expect(loginRes.statusCode).toBe(200)
  const body = loginRes.json() as { user: { id: string }; org: { id: string } }
  return { id: body.user.id, orgId: body.org.id, cookie: sessionCookie(loginRes) }
}

async function createLocalDevice(app: FastifyInstance, cookie: string, name = 'Dev Box'): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie },
    payload: { name, kind: 'local' },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Device
}

async function createConversationViaApi(
  app: FastifyInstance,
  cookie: string,
  deviceId: string,
  extra: Record<string, unknown> = {},
): Promise<Conversation> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations',
    headers: { cookie },
    payload: { deviceId, harness: 'mock', ...extra },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation
}

/**
 * In-memory fake ACP process that optionally advertises a `thought_level`
 * config option and records every `session/set_config_option` call and prompt.
 */
function createInMemoryThoughtLevelAcpProcess(options: {
  advertiseThoughtLevel: boolean
  rejectSetConfigOption?: boolean
  thoughtLevelOptions?: Array<{ value: string; name: string }>
}): {
  process: AcpProcess
  setConfigCalls: Array<{ configId: string; value: string }>
  receivedPrompts: string[]
} {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const setConfigCalls: Array<{ configId: string; value: string }> = []
  const receivedPrompts: string[] = []
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null
  const exitListeners = new Set<(code: number | null, signal: NodeJS.Signals | null) => void>()

  let currentThoughtLevel = 'medium'
  let buf = ''

  const sendMsg = (msg: Record<string, unknown>) => {
    if (!stdout.writableEnded) stdout.write(`${JSON.stringify(msg)}\n`)
  }

  const configOptions = () => {
    const list: Array<Record<string, unknown>> = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'anthropic/claude-test',
        options: [{ value: 'anthropic/claude-test', name: 'Claude Test' }],
      },
    ]
    if (options.advertiseThoughtLevel) {
      list.push({
        id: 'thought_level',
        name: 'Reasoning effort',
        category: 'thought_level',
        type: 'select',
        currentValue: currentThoughtLevel,
        options: options.thoughtLevelOptions ?? [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      })
    }
    return list
  }

  stdin.setEncoding('utf8')
  stdin.on('data', (chunk: string) => {
    buf += chunk
    let idx: number
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (!line) continue
      const msg = JSON.parse(line) as {
        id?: number
        method?: string
        params?: Record<string, unknown>
      }
      if (msg.method === 'initialize') {
        sendMsg({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentInfo: { name: 'in-memory-acp', version: '0.0.1' },
            agentCapabilities: {
              loadSession: false,
              promptCapabilities: { image: false, audio: false, embeddedContext: false },
              sessionCapabilities: { close: {} },
            },
            authMethods: [],
          },
        })
      } else if (msg.method === 'session/new') {
        sendMsg({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId: 'sess-effort-1',
            configOptions: configOptions(),
          },
        })
      } else if (msg.method === 'session/set_config_option') {
        const configId = String(msg.params?.configId ?? '')
        const value = String(msg.params?.value ?? '')
        setConfigCalls.push({ configId, value })
        if (options.rejectSetConfigOption) {
          sendMsg({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32602, message: 'effort config rejected by provider' },
          })
        } else {
          if (configId === 'thought_level') currentThoughtLevel = value
          sendMsg({
            jsonrpc: '2.0',
            id: msg.id,
            result: { configOptions: configOptions() },
          })
        }
      } else if (msg.method === 'session/prompt') {
        const promptBlocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : []
        const text = promptBlocks
          .map((b: unknown) =>
            b && typeof b === 'object' && 'text' in b && typeof (b as { text?: unknown }).text === 'string'
              ? (b as { text: string }).text
              : '',
          )
          .join('\n')
        receivedPrompts.push(text)
        sendMsg({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-effort-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: `ok [effort=${currentThoughtLevel}]` },
            },
          },
        })
        sendMsg({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn' },
        })
      } else if (msg.method === 'session/close') {
        sendMsg({ jsonrpc: '2.0', id: msg.id, result: {} })
      }
    }
  })

  const finishExit = (signal: NodeJS.Signals | null) => {
    if (exitInfo !== null) return
    exitInfo = { code: 0, signal }
    stdout.end()
    for (const listener of exitListeners) listener(0, signal)
  }

  const proc: AcpProcess = {
    stdin,
    stdout,
    pid: null,
    resolvedCwd: null,
    onError: () => undefined,
    onExit: (listener) => {
      exitListeners.add(listener)
    },
    onStderr: () => undefined,
    kill: (signal) => finishExit(signal),
    waitForExit: async () => true,
    stderrText: () => '',
    exitInfo: () => exitInfo,
  }
  return { process: proc, setConfigCalls, receivedPrompts }
}

describe('v0.5 shared types & runtime validators', () => {
  it('validates PromptEffort and PromptResponseStyle strictly while preserving account ResponseStyle', () => {
    expect(PROMPT_EFFORTS).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
    for (const valid of ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
      expect(isPromptEffort(valid)).toBe(true)
    }
    expect(isPromptEffort('HIGH')).toBe(false)
    expect(isPromptEffort('ultra')).toBe(false)
    expect(isPromptEffort('')).toBe(false)
    expect(isPromptEffort(null)).toBe(false)
    expect(isPromptEffort(undefined)).toBe(false)

    expect(PROMPT_RESPONSE_STYLES).toEqual(['concise', 'normal', 'detailed'])
    expect(isPromptResponseStyle('concise')).toBe(true)
    expect(isPromptResponseStyle('normal')).toBe(true)
    expect(isPromptResponseStyle('detailed')).toBe(true)
    expect(isPromptResponseStyle('default')).toBe(false)
    expect(isPromptResponseStyle('formal')).toBe(false)
    expect(isPromptResponseStyle('verbose')).toBe(false)
    expect(isPromptResponseStyle(null)).toBe(false)
    expect(isPromptResponseStyle(123)).toBe(false)

    // Account-level ResponseStyle presets remain intact for UserInstructions.
    expect(RESPONSE_STYLES).toEqual(['default', 'concise', 'explanatory', 'formal', 'direct'])
  })

  it('builds delimited per-turn directive blocks only when effort or non-normal style is set', () => {
    expect(buildTurnDirectivesBlock({})).toBeNull()
    expect(buildTurnDirectivesBlock({ responseStyle: 'normal' })).toBeNull()

    const conciseOnly = buildTurnDirectivesBlock({ responseStyle: 'concise' })
    expect(conciseOnly).toContain('[Turn response preferences')
    expect(conciseOnly).toContain('Response style: concise')
    expect(conciseOnly).toContain('[End of turn response preferences]')
    expect(conciseOnly).not.toContain('Reasoning effort:')

    const detailedOnly = buildTurnDirectivesBlock({ responseStyle: 'detailed' })
    expect(detailedOnly).toContain('Response style: detailed')

    const effortAndNormal = buildTurnDirectivesBlock({ effort: 'high', responseStyle: 'normal' })
    expect(effortAndNormal).toContain('Reasoning effort: high')
    expect(effortAndNormal).not.toContain('Response style:')

    const both = buildTurnDirectivesBlock({ effort: 'low', responseStyle: 'concise' })
    expect(both).toContain('Reasoning effort: low')
    expect(both).toContain('Response style: concise')
  })
})

describe('v0.5 Star / Pin Conversations', () => {
  let db: Db
  let app: FastifyInstance
  let savedKey: string | undefined
  let savedReg: string | undefined
  let savedMock: string | undefined

  beforeEach(async () => {
    savedKey = process.env[INSTANCE_SECRET_KEY_ENV]
    savedReg = process.env[ALLOW_REGISTRATION_ENV]
    savedMock = process.env[MOCK_ENV]
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_INSTANCE_SECRET_KEY
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    process.env[MOCK_ENV] = '1'
    resetRateLimits()
    db = await createTestDb()
    app = buildApp(db)
    await app.ready()
  })

  afterEach(async () => {
    if (savedKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = savedKey
    if (savedReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = savedReg
    if (savedMock === undefined) delete process.env[MOCK_ENV]
    else process.env[MOCK_ENV] = savedMock
    await app.close()
    await db.close()
  })

  it('migrates pinned_at column + index idempotently under SCHEMA_VERSION 58', async () => {
    expect(SCHEMA_VERSION).toBe('76')
    await migrate(db)
    const col = await db.get<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'conversations' AND column_name = 'pinned_at'`,
    )
    expect(col).toEqual({ column_name: 'pinned_at', is_nullable: 'YES' })
    const idx = await db.get<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = 'public' AND indexname = 'idx_conversations_org_user_pinned'`,
    )
    expect(idx?.indexname).toBe('idx_conversations_org_user_pinned')
  })

  it('pins/unpins conversations, sorts pinned-first in list/detail/project, and enforces creator-only access', async () => {
    const owner = await registerUser(app, 'pin-owner@example.com', 'Pin Owner')
    const teammate = await createMember(app, owner.cookie, 'pin-teammate@example.com', 'Teammate')
    const outsider = await registerUser(app, 'pin-outsider@example.com', 'Outsider')
    const device = await createLocalDevice(app, owner.cookie)

    const projRes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie: owner.cookie },
      payload: { name: 'Alpha Project' },
    })
    expect(projRes.statusCode).toBe(200)
    const project = projRes.json() as { id: string }

    const c1 = await createConversationViaApi(app, owner.cookie, device.id, {
      title: 'Older Chat',
      projectId: project.id,
    })
    expect(c1.pinnedAt).toBeNull()

    await new Promise((r) => setTimeout(r, 15))
    const c2 = await createConversationViaApi(app, owner.cookie, device.id, {
      title: 'Newer Unpinned Chat',
      projectId: project.id,
    })
    await new Promise((r) => setTimeout(r, 15))
    const c3 = await createConversationViaApi(app, owner.cookie, device.id, {
      title: 'Second Pinned Chat',
      projectId: project.id,
    })

    // Unauthenticated -> 401
    const unauth = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${c1.id}/pin`,
      payload: { pinned: true },
    })
    expect(unauth.statusCode).toBe(401)

    // Invalid pinned values -> 400
    for (const badBody of [{}, { pinned: 'true' }, { pinned: 1 }, { pinned: null }]) {
      const bad = await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${c1.id}/pin`,
        headers: { cookie: owner.cookie },
        payload: badBody,
      })
      expect(bad.statusCode).toBe(400)
    }

    // Same-org unshared member and foreign-org outsider -> 404
    const teammateUnshared = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${c1.id}/pin`,
      headers: { cookie: teammate.cookie },
      payload: { pinned: true },
    })
    expect(teammateUnshared.statusCode).toBe(404)

    const foreign = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${c1.id}/pin`,
      headers: { cookie: outsider.cookie },
      payload: { pinned: true },
    })
    expect(foreign.statusCode).toBe(404)

    // Share c1 read-only with teammate -> sharee gets 403 on pin
    const shareRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${c1.id}/share`,
      headers: { cookie: owner.cookie },
      payload: { userId: teammate.id },
    })
    expect(shareRes.statusCode).toBe(200)

    const shareePin = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${c1.id}/pin`,
      headers: { cookie: teammate.cookie },
      payload: { pinned: true },
    })
    expect(shareePin.statusCode).toBe(403)

    // Creator pins c1 first, then c3 later -> order must be [c3, c1, c2]
    const pin1 = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${c1.id}/pin`,
      headers: { cookie: owner.cookie },
      payload: { pinned: true },
    })
    expect(pin1.statusCode).toBe(200)
    const pinnedC1 = pin1.json() as Conversation
    expect(typeof pinnedC1.pinnedAt).toBe('string')
    expect(pinnedC1.sharedWithUserIds).toEqual([teammate.id])

    // Idempotent pin preserves original pinnedAt timestamp
    await new Promise((r) => setTimeout(r, 15))
    const pin1Again = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${c1.id}/pin`,
      headers: { cookie: owner.cookie },
      payload: { pinned: true },
    })
    expect(pin1Again.statusCode).toBe(200)
    expect((pin1Again.json() as Conversation).pinnedAt).toBe(pinnedC1.pinnedAt)

    const pin3 = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${c3.id}/pin`,
      headers: { cookie: owner.cookie },
      payload: { pinned: true },
    })
    expect(pin3.statusCode).toBe(200)
    const pinnedC3 = pin3.json() as Conversation
    expect(typeof pinnedC3.pinnedAt).toBe('string')

    // List endpoint sorts pinned DESC NULLS LAST, updated_at DESC
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/conversations',
      headers: { cookie: owner.cookie },
    })
    expect(listRes.statusCode).toBe(200)
    const list = listRes.json() as Conversation[]
    expect(list.map((c) => c.id)).toEqual([c3.id, c1.id, c2.id])
    expect(list[0]?.pinnedAt).toBe(pinnedC3.pinnedAt)
    expect(list[1]?.pinnedAt).toBe(pinnedC1.pinnedAt)
    expect(list[2]?.pinnedAt).toBeNull()

    // Detail endpoint includes pinnedAt
    const detailRes = await app.inject({
      method: 'GET',
      url: `/api/conversations/${c1.id}`,
      headers: { cookie: owner.cookie },
    })
    expect(detailRes.statusCode).toBe(200)
    expect((detailRes.json() as Conversation).pinnedAt).toBe(pinnedC1.pinnedAt)

    // Project conversations endpoint includes pinnedAt and sorts pinned-first
    const projConvsRes = await app.inject({
      method: 'GET',
      url: `/api/projects/${project.id}/conversations`,
      headers: { cookie: owner.cookie },
    })
    expect(projConvsRes.statusCode).toBe(200)
    const projConvs = projConvsRes.json() as Conversation[]
    expect(projConvs.map((c) => c.id)).toEqual([c3.id, c1.id, c2.id])
    expect(projConvs[0]?.pinnedAt).toBe(pinnedC3.pinnedAt)
    expect(projConvs[2]?.pinnedAt).toBeNull()

    // Unpin c3 -> returns pinnedAt: null and c3 drops back below pinned c1
    const unpin3 = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${c3.id}/pin`,
      headers: { cookie: owner.cookie },
      payload: { pinned: false },
    })
    expect(unpin3.statusCode).toBe(200)
    expect((unpin3.json() as Conversation).pinnedAt).toBeNull()

    // Idempotent unpin succeeds cleanly
    const unpin3Again = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${c3.id}/pin`,
      headers: { cookie: owner.cookie },
      payload: { pinned: false },
    })
    expect(unpin3Again.statusCode).toBe(200)
    expect((unpin3Again.json() as Conversation).pinnedAt).toBeNull()

    const listAfterUnpin = (
      await app.inject({
        method: 'GET',
        url: '/api/conversations',
        headers: { cookie: owner.cookie },
      })
    ).json() as Conversation[]
    expect(listAfterUnpin.map((c) => c.id)).toEqual([c1.id, c3.id, c2.id])

    // Audit events recorded for pin and unpin
    const auditActions = (
      await db.all<{ action: string; target_id: string }>(
        `SELECT action, target_id FROM audit_events
          WHERE org_id = $1 AND action IN ('conversation.pin', 'conversation.unpin')
          ORDER BY created_at ASC`,
        [owner.orgId],
      )
    ).map((r) => `${r.action}:${r.target_id}`)
    expect(auditActions).toEqual([
      `conversation.pin:${c1.id}`,
      `conversation.pin:${c3.id}`,
      `conversation.unpin:${c3.id}`,
    ])
  })

  it('exports and restores pinned_at in backup archives and accepts pre-v58 archives without pinned_at', async () => {
    const owner = await registerUser(app, 'backup-pin@example.com', 'Backup Owner')
    const device = await createLocalDevice(app, owner.cookie)
    const conv = await createConversationViaApi(app, owner.cookie, device.id, {
      title: 'Starred Backup Chat',
    })
    const pinRes = await app.inject({
      method: 'PATCH',
      url: `/api/conversations/${conv.id}/pin`,
      headers: { cookie: owner.cookie },
      payload: { pinned: true },
    })
    expect(pinRes.statusCode).toBe(200)
    const expectedPinnedAt = (pinRes.json() as Conversation).pinnedAt
    expect(expectedPinnedAt).toBeTruthy()

    // Same-version round-trip preserves pinned_at
    const archive = await exportBackup(db)
    expect(archive.manifest.schemaVersion).toBe('76')
    const exportedConv = (archive.tables.conversations ?? []).find((r) => r.id === conv.id)
    expect(exportedConv?.pinned_at).toBe(expectedPinnedAt)

    const validated = await validateBackup(db, archive)
    await restoreBackup(db, validated)
    const restoredRow = await db.get<{ pinned_at: string | null }>(
      'SELECT pinned_at FROM conversations WHERE id = $1',
      [conv.id],
    )
    expect(restoredRow?.pinned_at).toBe(expectedPinnedAt)

    // Pre-v58 archive without pinned_at column validates & restores cleanly with NULL pinned_at
    const legacyArchive = structuredClone(archive)
    legacyArchive.manifest.schemaVersion = '57'
    for (const row of legacyArchive.tables.conversations ?? []) {
      delete row.pinned_at
    }
    const validatedLegacy = await validateBackup(db, legacyArchive)
    await restoreBackup(db, validatedLegacy)
    const legacyRestored = await db.get<{ pinned_at: string | null }>(
      'SELECT pinned_at FROM conversations WHERE id = $1',
      [conv.id],
    )
    expect(legacyRestored?.pinned_at).toBeNull()
  })
})

describe('v0.5 Per-Message Effort & Response Style Controls', () => {
  let db: Db
  let app: FastifyInstance
  let savedKey: string | undefined
  let savedReg: string | undefined
  let savedMock: string | undefined

  beforeEach(async () => {
    savedKey = process.env[INSTANCE_SECRET_KEY_ENV]
    savedReg = process.env[ALLOW_REGISTRATION_ENV]
    savedMock = process.env[MOCK_ENV]
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_INSTANCE_SECRET_KEY
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    process.env[MOCK_ENV] = '1'
    resetRateLimits()
    db = await createTestDb()
    app = buildApp(db)
    await app.ready()
  })

  afterEach(async () => {
    if (savedKey === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = savedKey
    if (savedReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = savedReg
    if (savedMock === undefined) delete process.env[MOCK_ENV]
    else process.env[MOCK_ENV] = savedMock
    await app.close()
    await db.close()
  })

  it('validates effort and responseStyle strictly on POST /api/conversations/:id/prompt and records turn-directives block', async () => {
    const owner = await registerUser(app, 'effort-owner@example.com', 'Effort Owner')
    const device = await createLocalDevice(app, owner.cookie)
    const conv = await createConversationViaApi(app, owner.cookie, device.id, {
      title: 'Effort Chat',
    })

    // Invalid effort values -> 400
    for (const badEffort of ['extreme', 'LOW', '', null, 42, true]) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conv.id}/prompt`,
        headers: { cookie: owner.cookie },
        payload: { text: 'hello', effort: badEffort },
      })
      expect(res.statusCode).toBe(400)
    }

    // Invalid responseStyle values -> 400 (account-only presets like 'default'/'formal' rejected here)
    for (const badStyle of ['default', 'formal', 'verbose', '', null, 123]) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conv.id}/prompt`,
        headers: { cookie: owner.cookie },
        payload: { text: 'hello', responseStyle: badStyle },
      })
      expect(res.statusCode).toBe(400)
    }

    // Valid effort + responseStyle -> 202 and context snapshot includes turn-directives
    const okRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv.id}/prompt`,
      headers: { cookie: owner.cookie },
      payload: { text: 'Summarize the architecture', effort: 'high', responseStyle: 'concise' },
    })
    expect(okRes.statusCode).toBe(202)

    // Wait briefly for mock harness run to finish
    await new Promise((r) => setTimeout(r, 150))

    const inspectorRes = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conv.id}/context/inspector`,
      headers: { cookie: owner.cookie },
    })
    expect(inspectorRes.statusCode).toBe(200)
    const inspector = inspectorRes.json() as {
      latest: { blocks: Array<{ id: string; status: string }> } | null
    }
    const latestBlocks = inspector.latest?.blocks ?? []
    expect(latestBlocks.some((b) => b.id === 'turn-directives' && b.status === 'included')).toBe(true)

    // Audit metadata captures effort & responseStyle
    const auditRow = await db.get<{ metadata_json: string | null }>(
      `SELECT metadata_json FROM audit_events
        WHERE org_id = $1 AND action = 'chat.prompt' AND target_id = $2
        ORDER BY created_at DESC LIMIT 1`,
      [owner.orgId, conv.id],
    )
    const meta = JSON.parse(auditRow?.metadata_json ?? '{}') as Record<string, unknown>
    expect(meta.effort).toBe('high')
    expect(meta.responseStyle).toBe('concise')

    // Sending responseStyle: 'normal' without effort on a fresh conversation injects NO turn-directives block
    const conv2 = await createConversationViaApi(app, owner.cookie, device.id, {
      title: 'Normal Style Chat',
    })
    const normalRes = await app.inject({
      method: 'POST',
      url: `/api/conversations/${conv2.id}/prompt`,
      headers: { cookie: owner.cookie },
      payload: { text: 'Normal reply please', responseStyle: 'normal' },
    })
    expect(normalRes.statusCode).toBe(202)
    await new Promise((r) => setTimeout(r, 150))

    const inspectorAfter = (
      await app.inject({
        method: 'GET',
        url: `/api/conversations/${conv2.id}/context/inspector`,
        headers: { cookie: owner.cookie },
      })
    ).json() as { latest: { blocks: Array<{ id: string }> } | null }
    const newestBlocks = inspectorAfter.latest?.blocks ?? []
    expect(newestBlocks.length).toBeGreaterThan(0)
    expect(newestBlocks.some((b) => b.id === 'turn-directives')).toBe(false)
  })

  it('applies effort via ACP thought_level config option when supported and degrades safely when absent or rejected', async () => {
    // 1. Fingerprint changes on effort and stays backwards-compatible when omitted
    const baseInput = {
      model: 'anthropic/claude-test',
      cwd: '/tmp/work',
      planMode: false,
      computerUse: false,
      mcpSignature: '',
      sharedModelSlug: null,
    }
    const fpOmitted = computeAcpConfigFingerprint(baseInput)
    const fpNull = computeAcpConfigFingerprint({ ...baseInput, effort: null })
    const fpHigh = computeAcpConfigFingerprint({ ...baseInput, effort: 'high' })
    const fpLow = computeAcpConfigFingerprint({ ...baseInput, effort: 'low' })
    expect(fpOmitted).toBe(fpNull)
    expect(fpHigh).not.toBe(fpOmitted)
    expect(fpLow).not.toBe(fpHigh)

    // 2. Agent advertising `thought_level` receives session/set_config_option
    const withOption = createInMemoryThoughtLevelAcpProcess({ advertiseThoughtLevel: true })
    const harness1 = new AcpHarness({
      processFactory: async () => withOption.process,
    })
    const events1: StreamEvent[] = []
    await harness1.start(
      { conversationId: newId(), text: 'Reason carefully', effort: 'high' },
      (e) => events1.push(e),
    )
    expect(withOption.setConfigCalls).toEqual([{ configId: 'thought_level', value: 'high' }])
    expect(harness1.info.effort).toBe('high')
    expect(harness1.info.appliedEffort).toBe('high')
    expect(events1.some((e) => e.type === 'message.delta' && e.text.includes('effort=high'))).toBe(true)
    expect(events1.some((e) => e.type === 'error')).toBe(false)

    // 2b. Nearest advertised mapping (case-insensitive & label match, tie -> lower)
    const customOptions = [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'x_high', name: 'Extra high' },
    ]
    const mappedMax = createInMemoryThoughtLevelAcpProcess({
      advertiseThoughtLevel: true,
      thoughtLevelOptions: customOptions,
    })
    const harnessMax = new AcpHarness({ processFactory: async () => mappedMax.process })
    const eventsMax: StreamEvent[] = []
    await harnessMax.start(
      { conversationId: newId(), text: 'Deepest analysis', effort: 'max' },
      (e) => eventsMax.push(e),
    )
    expect(mappedMax.setConfigCalls).toEqual([{ configId: 'thought_level', value: 'x_high' }])
    expect(harnessMax.info.effort).toBe('max')
    expect(harnessMax.info.appliedEffort).toBe('x_high')
    expect(eventsMax.some((e) => e.type === 'message.delta' && e.text.includes('effort=x_high'))).toBe(true)
    expect(eventsMax.some((e) => e.type === 'error')).toBe(false)

    // Tie between medium (rank 3) and xhigh (rank 5) for requested high (rank 4) -> lower ('medium')
    const mappedTie = createInMemoryThoughtLevelAcpProcess({
      advertiseThoughtLevel: true,
      thoughtLevelOptions: customOptions,
    })
    const harnessTie = new AcpHarness({ processFactory: async () => mappedTie.process })
    await harnessTie.start(
      { conversationId: newId(), text: 'Tie goes lower', effort: 'high' },
      () => undefined,
    )
    expect(mappedTie.setConfigCalls).toEqual([]) // already at 'medium'
    expect(harnessTie.info.effort).toBe('high')
    expect(harnessTie.info.appliedEffort).toBe('medium')

    // 3. Agent rejecting thought_level set_config_option still completes turn cleanly
    const rejecting = createInMemoryThoughtLevelAcpProcess({
      advertiseThoughtLevel: true,
      rejectSetConfigOption: true,
    })
    const harness2 = new AcpHarness({
      processFactory: async () => rejecting.process,
    })
    const events2: StreamEvent[] = []
    await harness2.start(
      { conversationId: newId(), text: 'Fallback cleanly', effort: 'low' },
      (e) => events2.push(e),
    )
    expect(rejecting.setConfigCalls).toEqual([{ configId: 'thought_level', value: 'low' }])
    expect(events2.some((e) => e.type === 'error')).toBe(false)
    expect(events2.some((e) => e.type === 'done')).toBe(true)

    // 4. Existing fake-acp-agent.mjs (no thought_level option) works with effort set
    const harness3 = new AcpHarness({
      command: `${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_AGENT_PATH)} --scenario=opencode-usage`,
    })
    const events3: StreamEvent[] = []
    await harness3.start(
      { conversationId: newId(), text: 'Still works on existing agents', effort: 'high' },
      (e) => events3.push(e),
    )
    expect(harness3.info.effort).toBe('high')
    expect(events3.some((e) => e.type === 'error')).toBe(false)
    expect(events3.some((e) => e.type === 'done')).toBe(true)
  })
})

describe('v0.5 Optional Self-Hosted TTS Proxy (/api/voice/*)', () => {
  let db: Db
  let app: FastifyInstance
  let cookie: string
  let fakeTtsServer: Server | null = null
  const savedEnv: Record<string, string | undefined> = {}
  const envKeys = [
    ALLOW_REGISTRATION_ENV,
    MOREHELM_TTS_BASE_URL_ENV,
    MOREHELM_TTS_API_KEY_ENV,
    MOREHELM_TTS_MODEL_ENV,
    MOREHELM_TTS_VOICE_ENV,
    AUTH_RATE_LIMIT_MAX_ENV,
  ]

  beforeEach(async () => {
    for (const k of envKeys) {
      savedEnv[k] = process.env[k]
      delete process.env[k]
    }
    process.env[ALLOW_REGISTRATION_ENV] = 'true'
    resetRateLimits()
    db = await createTestDb()
    app = buildApp(db)
    await app.ready()
    const user = await registerUser(app, 'voice@example.com', 'Voice User')
    cookie = user.cookie
  })

  afterEach(async () => {
    if (fakeTtsServer) {
      fakeTtsServer.closeAllConnections?.()
      await new Promise<void>((resolve) => fakeTtsServer!.close(() => resolve()))
      fakeTtsServer = null
    }
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    resetRateLimits()
    await app.close()
    await db.close()
  })

  async function startFakeTts(
    handler: (
      req: import('node:http').IncomingMessage,
      res: import('node:http').ServerResponse,
      body: string,
    ) => void,
  ): Promise<string> {
    fakeTtsServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')))
    })
    await new Promise<void>((resolve) => fakeTtsServer!.listen(0, '127.0.0.1', resolve))
    const { port } = fakeTtsServer.address() as AddressInfo
    return `http://127.0.0.1:${port}/v1`
  }

  it('requires authentication on /api/voice/capabilities and /api/voice/speak', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/voice/capabilities' })).statusCode).toBe(401)
    expect(
      (await app.inject({ method: 'POST', url: '/api/voice/speak', payload: { text: 'hi' } }))
        .statusCode,
    ).toBe(401)
  })

  it('reports unavailable and returns 503 when MOREHELM_TTS_BASE_URL is unconfigured', async () => {
    const capRes = await app.inject({
      method: 'GET',
      url: '/api/voice/capabilities',
      headers: { cookie },
    })
    expect(capRes.statusCode).toBe(200)
    expect(capRes.json() as VoiceCapabilities).toEqual({ serverTtsAvailable: false })

    const speakRes = await app.inject({
      method: 'POST',
      url: '/api/voice/speak',
      headers: { cookie },
      payload: { text: 'Hello world' },
    })
    expect(speakRes.statusCode).toBe(503)
  })

  it('validates text bounds (<= 4000 chars) and strict voice characters (<= 64 chars)', async () => {
    process.env[MOREHELM_TTS_BASE_URL_ENV] = 'http://127.0.0.1:9/v1'

    for (const badPayload of [
      {},
      { text: '' },
      { text: '   ' },
      { text: 123 },
      { text: 'a'.repeat(MAX_TTS_TEXT_LENGTH + 1) },
      { text: 'hello', voice: '' },
      { text: 'hello', voice: 'bad voice' },
      { text: 'hello', voice: '../secret' },
      { text: 'hello', voice: 'voice.mp3' },
      { text: 'hello', voice: 'v'.repeat(65) },
      { text: 'hello', voice: 42 },
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/voice/speak',
        headers: { cookie },
        payload: badPayload,
      })
      expect(res.statusCode, JSON.stringify(badPayload)).toBe(400)
    }
  })

  it('proxies valid OpenAI-compatible TTS synthesis and returns audio/* bytes', async () => {
    let seenUrl = ''
    let seenAuth = ''
    let seenPayload: Record<string, unknown> = {}
    const fakeAudio = Buffer.from('ID3-fake-mp3-audio-payload')

    const baseUrl = await startFakeTts((req, res, body) => {
      seenUrl = req.url ?? ''
      seenAuth = String(req.headers.authorization ?? '')
      seenPayload = JSON.parse(body) as Record<string, unknown>
      res.writeHead(200, { 'content-type': 'audio/mpeg; charset=binary' })
      res.end(fakeAudio)
    })
    process.env[MOREHELM_TTS_BASE_URL_ENV] = baseUrl
    process.env[MOREHELM_TTS_API_KEY_ENV] = 'sk-super-secret-tts-key'
    process.env[MOREHELM_TTS_MODEL_ENV] = 'kokoro-v1'
    process.env[MOREHELM_TTS_VOICE_ENV] = 'af_heart'

    const capRes = await app.inject({
      method: 'GET',
      url: '/api/voice/capabilities',
      headers: { cookie },
    })
    expect(capRes.statusCode).toBe(200)
    expect(capRes.json()).toEqual({ serverTtsAvailable: true, defaultVoice: 'af_heart' })
    expect(capRes.body).not.toContain('sk-super-secret-tts-key')
    expect(capRes.body).not.toContain(baseUrl)

    const speakRes = await app.inject({
      method: 'POST',
      url: '/api/voice/speak',
      headers: { cookie },
      payload: { text: '  Hello MoreHelm  ', voice: 'bf_emma-1' },
    })
    expect(speakRes.statusCode).toBe(200)
    expect(speakRes.headers['content-type']).toBe('audio/mpeg')
    expect(speakRes.headers['cache-control']).toBe('no-store')
    expect(speakRes.headers['x-content-type-options']).toBe('nosniff')
    expect(speakRes.rawPayload.equals(fakeAudio)).toBe(true)
    expect(seenUrl).toBe('/v1/audio/speech')
    expect(seenAuth).toBe('Bearer sk-super-secret-tts-key')
    expect(seenPayload).toEqual({
      model: 'kokoro-v1',
      input: 'Hello MoreHelm',
      voice: 'bf_emma-1',
      response_format: 'mp3',
    })
  })

  it('rejects non-audio content-type, oversized responses (> 10 MiB), and never leaks API keys or raw errors', async () => {
    const secretKey = 'sk-never-leak-this-tts-secret-999'

    // 1. Non-audio content-type rejected with 502
    const htmlBase = await startFakeTts((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<html><body>not audio</body></html>')
    })
    process.env[MOREHELM_TTS_BASE_URL_ENV] = htmlBase
    process.env[MOREHELM_TTS_API_KEY_ENV] = secretKey

    const badCtRes = await app.inject({
      method: 'POST',
      url: '/api/voice/speak',
      headers: { cookie },
      payload: { text: 'test html' },
    })
    expect(badCtRes.statusCode).toBe(502)
    expect(badCtRes.body).not.toContain('not audio')
    expect(badCtRes.body).not.toContain(secretKey)

    await new Promise<void>((r) => fakeTtsServer!.close(() => r()))
    fakeTtsServer = null

    // 2. Upstream 500 echoing secret/stack never leaks secret or raw trace
    const errBase = await startFakeTts((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: `internal crash with ${secretKey} at /var/private` }))
    })
    process.env[MOREHELM_TTS_BASE_URL_ENV] = errBase

    const errRes = await app.inject({
      method: 'POST',
      url: '/api/voice/speak',
      headers: { cookie },
      payload: { text: 'test error' },
    })
    expect(errRes.statusCode).toBe(502)
    expect(errRes.body).not.toContain(secretKey)
    expect(errRes.body).not.toContain('/var/private')

    await new Promise<void>((r) => fakeTtsServer!.close(() => r()))
    fakeTtsServer = null

    // 3. Oversized Content-Length (> 10 MiB) rejected with 502
    const hugeBase = await startFakeTts((_req, res) => {
      res.writeHead(200, {
        'content-type': 'audio/mpeg',
        'content-length': String(MAX_TTS_AUDIO_BYTES + 1024),
      })
      res.end()
    })
    process.env[MOREHELM_TTS_BASE_URL_ENV] = hugeBase

    const hugeRes = await app.inject({
      method: 'POST',
      url: '/api/voice/speak',
      headers: { cookie },
      payload: { text: 'test too large' },
    })
    expect(hugeRes.statusCode).toBe(502)
    expect(hugeRes.json().error).toMatch(/maximum audio size/i)

    await new Promise<void>((r) => fakeTtsServer!.close(() => r()))
    fakeTtsServer = null

    // 4. Oversized chunked stream (no Content-Length) cut off past 10 MiB with 502
    const chunkedHugeBase = await startFakeTts((_req, res) => {
      res.writeHead(200, { 'content-type': 'audio/mpeg' })
      const chunk = Buffer.alloc(512 * 1024, 0xaa)
      for (let i = 0; i < 22; i += 1) {
        if (res.destroyed) break
        res.write(chunk)
      }
      res.end()
    })
    process.env[MOREHELM_TTS_BASE_URL_ENV] = chunkedHugeBase

    const chunkedHugeRes = await app.inject({
      method: 'POST',
      url: '/api/voice/speak',
      headers: { cookie },
      payload: { text: 'test chunked too large' },
    })
    expect(chunkedHugeRes.statusCode).toBe(502)
    expect(chunkedHugeRes.json().error).toMatch(/maximum audio size/i)
  })

  it('blocks cloud metadata SSRF, DNS rebinding to IMDS, and 3xx redirects', async () => {
    // Cloud IMDS IP literal -> capabilities false & speak 502
    expect(
      await getVoiceCapabilities({ MOREHELM_TTS_BASE_URL: 'http://169.254.169.254/latest' }),
    ).toEqual({ serverTtsAvailable: false })
    await expect(
      synthesizeSpeechServer(
        { text: 'hello' },
        { env: { MOREHELM_TTS_BASE_URL: 'http://169.254.169.254/latest' } },
      ),
    ).rejects.toMatchObject({ statusCode: 502 })

    // Cloud IMDS hostname
    expect(
      await getVoiceCapabilities({ MOREHELM_TTS_BASE_URL: 'http://metadata.google.internal/v1' }),
    ).toEqual({ serverTtsAvailable: false })

    // DNS rebinding to IMDS
    await expect(
      synthesizeSpeechServer(
        { text: 'hello' },
        {
          env: { MOREHELM_TTS_BASE_URL: 'http://tts.internal.example/v1' },
          lookup: async () => [{ address: '169.254.169.254', family: 4 }],
        },
      ),
    ).rejects.toMatchObject({ statusCode: 502 })

    // 3xx redirect refused
    const redirectBase = await startFakeTts((_req, res) => {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' })
      res.end()
    })
    process.env[MOREHELM_TTS_BASE_URL_ENV] = redirectBase
    const redirRes = await app.inject({
      method: 'POST',
      url: '/api/voice/speak',
      headers: { cookie },
      payload: { text: 'redirect check' },
    })
    expect(redirRes.statusCode).toBe(502)
    expect(redirRes.body).not.toContain('169.254.169.254')
  })

  it('enforces per-user rate limiting on POST /api/voice/speak', async () => {
    const baseUrl = await startFakeTts((_req, res) => {
      res.writeHead(200, { 'content-type': 'audio/mpeg' })
      res.end(Buffer.from('audio'))
    })
    process.env[MOREHELM_TTS_BASE_URL_ENV] = baseUrl
    process.env[AUTH_RATE_LIMIT_MAX_ENV] = '2'
    resetRateLimits()

    for (let i = 0; i < 2; i += 1) {
      const ok = await app.inject({
        method: 'POST',
        url: '/api/voice/speak',
        headers: { cookie },
        payload: { text: `turn ${i}` },
      })
      expect(ok.statusCode).toBe(200)
    }
    const throttled = await app.inject({
      method: 'POST',
      url: '/api/voice/speak',
      headers: { cookie },
      payload: { text: 'over budget' },
    })
    expect(throttled.statusCode).toBe(429)
    expect(throttled.headers['retry-after']).toBeTruthy()
  })
})
