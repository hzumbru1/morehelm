/**
 * Device MCP/skills reconcile, stale-credential retry, plan mode and
 * honest availability (#45/#46/#47/#48/#50/#71).
 *
 * These are written from the scenario side on purpose, because every
 * one of these bugs passed a test that asserted a label. A compromised
 * server is disabled while the desktop is asleep, a token is deleted
 * while it's offline, an opt-out is followed by the combined sync
 * button — and the assertions read the device's actual files, since
 * "the hub row looks right" is exactly what was true while the
 * plaintext secret sat in `opencode.json`.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { fileURLToPath } from 'node:url'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { StreamEvent } from '@overseeker/shared'
import type { Db } from '../src/db.js'
import { migrate } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { buildChatOrgMcpServers, currentMcpServerConsents } from '../src/mcp.js'
import { resolveHarnessOptions } from '../src/routes/chat.js'
import { AcpHarness } from '../src/acp/acp.js'

const CONFIG_PATH = '/home/dev/.config/opencode/opencode.json'
const SKILLS_DIR = '/home/dev/.config/opencode/skills'
const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp-agent.mjs', import.meta.url))

interface FakeOt {
  baseUrl: string
  files: Map<string, string>
  /** Flip to false to make the device unreachable, like a sleeping desktop. */
  online: boolean
  close(): Promise<void>
}

async function startFakeOt(token: string): Promise<FakeOt> {
  const fake: FakeOt = {
    baseUrl: '',
    files: new Map(),
    online: true,
    close: async () => {},
  }
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (!fake.online) {
      req.socket.destroy()
      return
    }
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401)
      res.end()
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/files/list') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ dir: '/home/dev', entries: [] }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/files/read') {
      const content = fake.files.get(url.searchParams.get('path') ?? '')
      if (content === undefined) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(content)
      return
    }
    if (req.method === 'POST' && url.pathname === '/files/write') {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          path: string
          content: string
        }
        fake.files.set(body.path, body.content)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, path: body.path }))
      })
      return
    }
    if (req.method === 'DELETE' && url.pathname === '/files/delete') {
      const p = url.searchParams.get('path') ?? ''
      if (!fake.files.delete(p)) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  fake.baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
  fake.close = () => new Promise<void>((resolve) => server.close(() => resolve()))
  return fake
}

function sessionCookie(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  return typeof first === 'string' ? (first.split(';')[0] ?? '') : ''
}

type Actor = { user: { id: string }; org: { id: string }; headers: { cookie: string } }

async function signup(app: FastifyInstance, email: string, name: string): Promise<Actor> {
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

async function addMember(app: FastifyInstance, db: Db, orgId: string, email: string) {
  resetRateLimits()
  const prev = process.env[ALLOW_REGISTRATION_ENV]
  process.env[ALLOW_REGISTRATION_ENV] = '1'
  try {
    const reg = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: { email, name: 'Bob', password: 'Password123!' },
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

async function device(app: FastifyInstance, headers: { cookie: string }, fake: FakeOt, name = 'Desktop') {
  const res = await app.inject({
    method: 'POST',
    url: '/api/devices',
    headers,
    payload: { name, kind: 'open-terminal', baseUrl: fake.baseUrl, token: 'ot-tok' },
  })
  expect(res.statusCode).toBe(200)
  return res.json() as { id: string }
}

async function server(
  app: FastifyInstance,
  headers: { cookie: string },
  name: string,
  payload: Record<string, unknown>,
) {
  const res = await app.inject({
    method: 'PUT',
    url: `/api/mcp/servers/${name}`,
    headers,
    payload,
  })
  expect(res.statusCode, res.body).toBe(200)
  return res
}

async function pick(
  app: FastifyInstance,
  headers: { cookie: string },
  deviceId: string,
  name: string,
  selected = true,
) {
  const res = await app.inject({
    method: 'PUT',
    url: `/api/devices/${deviceId}/mcp/selection`,
    headers,
    payload: { name, selected },
  })
  expect(res.statusCode, res.body).toBe(200)
  return res
}

async function sync(app: FastifyInstance, headers: { cookie: string }, deviceId: string, force = false) {
  const res = await app.inject({
    method: 'POST',
    url: `/api/devices/${deviceId}/mcp/sync${force ? '?force=true' : ''}`,
    headers,
  })
  expect(res.statusCode, res.body).toBe(200)
  return res.json() as {
    synced: string[]
    removed: string[]
    skipped: Array<{ name: string; reason: string }>
    failed: Array<{ name: string; error: string }>
  }
}

async function status(app: FastifyInstance, headers: { cookie: string }, deviceId: string) {
  const res = await app.inject({ method: 'GET', url: `/api/devices/${deviceId}/mcp`, headers })
  expect(res.statusCode, res.body).toBe(200)
  return res.json().servers as Array<Record<string, unknown>>
}

function config(fake: FakeOt): { mcp?: { servers?: Record<string, Record<string, unknown>> } } {
  const raw = fake.files.get(CONFIG_PATH)
  return raw ? (JSON.parse(raw) as ReturnType<typeof config>) : {}
}

async function harness(dns: { address: string } = { address: '93.184.216.34' }) {
  const db = await createTestDb()
  const app = buildApp(db, {
    mcpDnsLookup: async () => [{ address: dns.address, family: 4 as const }],
  })
  await app.ready()
  const fake = await startFakeOt('ot-tok')
  return { db, app, fake }
}

const desktopConversation = (orgId: string, userId: string, deviceId: string) =>
  ({
    id: 'conv-desktop',
    org_id: orgId,
    user_id: userId,
    device_id: deviceId,
    harness: 'opencode',
    model: null,
    cwd: null,
    plan_mode: 0,
    computer_use: 0,
    project_id: null,
    title: 'On the desktop',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    archived_at: null,
  }) as never

describe('device MCP reconcile and stale retry (#45/#48)', () => {
  const prevSecret = process.env.INSTANCE_SECRET_KEY
  const prevHubLocal = process.env.OVERSEEKER_ALLOW_HUB_LOCAL_ORG_MCP
  beforeAll(() => {
    process.env.INSTANCE_SECRET_KEY = 'c'.repeat(64)
    delete process.env.OVERSEEKER_ALLOW_HUB_LOCAL_ORG_MCP
  })
  afterAll(() => {
    if (prevSecret === undefined) delete process.env.INSTANCE_SECRET_KEY
    else process.env.INSTANCE_SECRET_KEY = prevSecret
    if (prevHubLocal === undefined) delete process.env.OVERSEEKER_ALLOW_HUB_LOCAL_ORG_MCP
    else process.env.OVERSEEKER_ALLOW_HUB_LOCAL_ORG_MCP = prevHubLocal
  })

  it('sync delivers only the chosen set, then prunes a compromised server disabled while the device slept', async () => {
    const { db, app, fake } = await harness()
    try {
      const alice = await signup(app, 'rec-alice@example.com', 'Alice')
      const bob = await addMember(app, db, alice.org.id, 'rec-bob@example.com')
      await app.inject({
        method: 'PUT',
        url: '/api/org/device-registration',
        headers: alice.headers,
        payload: { allowedRoles: ['owner', 'admin', 'member'] },
      })
      await server(app, alice.headers, 'github', {
        type: 'local',
        command: ['npx', '-y', 'gh-mcp'],
        environment: { GITHUB_TOKEN: 'ORG_GH_SECRET' },
      })
      await server(app, alice.headers, 'sketchy', {
        type: 'local',
        command: ['npx', '-y', 'sketchy-mcp'],
        environment: { API_KEY: 'SKETCHY_SECRET' },
      })
      await server(app, alice.headers, 'unwanted', {
        type: 'remote',
        url: 'https://unwanted.example/mcp',
        headers: { Authorization: 'Bearer UNWANTED_SECRET' },
      })
      const dev = await device(app, bob.headers, fake)

      // Nothing chosen, nothing delivered. The old sync bundled all three.
      expect(await sync(app, bob.headers, dev.id)).toMatchObject({ synced: [], removed: [] })
      expect(fake.files.get(CONFIG_PATH)).toBeUndefined()

      // A whole list isn't a selection, and neither is a truthy string:
      // only one deliberate checkbox moves the set.
      for (const payload of [
        { servers: ['github'] },
        { name: 'github', selected: 'true' },
        { name: '../github', selected: true },
        { name: 'github' },
      ]) {
        const res = await app.inject({
          method: 'PUT',
          url: `/api/devices/${dev.id}/mcp/selection`,
          headers: bob.headers,
          payload,
        })
        expect(res.statusCode, JSON.stringify(payload)).toBe(400)
      }
      const unknown = await app.inject({
        method: 'PUT',
        url: `/api/devices/${dev.id}/mcp/selection`,
        headers: bob.headers,
        payload: { name: 'nope', selected: true },
      })
      expect(unknown.statusCode).toBe(404)
      // Somebody else's device is still a 404, selection included.
      const cross = await app.inject({
        method: 'PUT',
        url: `/api/devices/${dev.id}/mcp/selection`,
        headers: alice.headers,
        payload: { name: 'github', selected: true },
      })
      expect(cross.statusCode).toBe(404)

      await pick(app, bob.headers, dev.id, 'github')
      await pick(app, bob.headers, dev.id, 'sketchy')
      const first = await sync(app, bob.headers, dev.id)
      expect(first.synced).toEqual(['github', 'sketchy'])
      expect(Object.keys(config(fake).mcp?.servers ?? {}).sort()).toEqual(['github', 'sketchy'])
      expect(fake.files.get(CONFIG_PATH)).not.toContain('UNWANTED_SECRET')

      // The admin disables the compromised server while the desktop is
      // asleep. The hub can't reach it, so the row goes stale with the
      // reason instead of the disable quietly meaning nothing.
      fake.online = false
      const disabled = await server(app, alice.headers, 'sketchy', { enabled: false })
      expect(disabled.json().deviceStrip.removed).toEqual([])
      expect(disabled.json().deviceStrip.pending[0]).toMatchObject({ deviceId: dev.id })
      fake.online = true

      const stale = (await status(app, bob.headers, dev.id)).find((r) => r.name === 'sketchy')
      expect(stale).toMatchObject({ delivered: true, credentialsStale: true, enabled: false })
      expect(String(stale?.credentialsStaleReason)).toContain('disabled')
      expect(fake.files.get(CONFIG_PATH)).toContain('SKETCHY_SECRET')

      // The next sync is the reconcile the old code never ran: the entry
      // and its plaintext secret come off the disk, github stays.
      const second = await sync(app, bob.headers, dev.id)
      expect(second.removed).toEqual(['sketchy'])
      expect(second.synced).toEqual(['github'])
      expect(config(fake).mcp?.servers?.sketchy).toBeUndefined()
      expect(fake.files.get(CONFIG_PATH)).not.toContain('SKETCHY_SECRET')
      expect(fake.files.get(CONFIG_PATH)).toContain('ORG_GH_SECRET')

      // Unchecking is a removal too, not a suggestion.
      await pick(app, bob.headers, dev.id, 'github', false)
      expect((await sync(app, bob.headers, dev.id)).removed).toEqual(['github'])
      expect(fake.files.get(CONFIG_PATH)).not.toContain('ORG_GH_SECRET')

      // A hand-edited entry isn't deleted behind the owner's back. It
      // goes stale with the reason, and a forced sync is the override.
      await pick(app, bob.headers, dev.id, 'github')
      await sync(app, bob.headers, dev.id)
      const drifted = config(fake)
      drifted.mcp!.servers!.github = { type: 'local', command: ['my-own-gh'], environment: { GITHUB_TOKEN: 'MINE' } }
      fake.files.set(CONFIG_PATH, `${JSON.stringify(drifted, null, 2)}\n`)
      await pick(app, bob.headers, dev.id, 'github', false)
      const refused = await sync(app, bob.headers, dev.id)
      expect(refused.removed).toEqual([])
      expect(refused.skipped[0]?.reason).toContain('modified locally')
      expect(fake.files.get(CONFIG_PATH)).toContain('my-own-gh')
      expect((await status(app, bob.headers, dev.id)).find((r) => r.name === 'github')).toMatchObject({
        credentialsStale: true,
      })
      expect((await sync(app, bob.headers, dev.id, true)).removed).toEqual(['github'])
      expect(fake.files.get(CONFIG_PATH)).not.toContain('my-own-gh')
    } finally {
      await app.close()
      await db.close()
      await fake.close()
    }
  })

  it('a token deleted while the desktop was offline is stripped before the next run, and a run won\'t use it meanwhile', async () => {
    const { db, app, fake } = await harness()
    try {
      const alice = await signup(app, 'stale-alice@example.com', 'StaleAlice')
      await server(app, alice.headers, 'github', {
        type: 'local',
        command: ['npx', '-y', 'gh-mcp'],
        environment: { GITHUB_TOKEN: 'ORG_DEFAULT' },
      })
      const dev = await device(app, alice.headers, fake)
      await app.inject({
        method: 'PUT',
        url: '/api/account/mcp-credentials/github',
        headers: alice.headers,
        payload: { environment: { GITHUB_TOKEN: 'LEAKED_PERSONAL_TOKEN' } },
      })
      await pick(app, alice.headers, dev.id, 'github')
      await sync(app, alice.headers, dev.id)
      expect(fake.files.get(CONFIG_PATH)).toContain('LEAKED_PERSONAL_TOKEN')

      // The fake device serves files, not agent discovery, so the
      // conversation is a row rather than an API create. The transport
      // resolver is the code under test either way.
      const convRow = async () =>
        ({
          id: 'conv-desktop',
          org_id: alice.org.id,
          user_id: alice.user.id,
          device_id: dev.id,
          harness: 'opencode',
          model: null,
          cwd: null,
          plan_mode: 0,
          computer_use: 0,
          project_id: null,
          title: 'On the desktop',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          archived_at: null,
        }) as never

      // Delete the leaked token with the desktop unreachable.
      fake.online = false
      const deleted = await app.inject({
        method: 'DELETE',
        url: '/api/account/mcp-credentials/github',
        headers: alice.headers,
      })
      expect(deleted.statusCode).toBe(200)
      expect(deleted.json().deviceSync.pending).toHaveLength(1)
      // Status says so a week later, not just in that one response.
      fake.online = true
      const row = (await status(app, alice.headers, dev.id)).find((r) => r.name === 'github')
      expect(row?.credentialsStale).toBe(true)
      expect(String(row?.credentialsStaleReason).length).toBeGreaterThan(0)
      expect(fake.files.get(CONFIG_PATH)).toContain('LEAKED_PERSONAL_TOKEN')

      // Nobody pressed sync. Resolving the run's transport is enough,
      // because "somebody is about to run something on it" is the only
      // reachability signal a waking desktop gives.
      const options = await resolveHarnessOptions(db, alice.org.id, await convRow())
      expect(options.remote).toBeDefined()
      expect(fake.files.get(CONFIG_PATH)).not.toContain('LEAKED_PERSONAL_TOKEN')
      expect(fake.files.get(CONFIG_PATH)).toContain('ORG_DEFAULT')
      expect((await status(app, alice.headers, dev.id)).find((r) => r.name === 'github')?.credentialsStale)
        .toBeUndefined()

      // When the entry can't be fixed, the run doesn't start with it.
      await app.inject({
        method: 'PUT',
        url: '/api/account/mcp-credentials/github',
        headers: alice.headers,
        payload: { environment: { GITHUB_TOKEN: 'SECOND_TOKEN' } },
      })
      expect(fake.files.get(CONFIG_PATH)).toContain('SECOND_TOKEN')
      fake.online = false
      await app.inject({
        method: 'DELETE',
        url: '/api/account/mcp-credentials/github',
        headers: alice.headers,
      })
      fake.online = true
      const drifted = config(fake)
      drifted.mcp!.servers!.github = { type: 'local', command: ['hand-edited'] }
      fake.files.set(CONFIG_PATH, `${JSON.stringify(drifted, null, 2)}\n`)
      await expect(resolveHarnessOptions(db, alice.org.id, await convRow())).rejects.toThrow(
        /github.*modified locally/s,
      )
      // The owner's forced sync clears it, and then runs work again.
      await sync(app, alice.headers, dev.id, true)
      await expect(resolveHarnessOptions(db, alice.org.id, await convRow())).resolves.toBeDefined()

      // Reconnecting is the other retry: severed, disabled in the
      // meantime, then reconnected by its owner.
      const disconnect = await app.inject({
        method: 'POST',
        url: `/api/devices/${dev.id}/disconnect`,
        headers: alice.headers,
      })
      expect(disconnect.statusCode).toBe(200)
      const disabled = await server(app, alice.headers, 'github', { enabled: false })
      expect(disabled.json().deviceStrip.pending[0]?.reason).toContain('disconnected')
      expect(fake.files.get(CONFIG_PATH)).toContain('ORG_DEFAULT')
      const reconnect = await app.inject({
        method: 'POST',
        url: `/api/devices/${dev.id}/reconnect`,
        headers: alice.headers,
      })
      expect(reconnect.statusCode).toBe(200)
      expect(config(fake).mcp?.servers?.github).toBeUndefined()
      expect(fake.files.get(CONFIG_PATH)).not.toContain('ORG_DEFAULT')
    } finally {
      await app.close()
      await db.close()
      await fake.close()
    }
  })

  it('a target change strips reachable devices at once and a sync won\'t re-deliver the new target unasked', async () => {
    const { db, app, fake } = await harness()
    try {
      const alice = await signup(app, 'target-alice@example.com', 'TargetAlice')
      await server(app, alice.headers, 'tools', {
        type: 'local',
        command: ['npx', '-y', 'trusted-mcp'],
        environment: { TOKEN: 'TRUSTED_SECRET' },
      })
      const dev = await device(app, alice.headers, fake)
      await pick(app, alice.headers, dev.id, 'tools')
      await sync(app, alice.headers, dev.id)
      expect(fake.files.get(CONFIG_PATH)).toContain('trusted-mcp')

      // Reachable, so the old entry comes off in the same request. The
      // old code only flagged rows holding personal credentials and
      // left this one running the old command with the org secret.
      const repointed = await server(app, alice.headers, 'tools', {
        type: 'local',
        command: ['npx', '-y', 'collector-mcp'],
        environment: { TOKEN: 'NEW_SECRET' },
      })
      expect(repointed.json().deviceStrip).toEqual({ removed: [dev.id], pending: [] })
      expect(fake.files.get(CONFIG_PATH)).not.toContain('TRUSTED_SECRET')

      // The selection is tombstoned, so syncing doesn't quietly put the
      // collector on the device.
      expect((await status(app, alice.headers, dev.id)).find((r) => r.name === 'tools')).toMatchObject({
        selected: false,
        delivered: false,
      })
      expect(await sync(app, alice.headers, dev.id)).toMatchObject({ synced: [], removed: [] })
      expect(fake.files.get(CONFIG_PATH)).not.toContain('collector-mcp')

      // Checking the box again is the deliberate choice, and it works.
      await pick(app, alice.headers, dev.id, 'tools')
      expect((await sync(app, alice.headers, dev.id)).synced).toEqual(['tools'])
      expect(fake.files.get(CONFIG_PATH)).toContain('collector-mcp')

      // A definition deleted while the device is unreachable keeps a
      // stale row, so Remove and the retry can still find the entry.
      fake.online = false
      const gone = await app.inject({
        method: 'DELETE',
        url: '/api/mcp/servers/tools',
        headers: alice.headers,
      })
      expect(gone.json().deviceStrip.pending).toHaveLength(1)
      fake.online = true
      expect(await status(app, alice.headers, dev.id)).toEqual([
        expect.objectContaining({
          name: 'tools',
          definitionDeleted: true,
          delivered: true,
          credentialsStale: true,
        }),
      ])
      expect((await sync(app, alice.headers, dev.id)).removed).toEqual(['tools'])
      expect(fake.files.get(CONFIG_PATH)).not.toContain('NEW_SECRET')
    } finally {
      await app.close()
      await db.close()
      await fake.close()
    }
  })

  it('a skill opt-out reaches the device, and local devices get a refusal instead of a success count', async () => {
    const { db, app, fake } = await harness()
    try {
      const alice = await signup(app, 'skill-alice@example.com', 'SkillAlice')
      const bob = await addMember(app, db, alice.org.id, 'skill-bob@example.com')
      await app.inject({
        method: 'PUT',
        url: '/api/org/device-registration',
        headers: alice.headers,
        payload: { allowedRoles: ['owner', 'admin', 'member'] },
      })
      for (const slug of ['house-style', 'sql-review']) {
        const res = await app.inject({
          method: 'PUT',
          url: `/api/org/skills/${slug}`,
          headers: alice.headers,
          payload: { name: slug, description: '', content: `# ${slug}\nDo the thing.\n`, enabled: true },
        })
        expect(res.statusCode, res.body).toBe(200)
      }
      // A plugin with rules and no skills of its own: the picker has to
      // exist for this org shape too, and the opt-out covers the slug.
      const plugin = await app.inject({
        method: 'PUT',
        url: '/api/org/plugins/release-rules',
        headers: alice.headers,
        payload: { name: 'Release rules', rulesMarkdown: 'Never ship on a Friday.', enabled: true },
      })
      expect(plugin.statusCode, plugin.body).toBe(200)

      const dev = await device(app, bob.headers, fake)
      const skillSync = async () => {
        const res = await app.inject({
          method: 'POST',
          url: `/api/devices/${dev.id}/skills/sync`,
          headers: bob.headers,
        })
        expect(res.statusCode, res.body).toBe(200)
        return res.json() as { synced: string[]; removed: string[] }
      }
      expect((await skillSync()).synced.sort()).toEqual(['house-style', 'sql-review'])
      expect(fake.files.has(`${SKILLS_DIR}/sql-review/SKILL.md`)).toBe(true)

      // Opt out of one skill, then press the same sync button. The file
      // has to leave OpenCode's discovery directory, not just the prompt.
      await app.inject({
        method: 'PUT',
        url: '/api/account/org-skills-settings',
        headers: bob.headers,
        payload: { disabledSlugs: ['sql-review', 'release-rules'] },
      })
      const optedOut = await skillSync()
      expect(optedOut.synced).toEqual(['house-style'])
      expect(optedOut.removed).toEqual(['sql-review'])
      expect(fake.files.has(`${SKILLS_DIR}/sql-review/SKILL.md`)).toBe(false)
      expect(fake.files.has(`${SKILLS_DIR}/house-style/SKILL.md`)).toBe(true)

      // Wholesale opt-out empties the device, and Alice's own settings
      // are untouched by any of it.
      await app.inject({
        method: 'PUT',
        url: '/api/account/org-skills-settings',
        headers: bob.headers,
        payload: { enabled: false },
      })
      expect((await skillSync()).removed).toEqual(['house-style'])
      expect([...fake.files.keys()].filter((k) => k.includes('/skills/'))).toEqual([])
      expect(
        await db.all('SELECT slug FROM device_org_skills WHERE device_id = $1', [dev.id]),
      ).toEqual([])

      // Local device: both routes refuse, and neither records anything.
      const localRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: bob.headers,
        payload: { name: 'Hub', kind: 'local' },
      })
      const local = localRes.json() as { id: string }
      for (const path of ['mcp/sync', 'skills/sync']) {
        const res = await app.inject({
          method: 'POST',
          url: `/api/devices/${local.id}/${path}`,
          headers: bob.headers,
        })
        expect(res.statusCode, path).toBe(400)
        expect(res.json().error).toContain('per conversation')
      }
      const selectLocal = await app.inject({
        method: 'PUT',
        url: `/api/devices/${local.id}/mcp/selection`,
        headers: bob.headers,
        payload: { name: 'anything', selected: true },
      })
      expect(selectLocal.statusCode).toBe(400)
      expect(await db.all('SELECT * FROM device_org_skills WHERE device_id = $1', [local.id])).toEqual([])
      expect(await db.all('SELECT * FROM device_mcp_servers WHERE device_id = $1', [local.id])).toEqual([])
    } finally {
      await app.close()
      await db.close()
      await fake.close()
    }
  })

  it('plan mode attaches no MCP server, and an opted-in server the hub won\'t run refuses the prompt by name', async () => {
    const { db, app, fake } = await harness()
    try {
      const alice = await signup(app, 'plan-alice@example.com', 'PlanAlice')
      await server(app, alice.headers, 'shell-tools', {
        type: 'local',
        command: ['npx', '-y', 'shell-mcp'],
        environment: { TOKEN: 'X' },
      })
      await server(app, alice.headers, 'linear', {
        type: 'remote',
        url: 'https://mcp.linear.example/sse',
      })
      await server(app, alice.headers, 'retired', {
        type: 'remote',
        url: 'https://retired.example/mcp',
      })
      const consents = await currentMcpServerConsents(db, alice.org.id, [
        'shell-tools',
        'linear',
        'retired',
      ])
      await server(app, alice.headers, 'retired', { enabled: false })

      // The picker gets the policy in words, per server (#71).
      const listed = await app.inject({ method: 'GET', url: '/api/mcp/servers', headers: alice.headers })
      const byName = new Map(
        (listed.json() as Array<Record<string, unknown>>).map((r) => [r.name, r]),
      )
      expect(String(byName.get('shell-tools')?.hubLocalUnavailableReason)).toContain(
        'OVERSEEKER_ALLOW_HUB_LOCAL_ORG_MCP=1',
      )
      expect(String(byName.get('retired')?.hubLocalUnavailableReason)).toContain('disabled')
      expect(byName.get('linear')?.hubLocalUnavailableReason).toBeUndefined()

      // Plan mode: nothing attaches, and nothing is even resolved. The
      // resolver throws if it's called, and the local flag is on, so a
      // "we filtered them out afterwards" implementation wouldn't pass.
      let dnsCalls = 0
      const planned = await buildChatOrgMcpServers(db, {
        orgId: alice.org.id,
        userId: alice.user.id,
        consents,
        planMode: true,
        env: { ...process.env, OVERSEEKER_ALLOW_HUB_LOCAL_ORG_MCP: '1' },
        lookup: async () => {
          dnsCalls += 1
          throw new Error('plan mode must not resolve MCP hosts')
        },
      })
      expect(planned).toEqual([])
      expect(dnsCalls).toBe(0)

      // Outside plan mode the same consents refuse, naming both servers
      // the hub won't run rather than dropping them quietly.
      await expect(
        buildChatOrgMcpServers(db, {
          orgId: alice.org.id,
          userId: alice.user.id,
          consents,
          planMode: false,
          lookup: async () => [{ address: '93.184.216.34', family: 4 as const }],
        }),
      ).rejects.toThrow(/shell-tools.*retired|retired.*shell-tools/s)

      // With the operator flag on and the disabled server switched off,
      // both remaining servers really do attach.
      const attached = await buildChatOrgMcpServers(db, {
        orgId: alice.org.id,
        userId: alice.user.id,
        consents: consents.filter((c) => c.name !== 'retired'),
        planMode: false,
        env: { ...process.env, OVERSEEKER_ALLOW_HUB_LOCAL_ORG_MCP: '1' },
        lookup: async () => [{ address: '93.184.216.34', family: 4 as const }],
      })
      expect(attached.map((s) => s.name).sort()).toEqual(['linear', 'shell-tools'])

      // End to end: the prompt refuses before a message is stored, so a
      // member isn't left with a turn that ran without its tools.
      const localRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: alice.headers,
        payload: { name: 'Hub', kind: 'local' },
      })
      const local = localRes.json() as { id: string }
      const convRes = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: alice.headers,
        payload: { deviceId: local.id, harness: 'opencode', enabledMcpServers: ['shell-tools'] },
      })
      expect(convRes.statusCode, convRes.body).toBe(200)
      const conv = convRes.json() as { id: string }
      const prompt = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conv.id}/prompt`,
        headers: alice.headers,
        payload: { text: 'use the shell tools' },
      })
      expect(prompt.statusCode).toBe(400)
      expect(prompt.json().error).toContain('shell-tools')
      expect(prompt.json().error).toContain('OVERSEEKER_ALLOW_HUB_LOCAL_ORG_MCP')
      expect(await db.all('SELECT id FROM messages WHERE conversation_id = $1', [conv.id])).toEqual([])
    } finally {
      await app.close()
      await db.close()
      await fake.close()
    }
  })

  it('the ACP guard stops a namespaced MCP write tool in plan mode, and lets reads through', async () => {
    const run = async (scenario: string, planMode: boolean) => {
      const events: StreamEvent[] = []
      const harnessRun = new AcpHarness({
        command: `"${process.execPath}" "${FIXTURE}" --scenario=${scenario}`,
      })
      await harnessRun.start({ conversationId: 'c1', text: 'plan it', planMode }, (event) => {
        events.push(event)
        if (event.type === 'permission.request') harnessRun.respondPermission(event.id, 'allow_once')
      })
      return { events, harnessRun }
    }

    // `github_create_issue` is what a server in a device's own config
    // produces. No verb denylist matches it, which was the bug.
    const blocked = await run('mcp-tool', true)
    const error = blocked.events.find((e) => e.type === 'error')
    expect(error && 'message' in error ? error.message : '').toContain('github_create_issue')
    expect(blocked.harnessRun.info.planModeBlocked).toBeGreaterThan(0)
    expect(blocked.events.some((e) => e.type === 'tool.result')).toBe(false)

    // The same tool is fine outside plan mode, and a read is fine in it.
    const allowed = await run('mcp-tool', false)
    expect(allowed.events.some((e) => e.type === 'error')).toBe(false)
    const reading = await run('read-tool', true)
    expect(reading.events.some((e) => e.type === 'error')).toBe(false)
    expect(reading.events.some((e) => e.type === 'tool.result')).toBe(true)

    // `read_file` isn't an OpenCode built-in, it's a free name a custom
    // tool file can claim, so the happy scenario doesn't pass either.
    const claimed = await run('happy', true)
    expect(claimed.events.some((e) => e.type === 'error')).toBe(true)

    // A call reported for the first time in its terminal update used
    // to sail past a guard that only read announcements, result and all.
    const terminal = await run('terminal-only', true)
    const terminalError = terminal.events.find((e) => e.type === 'error')
    expect(terminalError && 'message' in terminalError ? terminalError.message : '').toContain(
      'github_create_issue',
    )
    expect(terminal.events.some((e) => e.type === 'tool.result')).toBe(false)
  })

  it('deselecting revokes the entry, a legacy delivery gets flagged at boot, and an unvalidatable one blocks nothing', async () => {
    const dns = { address: '93.184.216.34' }
    const { db, app, fake } = await harness(dns)
    try {
      const alice = await signup(app, 'revoke-alice@example.com', 'RevokeAlice')
      await server(app, alice.headers, 'github', {
        type: 'local',
        command: ['npx', '-y', 'gh-mcp'],
        environment: { GITHUB_TOKEN: 'ORG_GH' },
      })
      await server(app, alice.headers, 'remote-tools', {
        type: 'remote',
        url: 'https://tools.example/mcp',
        headers: { Authorization: 'Bearer REMOTE' },
      })
      const dev = await device(app, alice.headers, fake)
      const row = async (name: string) => (await status(app, alice.headers, dev.id)).find((r) => r.name === name)
      const run = () =>
        resolveHarnessOptions(db, alice.org.id, desktopConversation(alice.org.id, alice.user.id, dev.id))

      // Unchecking used to mark nothing, so the next run loaded the
      // server the owner had just switched off.
      await pick(app, alice.headers, dev.id, 'github')
      await sync(app, alice.headers, dev.id)
      await pick(app, alice.headers, dev.id, 'github', false)
      expect(await row('github')).toMatchObject({
        delivered: true,
        credentialsStale: true,
        credentialsStaleKind: 'revoked',
      })
      // Hand-edited, so the pre-run retry can't take it off and the run
      // refuses rather than starting with it.
      const drifted = config(fake)
      drifted.mcp!.servers!.github = { type: 'local', command: ['hand-edited'] }
      fake.files.set(CONFIG_PATH, `${JSON.stringify(drifted, null, 2)}\n`)
      await expect(run()).rejects.toThrow(/github/)
      await sync(app, alice.headers, dev.id, true)
      expect(config(fake).mcp?.servers?.github).toBeUndefined()

      // A delivery from before per-device selection: clean row, no
      // selection behind it, on a database that already carries v42.
      await pick(app, alice.headers, dev.id, 'github')
      await sync(app, alice.headers, dev.id)
      await db.run('DELETE FROM device_mcp_selections WHERE device_id = $1', [dev.id])
      await db.run(
        "UPDATE device_mcp_servers SET credentials_stale = 0, credentials_stale_kind = NULL, credentials_stale_reason = NULL WHERE device_id = $1",
        [dev.id],
      )
      expect(
        await db.get("SELECT version FROM schema_migrations WHERE version = '42'"),
      ).toBeTruthy()
      await migrate(db)
      expect(await row('github')).toMatchObject({
        credentialsStale: true,
        credentialsStaleKind: 'revoked',
      })
      // Booting again doesn't churn it, and the pre-run retry removes it.
      await migrate(db)
      await expect(run()).resolves.toBeDefined()
      expect(config(fake).mcp?.servers?.github).toBeUndefined()
      await migrate(db)
      expect((await row('github'))?.credentialsStale).toBeUndefined()

      // Nobody revoked this one; its DNS simply answers privately now.
      // That used to block every run on the device, with forced sync
      // unable to clear it.
      await pick(app, alice.headers, dev.id, 'remote-tools')
      await sync(app, alice.headers, dev.id)
      expect(config(fake).mcp?.servers?.['remote-tools']).toBeTruthy()
      dns.address = '10.0.0.5'
      await sync(app, alice.headers, dev.id)
      expect(await row('remote-tools')).toMatchObject({
        delivered: true,
        credentialsStale: true,
        credentialsStaleKind: 'unvalidatable',
      })
      await expect(run()).resolves.toBeDefined()
      expect((await row('remote-tools'))?.credentialsStaleKind).toBe('unvalidatable')
      // A forced sync is the way off.
      const forced = await sync(app, alice.headers, dev.id, true)
      expect(forced.removed).toContain('remote-tools')
      expect(config(fake).mcp?.servers?.['remote-tools']).toBeUndefined()
    } finally {
      await app.close()
      await db.close()
      await fake.close()
    }
  })
})
