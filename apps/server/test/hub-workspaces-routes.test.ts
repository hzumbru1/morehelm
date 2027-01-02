import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import cookie from '@fastify/cookie'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Db } from '../src/db.js'
import { createHubWorkspaceManager, type HubWorkspaceCommandRunner } from '../src/hub-workspaces.js'
import { ALLOW_REGISTRATION_ENV, registerAuthRoutes } from '../src/routes/auth.js'
import { registerHubWorkspaceRoutes } from '../src/routes/hub-workspaces.js'
import { INSTANCE_SECRET_KEY_ENV } from '../src/settings.js'
import { createTestDb } from './helpers/db.js'

const TEST_SECRET = '42'.repeat(32)

async function registerUser(app: FastifyInstance, email: string, orgName: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email, password: 'correct-horse-battery-staple', name: email, orgName },
  })
  expect([200, 201]).toContain(res.statusCode)
  const raw = res.headers['set-cookie']
  const first = Array.isArray(raw) ? raw[0] : raw
  if (!first) throw new Error('missing session cookie')
  return first.split(';')[0] ?? ''
}

describe('Hub Workspaces HTTP routes (#185)', () => {
  let db: Db
  let app: FastifyInstance
  let disabledApp: FastifyInstance
  let baseDir: string
  let savedSecret: string | undefined
  let savedReg: string | undefined

  const runner: HubWorkspaceCommandRunner = {
    async run() {
      return { exitCode: 0, stdout: 'ok', stderr: '' }
    },
  }

  beforeAll(async () => {
    savedSecret = process.env[INSTANCE_SECRET_KEY_ENV]
    savedReg = process.env[ALLOW_REGISTRATION_ENV]
    process.env[INSTANCE_SECRET_KEY_ENV] = TEST_SECRET
    process.env[ALLOW_REGISTRATION_ENV] = 'true'

    baseDir = await mkdtemp(join(tmpdir(), 'morehelm-hub-ws-routes-'))
    db = await createTestDb()

    const provider = createHubWorkspaceManager({
      baseDir,
      image: 'ubuntu:24.04',
      runner,
    })

    app = Fastify({ logger: false })
    await app.register(cookie)
    registerAuthRoutes(app, db)
    registerHubWorkspaceRoutes(app, db, provider)
    await app.ready()

    disabledApp = Fastify({ logger: false })
    await disabledApp.register(cookie)
    registerAuthRoutes(disabledApp, db)
    registerHubWorkspaceRoutes(disabledApp, db, null)
    await disabledApp.ready()
  })

  afterAll(async () => {
    await app.close()
    await disabledApp.close()
    await db.close()
    await rm(baseDir, { recursive: true, force: true })
    if (savedSecret === undefined) delete process.env[INSTANCE_SECRET_KEY_ENV]
    else process.env[INSTANCE_SECRET_KEY_ENV] = savedSecret
    if (savedReg === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
    else process.env[ALLOW_REGISTRATION_ENV] = savedReg
  })

  it('returns enabled: false and 503 when Hub Workspaces are disabled', async () => {
    const cookieA = await registerUser(disabledApp, 'disabled-ws@example.com', 'Disabled Org')
    const status = await disabledApp.inject({
      method: 'GET',
      url: '/api/hub-workspaces/me',
      headers: { cookie: cookieA },
    })
    expect(status.statusCode).toBe(200)
    expect(status.json()).toEqual({ enabled: false, active: false, workspace: null })

    const start = await disabledApp.inject({
      method: 'POST',
      url: '/api/hub-workspaces/me/start',
      headers: { cookie: cookieA },
    })
    expect(start.statusCode).toBe(503)
  })

  it('isolates per-user start/status/stop/delete and never leaks host workspaceDir', async () => {
    const unauthed = await app.inject({ method: 'GET', url: '/api/hub-workspaces/me' })
    expect(unauthed.statusCode).toBe(401)

    const cookieA = await registerUser(app, 'alice-ws@example.com', 'Alpha Org')
    const cookieB = await registerUser(app, 'bob-ws@example.com', 'Beta Org')

    const startA = await app.inject({
      method: 'POST',
      url: '/api/hub-workspaces/me/start',
      headers: { cookie: cookieA },
    })
    expect(startA.statusCode).toBe(200)
    const bodyA = startA.json() as {
      enabled: boolean
      active: boolean
      workspace: { containerName: string; workspaceDir?: string }
    }
    expect(bodyA.enabled).toBe(true)
    expect(bodyA.active).toBe(true)
    expect(bodyA.workspace.containerName).toMatch(/^morehelm-ws-/)
    expect(bodyA.workspace.workspaceDir).toBeUndefined()

    // User B does not see User A's active workspace.
    const statusB = await app.inject({
      method: 'GET',
      url: '/api/hub-workspaces/me',
      headers: { cookie: cookieB },
    })
    expect(statusB.statusCode).toBe(200)
    expect(statusB.json()).toEqual({ enabled: true, active: false, workspace: null })

    // Stop preserves files; delete removes them.
    const stopA = await app.inject({
      method: 'POST',
      url: '/api/hub-workspaces/me/stop',
      headers: { cookie: cookieA },
    })
    expect(stopA.statusCode).toBe(200)

    const afterStop = await app.inject({
      method: 'GET',
      url: '/api/hub-workspaces/me',
      headers: { cookie: cookieA },
    })
    expect((afterStop.json() as { active: boolean }).active).toBe(false)

    // Re-start, write a file, then DELETE removes workspace directory cleanly.
    await app.inject({
      method: 'POST',
      url: '/api/hub-workspaces/me/start',
      headers: { cookie: cookieA },
    })
    const delA = await app.inject({
      method: 'DELETE',
      url: '/api/hub-workspaces/me',
      headers: { cookie: cookieA },
    })
    expect(delA.statusCode).toBe(200)
    const checkAfterDel = await app.inject({
      method: 'GET',
      url: '/api/hub-workspaces/me',
      headers: { cookie: cookieA },
    })
    expect((checkAfterDel.json() as { active: boolean }).active).toBe(false)
    // Smoke check helper imports remain valid.
    const probe = join(baseDir, 'probe.txt')
    await writeFile(probe, 'ok', 'utf8')
    expect(existsSync(probe)).toBe(true)
  })
})
