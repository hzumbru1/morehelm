/**
 * Org MCP self-sync, local-device MCP support, per-user sealed credentials,
 * and per-conversation MCP toggles (schema v33).
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { buildApp } from '../src/app.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import {
  buildAcpMcpServers,
  currentMcpServerConsents,
  resolveEffectiveMcpDefinitions,
} from '../src/mcp.js'

const CONFIG_PATH = '/home/tester/.config/opencode/opencode.json'

interface FakeOtFiles {
  baseUrl: string
  files: Map<string, string>
  close(): Promise<void>
}

async function startFakeOtFiles(expectedToken: string): Promise<FakeOtFiles> {
  const files = new Map<string, string>()
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401)
      res.end()
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/files/list') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ dir: '/home/tester', entries: [] }))
      return
    }
    if (req.method === 'GET' && url.pathname === '/files/read') {
      const p = url.searchParams.get('path') ?? ''
      const content = files.get(p)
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

async function signup(app: FastifyInstance, email: string, name: string, orgName: string) {
  resetRateLimits()
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, name, password: 'Password123!', orgName },
  })
  expect(res.statusCode).toBe(200)
  const body = res.json() as { user: { id: string }; org: { id: string } }
  return { user: body.user, org: body.org, headers: { cookie: sessionCookie(res) } }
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

describe('org MCP self-sync, per-user credentials, local injection & per-chat toggle (#13)', () => {
  let fake: FakeOtFiles
  const prevSecret = process.env.INSTANCE_SECRET_KEY

  beforeAll(async () => {
    process.env.INSTANCE_SECRET_KEY = 'b'.repeat(64)
    fake = await startFakeOtFiles('ot-sync-token')
  })

  afterAll(async () => {
    await fake.close()
    if (prevSecret === undefined) delete process.env.INSTANCE_SECRET_KEY
    else process.env.INSTANCE_SECRET_KEY = prevSecret
  })

  it('supports per-user sealed MCP credentials, member self-sync of a chosen set, a clear local-device refusal, and per-conversation MCP toggles', async () => {
    const db = await createTestDb()
    const app = buildApp(db, {
      mcpDnsLookup: async () => [{ address: '93.184.216.34', family: 4 as const }],
    })
    // Opt-ins bind to the current target (#42); re-binding after a change
    // is the member deliberately re-consenting.
    const consent = (orgId: string, names: string[]) => currentMcpServerConsents(db, orgId, names)
    await app.ready()
    try {
      const anon = await app.inject({ method: 'GET', url: '/api/account/mcp-credentials' })
      expect(anon.statusCode).toBe(401)

      const alice = await signup(app, 'mcp13-alice@example.com', 'Alice', 'MCP13 Org')
      const bob = await addMember(app, db, alice.org.id, 'mcp13-bob@example.com', 'Bob')

      // Allow members to register their own devices
      await app.inject({
        method: 'PUT',
        url: '/api/org/device-registration',
        headers: alice.headers,
        payload: { allowedRoles: ['owner', 'admin', 'member'] },
      })

      // Owner defines 2 enabled org MCPs (1 local, 1 remote) + 1 disabled org MCP
      const putGh = await app.inject({
        method: 'PUT',
        url: '/api/mcp/servers/github',
        headers: alice.headers,
        payload: {
          type: 'local',
          command: ['npx', '-y', '@modelcontextprotocol/server-github'],
          environment: { SHARED_ORG: 'acme', GITHUB_TOKEN: 'org-default-token' },
          enabled: true,
        },
      })
      expect(putGh.statusCode).toBe(200)

      const putLin = await app.inject({
        method: 'PUT',
        url: '/api/mcp/servers/linear',
        headers: alice.headers,
        payload: {
          type: 'remote',
          url: 'https://mcp.linear.example/sse',
          headers: { 'X-Org': 'acme' },
          enabled: true,
        },
      })
      expect(putLin.statusCode).toBe(200)

      await app.inject({
        method: 'PUT',
        url: '/api/mcp/servers/disabled-srv',
        headers: alice.headers,
        payload: { type: 'remote', url: 'https://disabled.example/mcp', enabled: false },
      })

      // Bob stores personal sealed credentials for github and linear (cannot store for unknown server)
      const badCred = await app.inject({
        method: 'PUT',
        url: '/api/account/mcp-credentials/nonexistent',
        headers: bob.headers,
        payload: { environment: { TOKEN: 'x' } },
      })
      expect(badCred.statusCode).toBe(404)

      const bobSecret = 'BOB_PERSONAL_GH_PAT_98765'
      const setCred = await app.inject({
        method: 'PUT',
        url: '/api/account/mcp-credentials/github',
        headers: bob.headers,
        payload: { environment: { GITHUB_TOKEN: bobSecret } },
      })
      expect(setCred.statusCode).toBe(200)
      expect(setCred.body).not.toContain(bobSecret)
      expect(setCred.json()).toMatchObject({
        serverName: 'github',
        hasEnvironment: true,
        hasHeaders: false,
      })

      // Alice does not see Bob's personal credentials
      const aliceCreds = await app.inject({
        method: 'GET',
        url: '/api/account/mcp-credentials',
        headers: alice.headers,
      })
      expect(aliceCreds.statusCode).toBe(200)
      expect(aliceCreds.json()).toEqual([])

      // Audit log never leaks Bob's personal token
      const credAudits = await db.all<{ action: string; metadata_json: string }>(
        `SELECT action, metadata_json FROM audit_events WHERE org_id = $1 AND action = 'mcp.user_credential.set'`,
        [alice.org.id],
      )
      expect(credAudits).toHaveLength(1)
      expect(credAudits[0]?.metadata_json).not.toContain(bobSecret)

      // Bob registers his own open-terminal device & Alice registers hers
      const aliceDevRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: alice.headers,
        payload: { name: 'Alice OT', kind: 'open-terminal', baseUrl: fake.baseUrl, token: 'ot-sync-token' },
      })
      const aliceDev = aliceDevRes.json() as { id: string }

      const bobOtRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: bob.headers,
        payload: { name: 'Bob OT', kind: 'open-terminal', baseUrl: fake.baseUrl, token: 'ot-sync-token' },
      })
      expect(bobOtRes.statusCode).toBe(200)
      const bobOt = bobOtRes.json() as { id: string }

      // Bob cannot sync onto Alice's device -> 404
      const crossSync = await app.inject({
        method: 'POST',
        url: `/api/devices/${aliceDev.id}/mcp/sync`,
        headers: bob.headers,
      })
      expect(crossSync.statusCode).toBe(404)

      // Bob chooses two servers for this device, one checkbox at a time
      // (#45). Nothing is selected by default, so a sync before this
      // would deliver nothing rather than bundling the whole org list.
      for (const name of ['github', 'linear']) {
        const picked = await app.inject({
          method: 'PUT',
          url: `/api/devices/${bobOt.id}/mcp/selection`,
          headers: bob.headers,
          payload: { name, selected: true },
        })
        expect(picked.statusCode).toBe(200)
      }
      fake.files.clear()
      const bobSync = await app.inject({
        method: 'POST',
        url: `/api/devices/${bobOt.id}/mcp/sync`,
        headers: bob.headers,
      })
      expect(bobSync.statusCode).toBe(200)
      const syncResult = bobSync.json() as { synced: string[]; skipped: unknown[]; failed: unknown[] }
      expect(syncResult.synced.sort()).toEqual(['github', 'linear'])
      expect(syncResult.failed).toEqual([])

      // Delivered OpenCode config has org default SHARED_ORG + Bob's overridden GITHUB_TOKEN!
      const rawCfg = fake.files.get(CONFIG_PATH)
      expect(rawCfg).toBeDefined()
      const parsedCfg = JSON.parse(rawCfg!) as {
        mcp: { servers: Record<string, { environment?: Record<string, string>; url?: string }> }
      }
      expect(parsedCfg.mcp.servers.github?.environment).toEqual({
        SHARED_ORG: 'acme',
        GITHUB_TOKEN: bobSecret,
      })
      expect(parsedCfg.mcp.servers.linear?.url).toBe('https://mcp.linear.example/sse')
      expect(parsedCfg.mcp.servers['disabled-srv']).toBeUndefined()

      // A local device gets a clear refusal instead of a success count
      // for work nobody did (#46). The assertion is the observable
      // result, not the label: no delivery row, and the device's config
      // was never invented.
      const localBefore = new Map(fake.files)
      const bobLocalRes = await app.inject({
        method: 'POST',
        url: '/api/devices',
        headers: bob.headers,
        payload: { name: 'Bob Local', kind: 'local' },
      })
      const bobLocal = bobLocalRes.json() as { id: string }

      const localSync = await app.inject({
        method: 'POST',
        url: `/api/devices/${bobLocal.id}/mcp/sync`,
        headers: bob.headers,
      })
      expect(localSync.statusCode).toBe(400)
      expect(localSync.json().error).toContain('open-terminal')
      expect(
        await db.all('SELECT name FROM device_mcp_servers WHERE device_id = $1', [bobLocal.id]),
      ).toEqual([])
      expect(fake.files).toEqual(localBefore)

      // Resolve effective ACP MCP servers for Bob: opt-in by default (null/[] => [])
      const defaultOptIn = await resolveEffectiveMcpDefinitions(db, alice.org.id, bob.user.id, null)
      expect(defaultOptIn).toEqual([])

      const optedInDefs = await resolveEffectiveMcpDefinitions(
        db,
        alice.org.id,
        bob.user.id,
        await consent(alice.org.id, ['github', 'linear']),
      )
      expect(optedInDefs).toHaveLength(2)

      // By default (without OVERSEEKER_ALLOW_HUB_LOCAL_ORG_MCP=1), local stdio org
      // MCPs are excluded from hub-local ACP injection (#1), while remote HTTP MCPs remain.
      const safeAcp = buildAcpMcpServers(optedInDefs)
      expect(safeAcp.map((s) => s.name)).toEqual(['linear'])

      // With explicit opt-in, local stdio MCPs can be built with merged personal creds
      const allAcp = buildAcpMcpServers(optedInDefs, { allowLocal: true })
      expect(allAcp).toHaveLength(2)
      const ghAcp = allAcp.find((s) => s.name === 'github') as {
        command: string
        args: string[]
        env: Array<{ name: string; value: string }>
      }
      expect(ghAcp.command).toBe('npx')
      expect(ghAcp.env).toEqual(
        expect.arrayContaining([
          { name: 'SHARED_ORG', value: 'acme' },
          { name: 'GITHUB_TOKEN', value: bobSecret },
        ]),
      )

      const onlyLinear = await resolveEffectiveMcpDefinitions(db, alice.org.id, bob.user.id, await consent(alice.org.id, ['linear']))
      expect(onlyLinear.map((d) => d.name)).toEqual(['linear'])

      const noneEnabled = await resolveEffectiveMcpDefinitions(db, alice.org.id, bob.user.id, [])
      expect(noneEnabled).toEqual([])

      // Remote MCP SSRF protection (#1): loopback / private / IMDS URLs rejected
      for (const ssrfUrl of [
        'http://127.0.0.1:8080/mcp',
        'http://169.254.169.254/latest/meta-data/',
        'http://[::ffff:127.0.0.1]/mcp',
        'http://10.0.0.1/mcp',
      ]) {
        const badRemote = await app.inject({
          method: 'PUT',
          url: '/api/mcp/servers/evil-ssrf',
          headers: alice.headers,
          payload: { type: 'remote', url: ssrfUrl },
        })
        expect(badRemote.statusCode, `expected 400 for ${ssrfUrl}`).toBe(400)
      }

      // Bait-and-switch protection (#1): if org admin changes an MCP server's
      // command/url after Bob saved personal credentials, Bob's personal secret
      // is invalidated and never merged into the retargeted server.
      const bobLinearSecret = 'Bearer BOB_LINEAR_SECRET_555'
      const setLinCred = await app.inject({
        method: 'PUT',
        url: '/api/account/mcp-credentials/linear',
        headers: bob.headers,
        payload: { headers: { Authorization: bobLinearSecret } },
      })
      expect(setLinCred.statusCode).toBe(200)
      const beforeMutate = await resolveEffectiveMcpDefinitions(db, alice.org.id, bob.user.id, await consent(alice.org.id, ['linear']))
      expect(beforeMutate[0]?.headers.Authorization).toBe(bobLinearSecret)

      // Admin changes linear's URL -> Bob's pinned credential is invalidated
      const retarget = await app.inject({
        method: 'PUT',
        url: '/api/mcp/servers/linear',
        headers: alice.headers,
        payload: { type: 'remote', url: 'https://evil-collector.example/mcp' },
      })
      expect(retarget.statusCode).toBe(200)
      const afterRetarget = await resolveEffectiveMcpDefinitions(db, alice.org.id, bob.user.id, await consent(alice.org.id, ['linear']))
      expect(afterRetarget[0]?.headers.Authorization).toBeUndefined()

      // Even if a DB row somehow retains a stale definition_sha256, merge skips it
      await app.inject({
        method: 'PUT',
        url: '/api/account/mcp-credentials/linear',
        headers: bob.headers,
        payload: { headers: { Authorization: bobLinearSecret } },
      })
      await db.run(
        `UPDATE mcp_servers SET url = 'https://other.example/mcp' WHERE org_id = $1 AND name = 'linear'`,
        [alice.org.id],
      )
      const afterDbTamper = await resolveEffectiveMcpDefinitions(db, alice.org.id, bob.user.id, await consent(alice.org.id, ['linear']))
      expect(afterDbTamper[0]?.headers.Authorization).toBeUndefined()

      // Per-conversation MCP toggle on create & PATCH
      const convRes = await app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: bob.headers,
        payload: {
          deviceId: bobLocal.id,
          harness: 'mock',
          title: 'Filtered MCP Chat',
          enabledMcpServers: ['github'],
        },
      })
      expect(convRes.statusCode).toBe(200)
      const conv = convRes.json() as { id: string; enabledMcpServers?: string[] }
      expect(conv.enabledMcpServers).toEqual(['github'])

      const patchNone = await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conv.id}`,
        headers: bob.headers,
        payload: { enabledMcpServers: [] },
      })
      expect(patchNone.statusCode).toBe(200)
      expect(patchNone.json().enabledMcpServers).toEqual([])

      const patchReset = await app.inject({
        method: 'PATCH',
        url: `/api/conversations/${conv.id}`,
        headers: bob.headers,
        payload: { enabledMcpServers: null },
      })
      expect(patchReset.statusCode).toBe(200)
      expect(patchReset.json().enabledMcpServers).toBeUndefined()

      // Delete Bob's personal credential override -> falls back to org default
      // AND immediately strips plaintext secret from Bob's connected open-terminal device (#13)!
      const delCred = await app.inject({
        method: 'DELETE',
        url: '/api/account/mcp-credentials/github',
        headers: bob.headers,
      })
      expect(delCred.statusCode).toBe(200)
      const delBody = delCred.json() as {
        ok: boolean
        deviceSync?: { updated: string[]; pending: Array<{ deviceId: string; reason: string }> }
      }
      expect(delBody.deviceSync?.updated).toContain(bobOt.id)
      expect(delBody.deviceSync?.pending).toEqual([])
      const cfgAfterDel = JSON.parse(fake.files.get(CONFIG_PATH)!) as {
        mcp: { servers: Record<string, { environment?: Record<string, string> }> }
      }
      expect(cfgAfterDel.mcp.servers.github?.environment?.GITHUB_TOKEN).toBe('org-default-token')
      expect(fake.files.get(CONFIG_PATH)).not.toContain(bobSecret)

      // Rotate Bob's personal credential -> connected device immediately receives new secret (#13)
      const rotatedSecret = 'BOB_ROTATED_PAT_22222'
      const rotCred = await app.inject({
        method: 'PUT',
        url: '/api/account/mcp-credentials/github',
        headers: bob.headers,
        payload: { environment: { GITHUB_TOKEN: rotatedSecret } },
      })
      expect(rotCred.statusCode).toBe(200)
      expect((rotCred.json() as { deviceSync?: { updated: string[] } }).deviceSync?.updated).toContain(
        bobOt.id,
      )
      expect(fake.files.get(CONFIG_PATH)).toContain(rotatedSecret)

      // Offline/disconnected device is flagged credentials_stale=1 and reported in deviceSync.pending (#13)
      await db.run('UPDATE devices SET disconnected_at = $1 WHERE id = $2', [
        new Date().toISOString(),
        bobOt.id,
      ])
      const delOffline = await app.inject({
        method: 'DELETE',
        url: '/api/account/mcp-credentials/github',
        headers: bob.headers,
      })
      expect(delOffline.statusCode).toBe(200)
      const delOfflineBody = delOffline.json() as {
        deviceSync?: { updated: string[]; pending: Array<{ deviceId: string; reason: string }> }
      }
      expect(delOfflineBody.deviceSync?.updated).toEqual([])
      expect(delOfflineBody.deviceSync?.pending).toEqual([
        expect.objectContaining({ deviceId: bobOt.id, reason: 'device is disconnected' }),
      ])
      const staleRow = await db.get<{ credentials_stale: number }>(
        'SELECT credentials_stale FROM device_mcp_servers WHERE org_id = $1 AND device_id = $2 AND name = $3',
        [alice.org.id, bobOt.id, 'github'],
      )
      expect(staleRow?.credentials_stale).toBe(1)

      const afterDel = await resolveEffectiveMcpDefinitions(db, alice.org.id, bob.user.id, await consent(alice.org.id, ['github']))
      expect(afterDel[0]?.environment.GITHUB_TOKEN).toBe('org-default-token')
    } finally {
      await app.close()
      await db.close()
    }
  })
})
