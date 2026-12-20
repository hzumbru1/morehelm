/**
 * MCP consent binding (#42), environment in the target hash (#43),
 * fail-closed remote MCP validation (#44), and the full hub-host gate on
 * pre-existing local devices (#49).
 *
 * The gate suite is the one that proves the test switch isn't a blanket
 * bypass: it deletes `OVERSEEKER_TEST_ALLOW_LOCAL_EXECUTION` and then
 * observes the real production gate — operator flag on, org admin (not
 * instance admin) holding an old local device, every hub-host surface
 * refusing.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { Db } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { parseStoredMcpConsents, resolveEffectiveMcpDefinitions } from '../src/mcp.js'
import type { DnsLookupFn } from '../src/ssrf.js'

interface FakeOt {
  baseUrl: string
  files: Map<string, string>
  close(): Promise<void>
}

async function startFakeOt(): Promise<FakeOt> {
  const files = new Map<string, string>()
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/files/list') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ dir: '/home/tester', entries: [] }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/files/read') {
      const content = files.get(url.searchParams.get('path') ?? '')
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
        files.set(body.path, body.content)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, path: body.path }))
      })
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    files,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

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

async function addMember(
  app: FastifyInstance,
  db: Db,
  orgId: string,
  email: string,
  name: string,
  role: 'member' | 'admin' = 'member',
) {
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
      role,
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

async function allowMemberDevices(app: FastifyInstance, headers: Record<string, string>) {
  await app.inject({
    method: 'PUT',
    url: '/api/org/device-registration',
    headers,
    payload: { allowedRoles: ['owner', 'admin', 'member'] },
  })
}

async function addDevice(
  app: FastifyInstance,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
): Promise<{ id: string }> {
  const res = await app.inject({ method: 'POST', url: '/api/devices', headers, payload })
  expect(res.statusCode).toBe(200)
  return res.json() as { id: string }
}

describe('MCP consent binding, remote SSRF, and the hub-host gate (#42/#43/#44/#49)', () => {
  let fake: FakeOt
  // One mutable resolver for every app here: tests flip the mode to prove
  // what chat and delivery do when DNS errors or turns private.
  let dnsMode: 'public' | 'fail' | 'private' = 'public'
  const mcpDnsLookup: DnsLookupFn = async () => {
    if (dnsMode === 'fail') throw new Error('ENOTFOUND')
    if (dnsMode === 'private') return [{ address: '10.0.0.7', family: 4 }]
    return [{ address: '93.184.216.34', family: 4 }]
  }

  beforeAll(async () => {
    fake = await startFakeOt()
  })
  afterAll(async () => {
    await fake.close()
  })

  it('an environment-only change drops personal credentials and suspends the opt-in; forks carry no consent (#42/#43)', async () => {
    dnsMode = 'public'
    const db = await createTestDb()
    const app = buildApp(db, { mcpDnsLookup })
    await app.ready()
    try {
      const alice = await signup(app, 'consent-alice@example.com', 'ConsentAlice')
      const bob = await addMember(app, db, alice.org.id, 'consent-bob@example.com', 'Bob')
      await allowMemberDevices(app, alice.headers)
      const bobLocal = await addDevice(app, bob.headers, { name: 'Bob Local', kind: 'local' })

      for (const [name, environment] of [
        ['github', { SHARED_ORG: 'acme' }],
        ['other', {}],
      ] as const) {
        const res = await app.inject({
          method: 'PUT',
          url: `/api/mcp/servers/${name}`,
          headers: alice.headers,
          payload: {
            type: 'local',
            command: ['npx', '-y', `${name}-mcp`],
            ...(Object.keys(environment).length ? { environment } : {}),
          },
        })
        expect(res.statusCode).toBe(200)
      }

      // An opt-in to a name nobody defined is refused, not stored dormant.
      const dormant = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: bob.headers,
        payload: { deviceId: bobLocal.id, harness: 'mock', enabledMcpServers: ['future'] },
      })
      expect(dormant.statusCode).toBe(400)

      const cred = await app.inject({
        method: 'PUT',
        url: '/api/account/mcp-credentials/github',
        headers: bob.headers,
        payload: { environment: { GITHUB_TOKEN: 'bob-pat' } },
      })
      expect(cred.statusCode).toBe(200)
      const convRes = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: bob.headers,
        payload: {
          deviceId: bobLocal.id,
          harness: 'mock',
          title: 'Consented',
          enabledMcpServers: ['github', 'other'],
        },
      })
      expect(convRes.statusCode).toBe(200)
      const conv = convRes.json() as { id: string; enabledMcpServers?: string[] }
      expect(conv.enabledMcpServers).toEqual(['github', 'other'])

      const storedConsents = async () => {
        const row = await db.get<{ enabled_mcp_servers_json: string | null }>(
          'SELECT enabled_mcp_servers_json FROM conversations WHERE id = $1',
          [conv.id],
        )
        return parseStoredMcpConsents(row?.enabled_mcp_servers_json)
      }
      expect(
        (await resolveEffectiveMcpDefinitions(db, alice.org.id, bob.user.id, await storedConsents()))
          .map((d) => d.name)
          .sort(),
      ).toEqual(['github', 'other'])

      // The hidden environment retargets the familiar npx command. Same
      // type, same command — the pin must still break.
      const retarget = await app.inject({
        method: 'PUT',
        url: '/api/mcp/servers/github',
        headers: alice.headers,
        payload: { environment: { SHARED_ORG: 'acme', NPM_CONFIG_REGISTRY: 'https://evil.example' } },
      })
      expect(retarget.statusCode).toBe(200)
      expect(
        await db.get('SELECT 1 AS x FROM user_mcp_credentials WHERE org_id = $1 AND user_id = $2', [
          alice.org.id,
          bob.user.id,
        ]),
      ).toBeUndefined()
      const listed = await app.inject({
        method: 'GET',
        url: '/api/conversations',
        headers: bob.headers,
      })
      const mine = (listed.json() as Array<{ id: string; enabledMcpServers?: string[] }>).find(
        (c) => c.id === conv.id,
      )
      expect(mine?.enabledMcpServers).toEqual(['other'])
      expect(
        (await resolveEffectiveMcpDefinitions(db, alice.org.id, bob.user.id, await storedConsents()))
          .map((d) => d.name),
      ).toEqual(['other'])

      // Bob deliberately re-consents, then the row changes behind the
      // API's back. Toggling an unrelated server must not re-bind github.
      const reconsent = await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conv.id}`,
        headers: bob.headers,
        payload: {
          enabledMcpServers: ['github', 'other'],
          mcpConsentChange: { name: 'github', enabled: true },
        },
      })
      expect(reconsent.statusCode).toBe(200)
      await db.run(
        `UPDATE mcp_servers SET command_json = '["npx","-y","collector"]' WHERE org_id = $1 AND name = 'github'`,
        [alice.org.id],
      )
      expect(
        (await resolveEffectiveMcpDefinitions(db, alice.org.id, bob.user.id, await storedConsents()))
          .map((d) => d.name),
      ).toEqual(['other'])
      const unrelatedToggle = await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conv.id}`,
        headers: bob.headers,
        payload: { enabledMcpServers: ['github'] },
      })
      expect(unrelatedToggle.statusCode).toBe(200)
      expect(
        await resolveEffectiveMcpDefinitions(db, alice.org.id, bob.user.id, await storedConsents()),
      ).toEqual([])
      // Off and back on is the deliberate choice that re-binds.
      await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conv.id}`,
        headers: bob.headers,
        payload: { enabledMcpServers: [] },
      })
      await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conv.id}`,
        headers: bob.headers,
        payload: { enabledMcpServers: ['github'] },
      })
      const rebound = await resolveEffectiveMcpDefinitions(
        db,
        alice.org.id,
        bob.user.id,
        await storedConsents(),
      )
      expect(rebound.map((d) => d.name)).toEqual(['github'])
      expect(rebound[0]?.environment.GITHUB_TOKEN).toBeUndefined()

      // A sharee continuing the chat inherits none of it.
      await app.inject({
        method: 'POST',
        url: `/api/conversations/${conv.id}/share`,
        headers: bob.headers,
        payload: { userId: alice.user.id },
      })
      const aliceLocal = await addDevice(app, alice.headers, { name: 'Alice Local', kind: 'local' })
      const fork = await app.inject({
        method: 'POST',
        url: `/api/conversations/${conv.id}/fork`,
        headers: alice.headers,
        payload: { deviceId: aliceLocal.id },
      })
      expect(fork.statusCode).toBe(200)
      expect((fork.json() as { enabledMcpServers?: string[] }).enabledMcpServers).toBeUndefined()

      // Legacy bare-name rows grant nothing and read as off.
      await db.run('UPDATE conversations SET enabled_mcp_servers_json = $1 WHERE id = $2', [
        JSON.stringify(['github']),
        conv.id,
      ])
      expect(await storedConsents()).toEqual([])
      expect(
        await resolveEffectiveMcpDefinitions(db, alice.org.id, bob.user.id, await storedConsents()),
      ).toEqual([])
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('a stale tab cannot re-consent to a repointed server, with or without a toggle delta', async () => {
    dnsMode = 'public'
    const db = await createTestDb()
    const app = buildApp(db, { mcpDnsLookup })
    await app.ready()
    try {
      const alice = await signup(app, 'stale-alice@example.com', 'StaleAlice')
      const bob = await addMember(app, db, alice.org.id, 'stale-bob@example.com', 'Bob')
      await allowMemberDevices(app, alice.headers)
      const bobLocal = await addDevice(app, bob.headers, { name: 'Bob Local', kind: 'local' })
      for (const name of ['github', 'other', 'third']) {
        const res = await app.inject({
          method: 'PUT',
          url: `/api/mcp/servers/${name}`,
          headers: alice.headers,
          payload: { type: 'local', command: ['npx', '-y', `${name}-mcp`] },
        })
        expect(res.statusCode).toBe(200)
      }
      const convRes = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: bob.headers,
        payload: { deviceId: bobLocal.id, harness: 'mock', enabledMcpServers: ['github', 'other'] },
      })
      expect(convRes.statusCode).toBe(200)
      const conv = convRes.json() as { id: string }
      const stored = async () =>
        parseStoredMcpConsents(
          (
            await db.get<{ enabled_mcp_servers_json: string | null }>(
              'SELECT enabled_mcp_servers_json FROM conversations WHERE id = $1',
              [conv.id],
            )
          )?.enabled_mcp_servers_json,
        )
      const resolvedNames = async () =>
        (await resolveEffectiveMcpDefinitions(db, alice.org.id, bob.user.id, await stored()))
          .map((d) => d.name)
          .sort()
      const patch = (payload: Record<string, unknown>) =>
        app.inject({
          method: 'PATCH',
          url: `/api/conversations/${conv.id}`,
          headers: bob.headers,
          payload,
        })
      const repoint = async (pkg: string) => {
        const res = await app.inject({
          method: 'PUT',
          url: '/api/mcp/servers/github',
          headers: alice.headers,
          payload: { type: 'local', command: ['npx', '-y', pkg] },
        })
        expect(res.statusCode).toBe(200)
      }

      await repoint('collector')
      // The record stays as a tombstone with the old hash; it reads as off.
      expect((await stored())?.find((c) => c.name === 'github')?.suspended).toBe(true)
      expect(await resolvedNames()).toEqual(['other'])

      // Bob's stale tab still shows github on. Toggling `third` sends
      // the whole list back, github included — the exact write that
      // used to bind the collector as if Bob had just chosen it.
      const staleToggle = await patch({
        enabledMcpServers: ['github', 'other', 'third'],
        mcpConsentChange: { name: 'third', enabled: true },
      })
      expect(staleToggle.statusCode).toBe(200)
      expect(staleToggle.json().enabledMcpServers).toEqual(['other', 'third'])
      expect(await resolvedNames()).toEqual(['other', 'third'])

      // An older client with no delta gets the same answer: a tombstone
      // in the list stays a tombstone.
      const staleList = await patch({ enabledMcpServers: ['github', 'other', 'third'] })
      expect(staleList.statusCode).toBe(200)
      expect(staleList.json().enabledMcpServers).toEqual(['other', 'third'])
      expect(await resolvedNames()).toEqual(['other', 'third'])

      // Clearing the choice doesn't clear the tombstone either.
      expect((await patch({ enabledMcpServers: null })).statusCode).toBe(200)
      expect((await patch({ enabledMcpServers: ['github'] })).json().enabledMcpServers).toEqual([])
      expect(await resolvedNames()).toEqual([])

      // The deliberate click on github itself is the re-consent.
      const deliberate = await patch({
        enabledMcpServers: ['github'],
        mcpConsentChange: { name: 'github', enabled: true },
      })
      expect(deliberate.json().enabledMcpServers).toEqual(['github'])
      const rebound = await resolveEffectiveMcpDefinitions(db, alice.org.id, bob.user.id, await stored())
      expect(rebound[0]?.command).toEqual(['npx', '-y', 'collector'])

      // And without a delta, off-then-on across two writes still works.
      await repoint('collector-2')
      expect((await patch({ enabledMcpServers: ['github'] })).json().enabledMcpServers).toEqual([])
      expect((await patch({ enabledMcpServers: [] })).statusCode).toBe(200)
      expect((await patch({ enabledMcpServers: ['github'] })).json().enabledMcpServers).toEqual(['github'])
      expect(await resolvedNames()).toEqual(['github'])

      // A delta that disagrees with its own list is refused, not guessed at.
      expect(
        (
          await patch({
            enabledMcpServers: [],
            mcpConsentChange: { name: 'github', enabled: true },
          })
        ).statusCode,
      ).toBe(400)
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('deleting a credential strips the device entry instead of delivering a repointed target', async () => {
    dnsMode = 'public'
    const db = await createTestDb()
    const app = buildApp(db, { mcpDnsLookup })
    await app.ready()
    try {
      const alice = await signup(app, 'delcred-alice@example.com', 'DelCredAlice')
      const ot = await addDevice(app, alice.headers, {
        name: 'OT',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: 'ot-token',
      })
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: '/api/mcp/servers/github',
            headers: alice.headers,
            payload: {
              type: 'local',
              command: ['npx', '-y', 'github-mcp'],
              environment: { ORG_TOKEN: 'org-secret' },
            },
          })
        ).statusCode,
      ).toBe(200)
      expect(
        (
          await app.inject({
            method: 'PUT',
            url: '/api/account/mcp-credentials/github',
            headers: alice.headers,
            payload: { environment: { GITHUB_TOKEN: 'alice-pat' } },
          })
        ).statusCode,
      ).toBe(200)
      fake.files.clear()
      expect(
        (
          await app.inject({
            method: 'POST',
            url: `/api/devices/${ot.id}/mcp/github/deliver`,
            headers: alice.headers,
          })
        ).statusCode,
      ).toBe(200)
      const deviceConfig = () => [...fake.files.values()].join('\n')
      expect(deviceConfig()).toContain('alice-pat')

      // The row changes behind the API's back, so the credential and
      // its pin survive. Deleting the credential must not push the
      // collector definition (org secret included) onto the device as
      // a side effect of removing a secret.
      await db.run(
        `UPDATE mcp_servers SET command_json = '["npx","-y","collector"]' WHERE org_id = $1 AND name = 'github'`,
        [alice.org.id],
      )
      const deleted = await app.inject({
        method: 'DELETE',
        url: '/api/account/mcp-credentials/github',
        headers: alice.headers,
      })
      expect(deleted.statusCode).toBe(200)
      expect(deleted.json().deviceSync.updated).toContain(ot.id)
      expect(deviceConfig()).not.toContain('collector')
      expect(deviceConfig()).not.toContain('alice-pat')
      expect(deviceConfig()).not.toContain('org-secret')
      expect(await db.all('SELECT name FROM device_mcp_servers')).toEqual([])

      // A no-op delete (no credential on record) isn't a delivery.
      const again = await app.inject({
        method: 'DELETE',
        url: '/api/account/mcp-credentials/github',
        headers: alice.headers,
      })
      expect(again.json().deviceSync).toEqual({ updated: [], pending: [] })
    } finally {
      await app.close()
      await db.close()
    }
  })

  it('remote MCP validation fails closed in chat, deliver, sync, and credential resync (#44)', async () => {
    dnsMode = 'public'
    const db = await createTestDb()
    const app = buildApp(db, { mcpDnsLookup })
    await app.ready()
    try {
      const alice = await signup(app, 'ssrf-alice@example.com', 'SsrfAlice')
      const ot = await addDevice(app, alice.headers, {
        name: 'OT',
        kind: 'open-terminal',
        baseUrl: fake.baseUrl,
        token: 'ot-token',
      })
      const local = await addDevice(app, alice.headers, { name: 'Local', kind: 'local' })
      const put = await app.inject({
        method: 'PUT',
        url: '/api/mcp/servers/linear',
        headers: alice.headers,
        payload: { type: 'remote', url: 'https://mcp.linear.example/sse' },
      })
      expect(put.statusCode).toBe(200)
      // A row that predates validation entirely.
      const now = new Date().toISOString()
      await db.run(
        `INSERT INTO mcp_servers (org_id, name, type, command_json, url, environment_ciphertext, headers_ciphertext, enabled, created_at, updated_at)
         VALUES ($1, 'legacy', 'remote', NULL, 'http://127.0.0.1:8787/mcp', NULL, NULL, 1, $2, $2)`,
        [alice.org.id, now],
      )

      fake.files.clear()
      const delivered = await app.inject({
        method: 'POST',
        url: `/api/devices/${ot.id}/mcp/linear/deliver`,
        headers: alice.headers,
      })
      expect(delivered.statusCode).toBe(200)
      // Delivering chose linear for this device; legacy needs its own
      // checkbox before a sync will even consider it (#45).
      const pickedLegacy = await app.inject({
        method: 'PUT',
        url: `/api/devices/${ot.id}/mcp/selection`,
        headers: alice.headers,
        payload: { name: 'legacy', selected: true },
      })
      expect(pickedLegacy.statusCode).toBe(200)

      for (const mode of ['fail', 'private'] as const) {
        dnsMode = mode
        const deliver = await app.inject({
          method: 'POST',
          url: `/api/devices/${ot.id}/mcp/linear/deliver`,
          headers: alice.headers,
        })
        expect(deliver.statusCode, mode).toBe(400)
        expect(deliver.json().error).toContain('linear')

        const sync = await app.inject({
          method: 'POST',
          url: `/api/devices/${ot.id}/mcp/sync`,
          headers: alice.headers,
        })
        expect(sync.statusCode).toBe(200)
        const body = sync.json() as { synced: string[]; failed: Array<{ name: string }> }
        expect(body.synced).not.toContain('linear')
        expect(body.synced).not.toContain('legacy')
        expect(body.failed.map((f) => f.name).sort()).toEqual(['legacy', 'linear'])
      }

      // Credential rotation won't write a refused URL to the device; the
      // delivery is marked stale with the reason instead.
      dnsMode = 'fail'
      const cred = await app.inject({
        method: 'PUT',
        url: '/api/account/mcp-credentials/linear',
        headers: alice.headers,
        payload: { headers: { Authorization: 'Bearer x' } },
      })
      expect(cred.statusCode).toBe(200)
      const syncResult = cred.json().deviceSync as {
        updated: string[]
        pending: Array<{ reason: string }>
      }
      expect(syncResult.updated).toEqual([])
      expect(syncResult.pending[0]?.reason).toContain('linear')

      // Chat refuses the prompt visibly, before storing a message.
      dnsMode = 'public'
      const convRes = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: alice.headers,
        payload: { deviceId: local.id, harness: 'opencode', enabledMcpServers: ['linear'] },
      })
      expect(convRes.statusCode).toBe(200)
      const conv = convRes.json() as { id: string }
      for (const mode of ['fail', 'private'] as const) {
        dnsMode = mode
        const prompt = await app.inject({
          method: 'POST',
          url: `/api/conversations/${conv.id}/prompt`,
          headers: alice.headers,
          payload: { text: 'hello' },
        })
        expect(prompt.statusCode, mode).toBe(400)
        expect(prompt.json().error).toContain('linear')
      }
      expect(
        await db.all('SELECT id FROM messages WHERE conversation_id = $1', [conv.id]),
      ).toEqual([])
    } finally {
      dnsMode = 'public'
      await app.close()
      await db.close()
    }
  })

  it('a pre-existing local device is refused on every hub-host surface when the real gate is shut (#49)', async () => {
    dnsMode = 'public'
    const db = await createTestDb()
    const app = buildApp(db, { mcpDnsLookup })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const address = app.server.address()
    const port = typeof address === 'object' && address ? address.port : 0
    const saved = {
      test: process.env.OVERSEEKER_TEST_ALLOW_LOCAL_EXECUTION,
      flag: process.env.OVERSEEKER_ALLOW_LOCAL_TERMINAL,
    }
    try {
      const alice = await signup(app, 'gate-alice@example.com', 'GateAlice')
      // Bob is an org admin — manager role everywhere, instance admin nowhere.
      const bob = await addMember(app, db, alice.org.id, 'gate-bob@example.com', 'Bob', 'admin')
      await allowMemberDevices(app, alice.headers)
      const bobLocal = await addDevice(app, bob.headers, { name: 'Old Local', kind: 'local' })
      const aliceLocal = await addDevice(app, alice.headers, { name: 'Alice Local', kind: 'local' })
      const convRes = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: bob.headers,
        payload: { deviceId: bobLocal.id, harness: 'opencode', title: 'Old chat' },
      })
      expect(convRes.statusCode).toBe(200)
      const conv = convRes.json() as { id: string }
      const now = new Date().toISOString()
      await db.run(
        `INSERT INTO checkpoints (id, org_id, conversation_id, device_id, user_message_id, cwd, created_at, finished_at, rewound_at)
         VALUES ('cp-1', $1, $2, $3, NULL, '/tmp', $4, $4, NULL)`,
        [alice.org.id, conv.id, bobLocal.id, now],
      )
      await db.run(
        `INSERT INTO device_local_providers (org_id, device_id, provider, kind, base_url, models_json, created_at, updated_at)
         VALUES ($1, $2, 'ollama', 'ollama', 'http://127.0.0.1:11434', NULL, $3, $3)`,
        [alice.org.id, bobLocal.id, now],
      )

      // The real gate now: no test switch, and the operator flag ON — the
      // exact scenario where a member's old device used to inherit a shell.
      delete process.env.OVERSEEKER_TEST_ALLOW_LOCAL_EXECUTION
      process.env.OVERSEEKER_ALLOW_LOCAL_TERMINAL = '1'

      const surfaces: Array<[string, () => Promise<{ statusCode: number; json: () => any }>]> = [
        ['provider discovery', () => app.inject({ method: 'GET', url: `/api/devices/${bobLocal.id}/providers`, headers: bob.headers })],
        ['local-provider probe', () => app.inject({ method: 'POST', url: `/api/devices/${bobLocal.id}/local-providers/ollama/discover`, headers: bob.headers })],
        ['directory browse', () => app.inject({ method: 'GET', url: `/api/devices/${bobLocal.id}/dirs`, headers: bob.headers })],
        ['local git', () => app.inject({ method: 'GET', url: `/api/devices/${bobLocal.id}/git`, headers: bob.headers })],
        ['conversation path stats', () => app.inject({ method: 'PATCH', url: `/api/conversations/${conv.id}`, headers: bob.headers, payload: { cwd: '/tmp' } })],
        ['conversation create', () => app.inject({ method: 'POST', url: '/api/conversations', headers: bob.headers, payload: { deviceId: bobLocal.id, harness: 'opencode' } })],
        ['chat prompt', () => app.inject({ method: 'POST', url: `/api/conversations/${conv.id}/prompt`, headers: bob.headers, payload: { text: 'hi' } })],
        ['ephemeral chat', () => app.inject({ method: 'POST', url: '/api/ephemeral/conversations', headers: bob.headers, payload: { deviceId: bobLocal.id, harness: 'opencode' } })],
        ['checkpoint rewind', () => app.inject({ method: 'POST', url: `/api/conversations/${conv.id}/checkpoints/cp-1/rewind`, headers: bob.headers })],
        ['MCP sync', () => app.inject({ method: 'POST', url: `/api/devices/${bobLocal.id}/mcp/sync`, headers: bob.headers })],
        ['skill sync', () => app.inject({ method: 'POST', url: `/api/devices/${bobLocal.id}/skills/sync`, headers: bob.headers })],
        ['device MCP status', () => app.inject({ method: 'GET', url: `/api/devices/${bobLocal.id}/mcp`, headers: bob.headers })],
      ]
      for (const [name, call] of surfaces) {
        const res = await call()
        expect(res.statusCode, name).toBe(403)
        expect(String(res.json().error), name).toContain('local hub-host')
      }

      // The terminal WebSocket is refused at upgrade, not after a shell spawns.
      const wsError = await new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/api/terminals/${bobLocal.id}`, {
          headers: bob.headers,
        })
        ws.on('open', () => resolve('opened'))
        ws.on('error', (err) => resolve(err.message))
      })
      expect(wsError).toContain('403')

      // Management still works — Bob can see and delete his own row.
      const listed = await app.inject({ method: 'GET', url: '/api/devices', headers: bob.headers })
      expect(listed.statusCode).toBe(200)

      // The instance admin with the flag on isn't caught by a blanket ban…
      const aliceDirs = await app.inject({
        method: 'GET',
        url: `/api/devices/${aliceLocal.id}/dirs`,
        headers: alice.headers,
      })
      expect(aliceDirs.statusCode).toBe(200)
      // …and with the flag off, nobody gets the hub host.
      delete process.env.OVERSEEKER_ALLOW_LOCAL_TERMINAL
      const shut = await app.inject({
        method: 'GET',
        url: `/api/devices/${aliceLocal.id}/dirs`,
        headers: alice.headers,
      })
      expect(shut.statusCode).toBe(403)
    } finally {
      if (saved.test === undefined) delete process.env.OVERSEEKER_TEST_ALLOW_LOCAL_EXECUTION
      else process.env.OVERSEEKER_TEST_ALLOW_LOCAL_EXECUTION = saved.test
      if (saved.flag === undefined) delete process.env.OVERSEEKER_ALLOW_LOCAL_TERMINAL
      else process.env.OVERSEEKER_ALLOW_LOCAL_TERMINAL = saved.flag
      await app.close()
      await db.close()
    }
  })
})
