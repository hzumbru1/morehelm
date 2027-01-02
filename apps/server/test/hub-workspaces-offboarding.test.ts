/** Removing or resetting a member stops their workspace; it must not erase their files (#185). */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app.js'
import { type Db } from '../src/db.js'
import { createHubWorkspaceManager, type HubWorkspaceProvider } from '../src/hub-workspaces.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { createTestDb } from './helpers/db.js'

const runner = { run: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }) }

let db: Db
let baseDir: string
let saved: string | undefined

beforeEach(async () => {
  saved = process.env[ALLOW_REGISTRATION_ENV]
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  resetRateLimits()
  db = await createTestDb()
  baseDir = await mkdtemp(join(tmpdir(), 'morehelm-ws-off-'))
})
afterEach(async () => {
  await db.close()
  await rm(baseDir, { recursive: true, force: true })
  if (saved === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
  else process.env[ALLOW_REGISTRATION_ENV] = saved
})

describe('hub workspaces and the member lifecycle', () => {
  it('keeps a removed member’s files', async () => {
    const calls: string[] = []
    const provider = {
      listActive: () => [],
      stopUser: async () => void calls.push('stop'),
      deleteUserWorkspace: async () => void calls.push('delete'),
      stopAll: async () => undefined,
      disposeAll: async () => undefined,
    } as unknown as HubWorkspaceProvider
    const app = buildApp(db, { hubWorkspaces: provider })
    await app.ready()
    const register = async (email: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/auth/register',
        payload: { email, password: 'correct-horse-battery', name: 'A', acceptLegal: true },
      })
      const cookies = res.cookies as { name: string; value: string }[]
      return {
        cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; '),
        csrf: cookies.find((c) => c.name.includes('csrf'))?.value ?? '',
        ...(res.json() as { user: { id: string }; org: { id: string } }),
      }
    }
    const owner = await register('alice@example.com')
    const member = await register('bob@example.com')
    await db.run('INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3)', [owner.org.id, member.user.id, 'member'])

    const res = await app.inject({
      method: 'DELETE',
      url: `/api/members/${member.user.id}`,
      headers: { cookie: owner.cookie, 'x-csrf-token': owner.csrf },
    })
    expect(res.statusCode, res.body).toBe(200)
    expect(calls).toEqual(['stop'])
    await app.close()
  })

  it('can start workspaces again after they were all stopped for a restore', async () => {
    const ws = createHubWorkspaceManager({ baseDir, image: 'ubuntu:24.04', runner, sweepIntervalMs: 0 })
    await ws.ensureRunning('o', 'a')
    await ws.stopAll()
    expect(ws.listActive()).toHaveLength(0)
    await expect(ws.ensureRunning('o', 'a')).resolves.toBeTruthy()

    const app = readFileSync(new URL('../src/app.ts', import.meta.url), 'utf8')
    const restore = app.slice(app.indexOf('beforeRestore: async'), app.indexOf('afterRestore:'))
    expect(restore.match(/hubWorkspaces\?\.stopAll\(\)/g)).toHaveLength(2)
    expect(restore).not.toContain('hubWorkspaces?.disposeAll')
    await ws.disposeAll()
  })
})
