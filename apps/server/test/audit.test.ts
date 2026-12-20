/**
 * Audit log tests: events are appended by the real routes, the read endpoint is
 * owner/admin-only and org-scoped, and writeAudit stays best-effort.
 *
 * Runs on an isolated in-memory PGlite Postgres (see helpers/db.ts).
 */
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ChatMessage, Conversation, Device } from '@overseeker/shared'
import type { AuditEvent } from '../src/audit.js'
import { AUDIT_ACTIONS, clientIp, writeAudit } from '../src/audit.js'
import type { Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { MOCK_PERMISSION_ID } from '../src/acp/mock.js'
import { registerAuthRoutes } from '../src/routes/auth.js'
import { registerDeviceRoutes } from '../src/routes/devices.js'
import { registerConversationRoutes } from '../src/routes/conversations.js'
import { registerChatRoutes } from '../src/routes/chat.js'
import { registerAuditRoutes } from '../src/routes/audit.js'

interface SessionUserBody {
  user: { id: string; email: string; name: string }
  org: { id: string; name: string; slug: string }
  role: string
}

interface TestUser {
  id: string
  email: string
  orgId: string
  cookie: string
}

interface AuditListBody {
  events: AuditEvent[]
}

async function buildApp(db: Db): Promise<FastifyInstance> {
  const app = Fastify({ forceCloseConnections: true })
  await app.register(cookie)
  registerAuthRoutes(app, db)
  registerDeviceRoutes(app, db)
  registerConversationRoutes(app, db)
  registerChatRoutes(app, db)
  registerAuditRoutes(app, db)
  await app.ready()
  return app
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
    payload: { email, password: 'password12345', name },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as SessionUserBody
  return { id: body.user.id, email, orgId: body.org.id, cookie: sessionCookie(res) }
}

async function login(app: FastifyInstance, email: string, password = 'password12345'): Promise<{ status: number; cookie: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { email, password } })
  return { status: res.statusCode, cookie: sessionCookie(res) }
}

async function listAudit(
  app: FastifyInstance,
  cookieHeader: string,
  query = '',
): Promise<{ status: number; body: AuditListBody }> {
  const res = await app.inject({ method: 'GET', url: `/api/audit${query}`, headers: { cookie: cookieHeader } })
  return { status: res.statusCode, body: res.json() as AuditListBody }
}

async function addDevice(app: FastifyInstance, user: TestUser, name = 'laptop'): Promise<Device> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers: { cookie: user.cookie },
    payload: { name, kind: 'local' },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Device
}

async function createConversation(app: FastifyInstance, user: TestUser, deviceId: string): Promise<Conversation> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/conversations',
    headers: { cookie: user.cookie },
    payload: { deviceId, harness: 'mock', title: 'Audit chat' },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as Conversation
}

async function promptAndFinish(app: FastifyInstance, user: TestUser, conversationId: string): Promise<void> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/prompt`,
    headers: { cookie: user.cookie },
    payload: { text: 'hello from the audit test' },
  })
  expect(res.statusCode).toBe(202)

  // Answer the mock harness permission prompt so the run finishes and its
  // async writes (message + usage) land before the DB is closed.
  const permission = await app.inject({
    method: 'POST',
    url: `/api/conversations/${conversationId}/permissions/${MOCK_PERMISSION_ID}`,
    headers: { cookie: user.cookie },
    payload: { optionId: 'allow' },
  })
  expect(permission.statusCode).toBe(200)

  for (let attempt = 0; attempt < 100; attempt += 1) {
    const messages = await app.inject({
      method: 'GET',
      url: `/api/conversations/${conversationId}/messages`,
      headers: { cookie: user.cookie },
    })
    expect(messages.statusCode).toBe(200)
    if ((messages.json() as ChatMessage[]).some((message) => message.role === 'assistant')) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('mock harness never produced the assistant message')
}

function actions(body: AuditListBody): string[] {
  return body.events.map((event) => event.action)
}

describe('audit log', () => {
  let app: FastifyInstance
  let db: Db

  beforeEach(async () => {
    db = await createTestDb()
    app = await buildApp(db)
  })

  afterEach(async () => {
    await app.close()
    await db.close()
  })

  it('requires a session', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/audit' })
    expect(res.statusCode).toBe(401)
    expect(res.json()).toEqual({ error: 'unauthorized' })
  })

  it('records register, login, device, conversation, prompt and logout events', async () => {
    const owner = await registerUser(app, 'owner@example.com', 'Owner')
    const device = await addDevice(app, owner)
    const conversation = await createConversation(app, owner, device.id)
    await promptAndFinish(app, owner, conversation.id)

    // Re-login after logout so we still have a session to read the log.
    const second = await login(app, owner.email)
    expect(second.status).toBe(200)

    const logout = await app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: second.cookie },
    })
    expect(logout.statusCode).toBe(200)

    const third = await login(app, owner.email)
    expect(third.status).toBe(200)
    const { status, body } = await listAudit(app, third.cookie)
    expect(status).toBe(200)

    expect(actions(body)).toEqual(
      expect.arrayContaining([
        AUDIT_ACTIONS.register,
        AUDIT_ACTIONS.login,
        AUDIT_ACTIONS.logout,
        AUDIT_ACTIONS.deviceCreate,
        AUDIT_ACTIONS.conversationCreate,
        AUDIT_ACTIONS.chatPrompt,
      ]),
    )

    const deviceEvent = body.events.find((event) => event.action === AUDIT_ACTIONS.deviceCreate)
    expect(deviceEvent).toBeDefined()
    expect(deviceEvent?.orgId).toBe(owner.orgId)
    expect(deviceEvent?.actorUserId).toBe(owner.id)
    expect(deviceEvent?.actorEmail).toBe(owner.email)
    expect(deviceEvent?.actorName).toBe('Owner')
    expect(deviceEvent?.targetType).toBe('device')
    expect(deviceEvent?.targetId).toBe(device.id)
    expect(deviceEvent?.metadata).toEqual({ name: device.name, kind: 'local' })
    expect(typeof deviceEvent?.ip).toBe('string')

    const conversationEvent = body.events.find((event) => event.action === AUDIT_ACTIONS.conversationCreate)
    expect(conversationEvent?.targetType).toBe('conversation')
    expect(conversationEvent?.targetId).toBe(conversation.id)
    expect(conversationEvent?.metadata).toMatchObject({ deviceId: device.id, harness: 'mock', title: 'Audit chat' })

    const promptEvent = body.events.find((event) => event.action === AUDIT_ACTIONS.chatPrompt)
    expect(promptEvent?.targetId).toBe(conversation.id)
    expect(promptEvent?.metadata).toMatchObject({ conversationId: conversation.id, harness: 'mock' })

    const logoutEvent = body.events.find((event) => event.action === AUDIT_ACTIONS.logout)
    expect(logoutEvent?.actorUserId).toBe(owner.id)

    // Newest first.
    const timestamps = body.events.map((event) => Date.parse(event.createdAt))
    const sorted = [...timestamps].sort((a, b) => b - a)
    expect(timestamps).toEqual(sorted)

    // Every row in the response is the owner's org (scoped, no cross-tenant leak).
    expect(body.events.every((event) => event.orgId === owner.orgId)).toBe(true)
  })

  it('records failed password logins for known users', async () => {
    const owner = await registerUser(app, 'fail@example.com', 'Fail')
    const failed = await login(app, owner.email, 'wrong-password')
    expect(failed.status).toBe(401)

    const { body } = await listAudit(app, owner.cookie)
    const failedEvent = body.events.find((event) => event.action === AUDIT_ACTIONS.loginFailed)
    expect(failedEvent).toBeDefined()
    expect(failedEvent?.orgId).toBe(owner.orgId)
    expect(failedEvent?.actorUserId).toBe(owner.id)
    expect(failedEvent?.metadata).toEqual({ email: owner.email })
  })

  it('forbids members and allows admins', async () => {
    const owner = await registerUser(app, 'admin-owned@example.com', 'Boss')
    const member = await registerUser(app, 'member@example.com', 'Member')

    // Give the second account a single membership in the owner's org.
    await db.run('DELETE FROM memberships WHERE user_id = $1', [member.id])
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [
      owner.orgId,
      member.id,
      'member',
    ])

    const asMember = await listAudit(app, member.cookie)
    expect(asMember.status).toBe(403)
    expect(asMember.body).toMatchObject({ error: expect.stringContaining('owner') })

    await db.run('UPDATE memberships SET role = $1 WHERE org_id = $2 AND user_id = $3', [
      'admin',
      owner.orgId,
      member.id,
    ])
    const asAdmin = await listAudit(app, member.cookie)
    expect(asAdmin.status).toBe(200)
    expect(asAdmin.body.events.every((event) => event.orgId === owner.orgId)).toBe(true)
    // The owner registered before the member; its event is visible to the admin.
    expect(actions(asAdmin.body)).toContain(AUDIT_ACTIONS.register)
  })

  it('is org scoped: another org cannot read these events', async () => {
    const a = await registerUser(app, 'org-a@example.com', 'Alpha')
    const b = await registerUser(app, 'org-b@example.com', 'Beta')
    await addDevice(app, a, 'alpha-laptop')

    const aRows = await db.all<{ org_id: string; action: string }>(
      'SELECT org_id, action FROM audit_events WHERE org_id = $1',
      [a.orgId],
    )
    expect(aRows.length).toBeGreaterThan(0)

    const forB = await listAudit(app, b.cookie)
    expect(forB.status).toBe(200)
    expect(forB.body.events.every((event) => event.orgId === b.orgId)).toBe(true)
    expect(actions(forB.body)).not.toContain(AUDIT_ACTIONS.deviceCreate)
    expect(forB.body.events.some((event) => event.actorEmail === a.email)).toBe(false)
  })

  it('honours and clamps ?limit=', async () => {
    const owner = await registerUser(app, 'limits@example.com', 'Limits')
    await addDevice(app, owner, 'one')
    await addDevice(app, owner, 'two')

    const one = await listAudit(app, owner.cookie, '?limit=1')
    expect(one.status).toBe(200)
    expect(one.body.events).toHaveLength(1)

    const clamped = await listAudit(app, owner.cookie, '?limit=9999')
    expect(clamped.status).toBe(200)
    expect(clamped.body.events.length).toBeLessThanOrEqual(200)

    const invalid = await listAudit(app, owner.cookie, '?limit=abc')
    expect(invalid.status).toBe(200)
    expect(invalid.body.events.length).toBeGreaterThan(1)

    const negative = await listAudit(app, owner.cookie, '?limit=-5')
    expect(negative.status).toBe(400)
  })

  it('keeps writeAudit best-effort when metadata cannot be serialised', async () => {
    const owner = await registerUser(app, 'best-effort@example.com', 'Best')
    const circular: Record<string, unknown> = {}
    circular.self = circular

    await expect(
      writeAudit(db, {
        orgId: owner.orgId,
        actorUserId: owner.id,
        action: 'test.circular_metadata',
        metadata: circular,
        ip: clientIp({} as never),
      }),
    ).resolves.toBe(true)

    const row = await db.get<{ metadata_json: string | null; ip: string | null }>(
      'SELECT metadata_json, ip FROM audit_events WHERE action = $1 AND org_id = $2',
      ['test.circular_metadata', owner.orgId],
    )
    expect(row).toBeDefined()
    expect(row?.metadata_json).toBeNull()
    expect(row?.ip).toBeNull()
  })

  it('never throws when the audit insert fails', async () => {
    // A missing table/closed database must not surface to the caller.
    const broken = await createTestDb()
    await broken.exec('DROP TABLE audit_events')
    await expect(
      writeAudit(broken, { orgId: 'org', action: 'test.failure' }),
    ).resolves.toBe(false) // coalescing needs to know
    await broken.close()
  })
})
