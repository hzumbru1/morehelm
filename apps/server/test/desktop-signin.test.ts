/**
 * Browser sign-in handoff for the desktop app (#162): a signed-in browser
 * mints a one-time code that only the app holding the verifier can redeem.
 */
import { createHash, randomBytes } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../src/app.js'
import { type Db } from '../src/db.js'
import { createTestDb } from './helpers/db.js'
import { resetRateLimits } from '../src/rate-limit.js'
import { ALLOW_REGISTRATION_ENV } from '../src/routes/auth.js'
import { exportBackup } from '../src/backup.js'

let db: Db
let app: FastifyInstance
let savedRegistration: string | undefined

beforeEach(async () => {
  savedRegistration = process.env[ALLOW_REGISTRATION_ENV]
  process.env[ALLOW_REGISTRATION_ENV] = 'true'
  resetRateLimits()
  db = await createTestDb()
  app = buildApp(db)
  await app.ready()
})

afterEach(async () => {
  await app.close()
  await db.close()
  if (savedRegistration === undefined) delete process.env[ALLOW_REGISTRATION_ENV]
  else process.env[ALLOW_REGISTRATION_ENV] = savedRegistration
})

type Jar = { cookie: string; csrf: string }

const jar = (res: { cookies: unknown[] }): Jar => {
  const cookies = res.cookies as { name: string; value: string }[]
  return {
    cookie: cookies.map((c) => `${c.name}=${c.value}`).join('; '),
    csrf: cookies.find((c) => c.name.includes('csrf'))?.value ?? '',
  }
}

const send = (who: Jar, url: string, payload: object = {}) =>
  app.inject({ method: 'POST', url, headers: { cookie: who.cookie, 'x-csrf-token': who.csrf }, payload })

async function browser(): Promise<Jar> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/register',
    payload: { email: 'alice@example.com', password: 'password1234', name: 'Alice', acceptLegal: true },
  })
  expect(res.statusCode).toBe(200)
  return jar(res)
}

const pkce = () => {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

async function mint(who: Jar, challenge: string): Promise<string> {
  const res = await send(who, '/api/auth/desktop/code', { challenge })
  expect(res.statusCode, res.body).toBe(200)
  return (res.json() as { code: string }).code
}

/** The app's webview: no session yet, but a CSRF pair like the login page has. */
async function webview(): Promise<Jar> {
  return jar(await app.inject({ method: 'GET', url: '/api/auth/csrf' }))
}

describe('desktop browser sign-in', () => {
  it('signs the app in once, storing only a hash of the code', async () => {
    const who = await browser()
    const { verifier, challenge } = pkce()
    const code = await mint(who, challenge)
    expect(JSON.stringify(await db.all('SELECT * FROM desktop_signin_codes'))).not.toContain(code)

    const res = await send(await webview(), '/api/auth/desktop/exchange', { code, verifier })
    expect(res.statusCode, res.body).toBe(200)
    const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: jar(res).cookie } })
    expect(me.body).toContain('alice@example.com')
    expect(JSON.stringify(await db.all('SELECT * FROM audit_events'))).not.toContain(code)

    const again = await send(await webview(), '/api/auth/desktop/exchange', { code, verifier })
    expect(again.statusCode).toBe(400)
  })

  it('needs a signed-in browser and a well-formed challenge', async () => {
    const anon = await webview()
    expect((await send(anon, '/api/auth/desktop/code', { challenge: pkce().challenge })).statusCode).toBe(401)
    const who = await browser()
    expect((await send(who, '/api/auth/desktop/code', { challenge: 'short' })).statusCode).toBe(400)
  })

  it('is useless without the verifier, and a wrong guess does not burn the code', async () => {
    const who = await browser()
    const { verifier, challenge } = pkce()
    const code = await mint(who, challenge)
    const stolen = await send(await webview(), '/api/auth/desktop/exchange', { code, verifier: pkce().verifier })
    expect(stolen.statusCode).toBe(400)
    expect((await send(await webview(), '/api/auth/desktop/exchange', { code, verifier })).statusCode).toBe(200)
  })

  it('refuses a cross-site exchange without the CSRF token', async () => {
    const who = await browser()
    const { verifier, challenge } = pkce()
    const code = await mint(who, challenge)
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/desktop/exchange',
      headers: { origin: 'https://evil.example.com' },
      payload: { code, verifier },
    })
    expect(res.statusCode).toBe(403)
  })

  it('refuses an expired code', async () => {
    const who = await browser()
    const { verifier, challenge } = pkce()
    const code = await mint(who, challenge)
    await db.run('UPDATE desktop_signin_codes SET expires_at = $1', [new Date(0).toISOString()])
    expect((await send(await webview(), '/api/auth/desktop/exchange', { code, verifier })).statusCode).toBe(400)
  })

  it('dies with the browser session that approved it', async () => {
    const who = await browser()
    const { verifier, challenge } = pkce()
    const code = await mint(who, challenge)
    expect((await send(who, '/api/auth/logout')).statusCode).toBe(200)
    expect((await send(await webview(), '/api/auth/desktop/exchange', { code, verifier })).statusCode).toBe(400)
  })

  it('never travels in a backup', async () => {
    const who = await browser()
    await mint(who, pkce().challenge)
    expect((await exportBackup(db)).tables.desktop_signin_codes ?? []).toHaveLength(0)
  })
})
