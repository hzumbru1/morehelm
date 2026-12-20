#!/usr/bin/env node
/**
 * Browser smoke test for two surfaces the Vitest suite cannot reach:
 *
 *   1. Settings → Instance → Email in a real browser (docs/email.md):
 *      the status badge, preset fill-in (Gmail/SendGrid/Mailgun host +
 *      port + TLS), the TLS mode select, the write-only password
 *      behaviour (never repopulated, never in the API response or the
 *      DOM), and the test-email box states (invalid address handled
 *      client-side; unconfigured provider surfaces the server's 409).
 *      The save/clear happy path against a dead port lives in
 *      tests/ui-smoke.mjs; this file covers the states around it.
 *
 *   2. CSRF from the browser's seat (docs/tls-and-csrf.md): a raw
 *      in-page `fetch` POST with browser provenance but NO token is
 *      rejected 403; the same call WITH the token from
 *      `GET /api/auth/csrf` succeeds; and the SPA's own unsafe request
 *      (the Settings save, driven through the real UI) is captured over
 *      CDP carrying an `x-csrf-token` header equal to the
 *      `overseeker_csrf` cookie — proving the built client's `api.ts`
 *      fetch path attaches the token itself. The transport-level client
 *      contract is also covered in-process by
 *      apps/server/test/csrf-client.test.ts.
 *
 * Like tests/ui-smoke.mjs: boots a throwaway server (in-memory PGlite,
 * ephemeral port), drives the built SPA in headless Chrome over CDP.
 * This file is separate from ui-smoke.mjs so it can land independently
 * of changes in flight there.
 *
 * Prerequisites: `npm run build -w apps/web` and Chrome at the default
 * macOS path (override with `CHROME_BIN`).
 *
 * Usage:  node tests/email-csrf-smoke.mjs
 * Exit:   0 = every check passed, 1 = at least one check failed.
 */

import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WEB_DIST = join(REPO_ROOT, 'apps/web/dist')
const SERVER_ENTRY = join(REPO_ROOT, 'apps/server/src/index.ts')
const TSX_BIN = join(REPO_ROOT, 'node_modules/.bin/tsx')
const CHROME_BIN =
  process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

const OWNER = { email: 'qa-owner@example.com', password: 'qa-owner-password-123', name: 'QA Owner' }
const SMTP_PASSWORD = 'qa-smtp-password-123'

/* ------------------------------------------------------------------ */
/* Result tracking                                                     */
/* ------------------------------------------------------------------ */

let passes = 0
const failures = []

function check(label, ok, detail = '') {
  if (ok) {
    passes += 1
    console.log(`  ✓ ${label}`)
    return true
  }
  const message = detail ? `${label} — ${detail}` : label
  failures.push(message)
  console.log(`  ✗ ${message}`)
  return false
}

const delay = (ms) => new Promise((done) => setTimeout(done, ms))
const CDP_TIMEOUT_MS = 20_000
const API_TIMEOUT_MS = 15_000

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer()
    server.unref()
    server.on('error', fail)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => done(port))
    })
  })
}

/* ------------------------------------------------------------------ */
/* Throwaway server + JSON API client                                  */
/* ------------------------------------------------------------------ */

async function startServer() {
  const port = await freePort()
  const child = spawn(TSX_BIN, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      DATABASE_URL: ':memory:',
      WEB_DIST,
      COOKIE_SECURE: '',
      PUBLIC_URL: '',
      NODE_ENV: 'production',
      INSTANCE_SECRET_KEY: '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  child.stdout.on('data', (chunk) => {
    log += chunk.toString()
  })
  child.stderr.on('data', (chunk) => {
    log += chunk.toString()
  })
  const baseUrl = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Overseeker server exited early (${child.exitCode}):\n${log}`)
    }
    try {
      const res = await fetch(`${baseUrl}/health`)
      if (res.ok) return { baseUrl, child, port, getLog: () => log }
    } catch {
      /* not up yet */
    }
    await delay(150)
  }
  child.kill('SIGKILL')
  throw new Error(`Overseeker server did not start within 60s:\n${log}`)
}

async function api(baseUrl, method, path, { cookie, body } = {}) {
  const headers = {}
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (cookie) headers.cookie = cookie
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  const setCookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')]
        : []
  return { status: res.status, json, text, setCookies }
}

function sessionCookie(setCookies) {
  for (const header of setCookies) {
    const match = /^wb_session=([^;]*)/.exec(header)
    if (match) return `wb_session=${match[1]}`
  }
  throw new Error(`no wb_session cookie in: ${JSON.stringify(setCookies)}`)
}

/* ------------------------------------------------------------------ */
/* CDP client + page facade (trimmed from tests/ui-smoke.mjs)          */
/* ------------------------------------------------------------------ */

class CdpClient {
  constructor(url) {
    this.url = url
    this.ws = null
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Set()
    this.closed = false
  }

  connect() {
    return new Promise((done, fail) => {
      const ws = new WebSocket(this.url, { perMessageDeflate: false })
      this.ws = ws
      ws.on('open', done)
      ws.on('error', fail)
      ws.on('message', (data) => this.handleMessage(data))
      ws.on('close', () => {
        this.closed = true
        for (const { reject, method } of this.pending.values()) {
          reject(new Error(`CDP connection closed while waiting for ${method}`))
        }
        this.pending.clear()
      })
    })
  }

  handleMessage(raw) {
    let message
    try {
      message = JSON.parse(raw.toString())
    } catch {
      return
    }
    if (message.id !== undefined) {
      const entry = this.pending.get(message.id)
      if (!entry) return
      this.pending.delete(message.id)
      if (message.error) entry.reject(new Error(`${entry.method}: ${message.error.message}`))
      else entry.resolve(message.result)
      return
    }
    for (const listener of this.listeners) listener(message)
  }

  onEvent(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  send(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(new Error(`CDP closed (${method})`))
    const id = this.nextId++
    return new Promise((done, fail) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        fail(new Error(`CDP timeout after ${CDP_TIMEOUT_MS}ms: ${method}`))
      }, CDP_TIMEOUT_MS)
      const settle = (fn) => (value) => {
        clearTimeout(timer)
        fn(value)
      }
      this.pending.set(id, { resolve: settle(done), reject: settle(fail), method })
      const payload = { id, method, params }
      if (sessionId) payload.sessionId = sessionId
      this.ws.send(JSON.stringify(payload))
    })
  }

  close() {
    try {
      this.ws?.close()
    } catch {
      /* ignore */
    }
  }
}

class Page {
  constructor(client, sessionId) {
    this.client = client
    this.sessionId = sessionId
  }

  send(method, params) {
    return this.client.send(method, params, this.sessionId)
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    })
    if (result.exceptionDetails) {
      const description =
        result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text ||
        'page evaluation failed'
      throw new Error(description)
    }
    return result.result.value
  }

  async waitFor(expression, label, timeoutMs = 12_000) {
    const deadline = Date.now() + timeoutMs
    let lastError
    while (Date.now() < deadline) {
      try {
        const value = await this.evaluate(expression)
        if (value) return value
      } catch (err) {
        lastError = err
      }
      await delay(70)
    }
    throw new Error(
      `timed out waiting for ${label}${lastError ? ` (last error: ${lastError.message})` : ''}`,
    )
  }

  async hasButton(label) {
    return this.evaluate(`(() => {
      const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim()
      return [...document.querySelectorAll('button')].some((b) => norm(b.textContent) === ${JSON.stringify(label)} && !b.disabled)
    })()`)
  }

  async clickButton(label) {
    const result = await this.evaluate(`(() => {
      const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim()
      const buttons = [...document.querySelectorAll('button')]
      const target = buttons.find((b) => norm(b.textContent) === ${JSON.stringify(label)})
      if (!target) return { ok: false, reason: 'not found', saw: buttons.map((b) => norm(b.textContent)).filter(Boolean) }
      if (target.disabled) return { ok: false, reason: 'disabled' }
      target.click()
      return { ok: true }
    })()`)
    if (!result?.ok) {
      throw new Error(
        `could not click button ${JSON.stringify(label)}: ${result?.reason}${
          result?.saw ? ` (buttons: ${result.saw.join(' | ')})` : ''
        }`,
      )
    }
  }

  async setInput(selector, value) {
    const result = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el) return { ok: false, reason: 'missing' }
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set
      setter.call(el, ${JSON.stringify(value)})
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return { ok: true, value: el.value }
    })()`)
    if (!result?.ok) throw new Error(`could not set ${selector}: ${result?.reason}`)
    return result.value
  }

  async setSelect(selector, value) {
    const result = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el) return { ok: false, reason: 'missing' }
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
      setter.call(el, ${JSON.stringify(value)})
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return { ok: true, value: el.value }
    })()`)
    if (!result?.ok) throw new Error(`could not set ${selector}: ${result?.reason}`)
    return result.value
  }

  async getValue(selector) {
    return this.evaluate(`document.querySelector(${JSON.stringify(selector)})?.value ?? null`)
  }

  async bodyText() {
    return this.evaluate(`document.body.textContent`)
  }

  async setViewport(width, height) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
      screenWidth: width,
      screenHeight: height,
    })
  }

  async navigate(url) {
    await this.send('Page.navigate', { url })
    await this.waitFor(`document.readyState === 'complete'`, `load of ${url}`)
  }

  async screenshot(path) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' })
    await writeFile(path, Buffer.from(data, 'base64'))
  }
}

/* ------------------------------------------------------------------ */
/* Shared run state                                                    */
/* ------------------------------------------------------------------ */

let server
let chrome
let browser
let page
let artifactsDir
let chromeProfileDir
let keepArtifacts = false
const consoleErrors = []
const networkErrors = []
/** Every request the page made, from CDP Network.requestWillBeSent. */
const sentRequests = []

function describeRemoteObject(arg) {
  if (!arg) return 'unknown'
  if (arg.value !== undefined) return String(arg.value)
  if (arg.unserializableValue) return String(arg.unserializableValue)
  return arg.description || arg.type || 'unknown'
}

async function openPage(rootUrl) {
  const client = new CdpClient(rootUrl)
  await client.connect()
  const { targetId } = await client.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true })

  client.onEvent((message) => {
    if (!message.sessionId || message.sessionId !== sessionId) return
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      const text = message.params.args.map(describeRemoteObject).join(' ')
      consoleErrors.push(`console.error: ${text}`)
    } else if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails
      consoleErrors.push(`uncaught exception: ${details.exception?.description || details.text}`)
    } else if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
      const entry = message.params.entry
      if (entry.source === 'network') {
        const statusFromText = /status of (\d{3})/.exec(entry.text)
        const status = Number(entry.statusCode ?? statusFromText?.[1] ?? 0)
        networkErrors.push({ text: entry.text, url: entry.url || '', status })
      } else {
        consoleErrors.push(`browser log error: ${entry.text}`)
      }
    } else if (message.method === 'Network.requestWillBeSent') {
      const { request } = message.params
      sentRequests.push({ url: request.url, method: request.method, headers: request.headers ?? {} })
    }
  })

  const attached = new Page(client, sessionId)
  await attached.send('Page.enable')
  await attached.send('Runtime.enable')
  await attached.send('Log.enable')
  await attached.send('Network.enable')
  await attached.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  return { client, page: attached }
}

async function setSession(page, token) {
  const { baseUrl } = server
  const result = await page.send('Network.setCookie', {
    name: 'wb_session',
    value: token,
    url: baseUrl,
    path: '/',
    httpOnly: true,
    secure: false,
    sameSite: 'Lax',
  })
  if (!result.success) throw new Error('could not set the session cookie')
}

async function loadAs(page, token, expectedName) {
  await setSession(page, token)
  await page.navigate(server.baseUrl)
  await page.waitFor(
    `document.querySelector('.topbar .who')?.textContent.includes(${JSON.stringify(expectedName)})`,
    `signed-in shell for ${expectedName}`,
  )
  await page.waitFor(
    `document.querySelector('#workspace-sidebar') && !document.body.textContent.includes('Loading workspace')`,
    `workspace data for ${expectedName}`,
  )
}

function headerValue(headers, name) {
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === name) return value
  }
  return undefined
}

/* ------------------------------------------------------------------ */
/* Checks                                                              */
/* ------------------------------------------------------------------ */

async function checkCsrf() {
  console.log('\nCSRF (browser provenance, real page fetch + SPA request capture):')

  // A raw in-page fetch: the browser attaches Origin/Sec-Fetch-Site and
  // the session cookie automatically, but no CSRF token — the hub must
  // reject it before any handler runs.
  const noToken = await page.evaluate(`(async () => {
    const res = await fetch('/api/devices', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'csrf-no-token', kind: 'local' }),
    })
    return { status: res.status, body: await res.text() }
  })()`)
  check('browser POST without a CSRF token is rejected 403', noToken.status === 403, JSON.stringify(noToken))
  check(
    'the rejection is the CSRF error body',
    (() => {
      try {
        return JSON.parse(noToken.body)?.error === 'csrf token missing or invalid'
      } catch {
        return false
      }
    })(),
    noToken.body,
  )

  // The token endpoint issues the double-submit pair; the cookie is
  // readable from page script by design.
  const issued = await page.evaluate(`(async () => {
    const res = await fetch('/api/auth/csrf', { credentials: 'same-origin' })
    const data = await res.json()
    const cookiePair = document.cookie.split('; ').find((pair) => pair.startsWith('overseeker_csrf='))
    return { status: res.status, token: data.csrfToken, cookieToken: cookiePair?.slice('overseeker_csrf='.length) ?? null }
  })()`)
  check('GET /api/auth/csrf issues a token', issued.status === 200 && typeof issued.token === 'string')
  check('the token is bound to the readable overseeker_csrf cookie', issued.cookieToken === issued.token)

  // The same raw POST with the token header succeeds.
  const withToken = await page.evaluate(`(async () => {
    const tokenRes = await fetch('/api/auth/csrf', { credentials: 'same-origin' })
    const { csrfToken } = await tokenRes.json()
    const res = await fetch('/api/devices', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken },
      body: JSON.stringify({ name: 'csrf-with-token', kind: 'local' }),
    })
    return { status: res.status, body: await res.text() }
  })()`)
  check('browser POST with the CSRF token succeeds', withToken.status === 200, JSON.stringify(withToken))

  return issued.token
}

async function checkEmailSection(csrfToken) {
  console.log('\nSettings → Instance → Email (states around the save):')
  check('Settings button is offered to the owner', await page.hasButton('Settings'))
  await page.clickButton('Settings')
  await page.waitFor(`!!document.querySelector('section[aria-label="Settings"]')`, 'settings drawer')
  await page.waitFor(
    `[...document.querySelectorAll('section[aria-label="Settings"] [role="tab"]')].some((b) => b.textContent.trim() === 'Instance')`,
    'Instance tab',
  )
  await page.clickButton('Instance')
  await page.waitFor(`!!document.querySelector('#instance-email-preset')`, 'email section')
  check('Instance form loads with the Email section', true)
  check(
    'Email badge starts at "Email not configured"',
    (await page.bodyText()).includes('Email not configured'),
  )

  // --- test-email box: client-side validation, then the 409 state -----
  await page.setInput('#instance-email-test-to', 'not-an-email')
  await page.clickButton('Send test email')
  await page.waitFor(
    `document.body.textContent.includes('Enter an email address to send the test to.')`,
    'invalid test address message',
  )
  check('test-email box rejects an invalid address client-side', true)

  await page.setInput('#instance-email-test-to', 'qa@example.com')
  await page.clickButton('Send test email')
  await page.waitFor(
    `document.body.textContent.includes('No email provider is configured yet')`,
    'unconfigured test email message',
  )
  check('test-email with no provider surfaces the "save one first" state', true)

  // --- preset fill-in ---------------------------------------------------
  await page.setSelect('#instance-email-preset', 'gmail')
  check(
    'Gmail preset fills host/port/TLS',
    (await page.getValue('#instance-email-host')) === 'smtp.gmail.com' &&
      (await page.getValue('#instance-email-port')) === '587' &&
      (await page.getValue('#instance-email-tls')) === 'starttls',
    JSON.stringify({
      host: await page.getValue('#instance-email-host'),
      port: await page.getValue('#instance-email-port'),
      tls: await page.getValue('#instance-email-tls'),
    }),
  )
  await page.setSelect('#instance-email-preset', 'sendgrid')
  check(
    'SendGrid preset fills its host',
    (await page.getValue('#instance-email-host')) === 'smtp.sendgrid.net',
  )
  await page.setSelect('#instance-email-preset', 'mailgun')
  check(
    'Mailgun preset fills its host',
    (await page.getValue('#instance-email-host')) === 'smtp.mailgun.org',
  )
  await page.setSelect('#instance-email-preset', 'gmail')

  // --- TLS select -------------------------------------------------------
  const tlsOptions = await page.evaluate(
    `[...document.querySelectorAll('#instance-email-tls option')].map((o) => o.value)`,
  )
  check(
    'TLS select offers STARTTLS / Implicit TLS / No TLS',
    JSON.stringify(tlsOptions) === JSON.stringify(['starttls', 'implicit', 'none']),
    JSON.stringify(tlsOptions),
  )
  await page.setSelect('#instance-email-tls', 'implicit')
  check('TLS select switches to Implicit TLS', (await page.getValue('#instance-email-tls')) === 'implicit')
  await page.setSelect('#instance-email-tls', 'starttls')

  // --- write-only password + the SPA's own CSRF header ------------------
  await page.setInput('#instance-email-username', 'qa@example.com')
  await page.setInput('#instance-email-password', SMTP_PASSWORD)
  await page.setInput('#instance-email-from', 'hub@example.com')
  sentRequests.length = 0
  await page.clickButton('Save settings')
  await page.waitFor(
    `document.body.textContent.includes('Email configured (saved)')`,
    'email configured badge',
  )
  check('saving the provider flips the badge to "Email configured (saved)"', true)

  const saveRequest = sentRequests.find(
    (entry) => entry.method === 'PUT' && entry.url.includes('/api/admin/settings'),
  )
  check('the SPA save request was captured over CDP', Boolean(saveRequest))
  if (saveRequest) {
    check(
      'the SPA sent x-csrf-token on its unsafe save request',
      headerValue(saveRequest.headers, 'x-csrf-token') === csrfToken,
      `header=${headerValue(saveRequest.headers, 'x-csrf-token')} cookie-token=${csrfToken}`,
    )
  }

  check(
    'the password field is write-only: blank again after save',
    (await page.getValue('#instance-email-password')) === '',
  )
  check(
    'the form reports "A password is set" without showing it',
    (await page.bodyText()).includes('A password is set'),
  )
  check(
    'the SMTP password never appears in the DOM',
    !(await page.bodyText()).includes(SMTP_PASSWORD),
  )

  // The API view agrees: passwordSet true, and the secret is nowhere in
  // the response body.
  const settings = await api(server.baseUrl, 'GET', '/api/admin/settings', {
    cookie: ownerCookieHeader,
  })
  check('GET /api/admin/settings answers 200 for the instance admin', settings.status === 200, settings.text)
  check(
    'the settings API reports the email password as set, host saved',
    settings.json?.settings?.email?.passwordSet === true &&
      settings.json?.settings?.email?.host === 'smtp.gmail.com',
    settings.text.slice(0, 300),
  )
  check('the SMTP password is never returned by the API', !settings.text.includes(SMTP_PASSWORD))

  // --- clear ------------------------------------------------------------
  await page.setInput('#instance-email-host', '')
  await page.setInput('#instance-email-from', '')
  await page.setInput('#instance-email-username', '')
  await page.setInput('#instance-email-port', '')
  await page.clickButton('Save settings')
  await page.waitFor(
    `document.body.textContent.includes('Email not configured')`,
    'email cleared badge',
  )
  check('clearing the section returns the badge to "Email not configured"', true)

  await page.clickButton('Close')
  await page.waitFor(`!document.querySelector('section[aria-label="Settings"]')`, 'settings closed')
  check('Settings drawer closes', true)
}

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

let ownerCookieHeader

async function main() {
  console.log('Overseeker email + CSRF browser smoke test')
  console.log('==========================================')

  if (!existsSync(join(WEB_DIST, 'index.html'))) {
    throw new Error(`web bundle missing at ${WEB_DIST}; run: npm run build -w apps/web`)
  }
  if (!existsSync(CHROME_BIN)) {
    throw new Error(`Chrome not found at ${CHROME_BIN}; set CHROME_BIN`)
  }

  artifactsDir = await mkdtemp(join(tmpdir(), 'overseeker-email-csrf-smoke-'))
  chromeProfileDir = await mkdtemp(join(tmpdir(), 'overseeker-chrome-profile-'))

  server = await startServer()
  console.log(`server: ${server.baseUrl} (in-memory PGlite, ephemeral port)`)

  const register = await api(server.baseUrl, 'POST', '/api/auth/register', { body: OWNER })
  if (register.status !== 200) {
    throw new Error(`owner registration failed: ${register.status} ${register.text}`)
  }
  ownerCookieHeader = sessionCookie(register.setCookies)
  check('owner registration returns an authenticated session', register.json?.role === 'owner')

  const cdpPort = await freePort()
  chrome = spawn(
    CHROME_BIN,
    [
      '--headless=new',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${chromeProfileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions',
      '--mute-audio',
      '--hide-crash-restore-bubble',
      'about:blank',
    ],
    { stdio: 'ignore' },
  )

  let wsUrl
  const cdpDeadline = Date.now() + 30_000
  while (Date.now() < cdpDeadline) {
    if (chrome.exitCode !== null) throw new Error(`Chrome exited early (${chrome.exitCode})`)
    try {
      const res = await fetch(`http://127.0.0.1:${cdpPort}/json/version`)
      if (res.ok) {
        wsUrl = (await res.json()).webSocketDebuggerUrl
        break
      }
    } catch {
      /* not up yet */
    }
    await delay(120)
  }
  if (!wsUrl) throw new Error('Chrome DevTools endpoint did not come up')

  const opened = await openPage(wsUrl)
  browser = opened.client
  page = opened.page
  await page.setViewport(1280, 800)

  await loadAs(page, ownerCookieHeader.slice('wb_session='.length), OWNER.name)
  check('SPA loads the signed-in shell for the owner', true)

  const csrfToken = await checkCsrf()
  await checkEmailSection(csrfToken)

  console.log('\nConsole:')
  check(
    'no console errors or uncaught exceptions during the run',
    consoleErrors.length === 0,
    consoleErrors.slice(0, 10).join(' || '),
  )
  const unexpectedNetwork = networkErrors.filter(
    (entry) =>
      !(
        (entry.url.includes('/api/devices') && entry.status === 403) ||
        (entry.url.includes('/api/admin/settings/email/test') && entry.status === 409)
      ),
  )
  check(
    'only the deliberate 403/409 appear in the browser network log',
    unexpectedNetwork.length === 0,
    unexpectedNetwork.map((entry) => `${entry.status} ${entry.url}`).join(' || '),
  )

  console.log('\n==========================================')
  console.log(`${passes} checks passed, ${failures.length} failed`)
  if (failures.length > 0) {
    console.log('Failures:')
    for (const failure of failures) console.log(`  - ${failure}`)
    try {
      const shot = join(artifactsDir, 'failure.png')
      await page.screenshot(shot)
      console.log(`Failure screenshot: ${shot}`)
    } catch {
      /* ignore */
    }
    console.log(`Artifacts kept for debugging: ${artifactsDir}`)
    keepArtifacts = true
    process.exitCode = 1
    return
  }
  await rm(artifactsDir, { recursive: true, force: true })
  console.log('All checks passed. Screenshots removed (temp cleaned).')
}

async function cleanup() {
  try {
    browser?.close()
  } catch {
    /* ignore */
  }
  if (chrome && chrome.exitCode === null) {
    chrome.kill('SIGKILL')
    await Promise.race([new Promise((done) => chrome.once('exit', done)), delay(3000)])
  }
  if (server?.child && server.child.exitCode === null) {
    server.child.kill('SIGTERM')
    await Promise.race([new Promise((done) => server.child.once('exit', done)), delay(5000)])
    if (server.child.exitCode === null) server.child.kill('SIGKILL')
  }
  if (artifactsDir && !keepArtifacts) {
    await rm(artifactsDir, { recursive: true, force: true }).catch(() => undefined)
  }
  if (chromeProfileDir) {
    await rm(chromeProfileDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

main()
  .catch(async (err) => {
    keepArtifacts = true
    console.error(`\nFATAL: ${err?.stack || err}`)
    if (server?.getLog) {
      const log = server.getLog().trim()
      if (log) console.error(`\n--- server log ---\n${log.slice(-4000)}\n------------------`)
    }
    process.exitCode = 1
  })
  .finally(async () => {
    await cleanup()
  })
