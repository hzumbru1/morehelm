#!/usr/bin/env node
/**
 * Real headless-Chrome smoke test for the Overseeker web UI.
 *
 * This is NOT part of the Vitest suite (`npm test -w apps/server`): it boots a
 * throwaway Overseeker server on an ephemeral port with an in-memory PGlite
 * database, drives the built SPA in a real `--headless=new` Chrome over the
 * Chrome DevTools Protocol, and checks the surfaces this slice changed:
 *
 *   - the "Setup & help" pane opens and closes;
 *   - Settings opens for a workspace owner (Members), and the Instance tab is
 *     offered only to the deployment's instance admin (a second owner without
 *     the seat sees Members only and never the Instance form);
 *   - Settings -> Instance -> Email: save an SMTP provider (badge flips to
 *     configured), the test-email failure surface against a dead port,
 *     re-picking the Custom preset keeping the TLS mode, and clearing the
 *     provider by emptying host + sender only (the documented gesture);
 *   - device add / rename / token-rotation / delete through the sidebar UI,
 *     with the token never echoed by the API or rendered in the DOM;
 *   - a plain member sees no Settings/Audit controls (and the API still
 *     answers 403 for device edits);
 *   - a Hint tooltip appears on hover and on keyboard focus, is portalled out
 *     of the scrollable drawer/sidebar (position:fixed, direct child of body,
 *     no clipping ancestor) and stays inside the viewport;
 *   - no console errors / uncaught exceptions across the whole run;
 *   - a mobile-ish 390×844 viewport has no horizontal overflow (with the Help
 *     drawer open and with a focused hint).
 *
 * Prerequisites: `npm run build -w apps/web` (the server serves
 * `apps/web/dist`) and Chrome at the default macOS path (override with
 * `CHROME_BIN`). `ws` is resolved from the repo's node_modules (a server
 * dependency), so no extra install is needed.
 *
 * Usage:  node tests/ui-smoke.mjs
 * Exit:   0 = every check passed, 1 = at least one check failed (screenshots
 *         of the failure are kept in a temp directory whose path is printed).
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
const OWNER_B = { email: 'qa-owner-b@example.com', password: 'qa-owner-b-password-123', name: 'QA Normal Owner' }
const MEMBER = { email: 'qa-member@example.com', password: 'qa-member-password-123', name: 'QA Member' }

const HINT_LABEL_HINT_TEXT = 'display name'
const DEVICE_LOCAL = 'QA Local'
const DEVICE_LOCAL_RENAMED = 'QA Local Renamed'
const DEVICE_REMOTE = 'QA Remote'
const DEVICE_REMOTE_RENAMED = 'QA Remote Renamed'
const REMOTE_BASE_URL = 'http://127.0.0.1:18080'
const REMOTE_TOKEN_1 = 'qa-secret-token-1'
const REMOTE_TOKEN_2 = 'qa-secret-token-2'

/* ------------------------------------------------------------------------- */
/* Result tracking                                                           */
/* ------------------------------------------------------------------------- */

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

function eq(label, actual, expected) {
  return check(
    label,
    JSON.stringify(actual) === JSON.stringify(expected),
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
  )
}

/* ------------------------------------------------------------------------- */
/* Small utilities                                                           */
/* ------------------------------------------------------------------------- */

const delay = (ms) => new Promise((done) => setTimeout(done, ms))

/** Wall-clock of the last completed CDP round-trip (watchdog input). */
let lastCdpActivity = Date.now()

/** Per-request timeout so a dead Chrome target can never hang the run. */
const CDP_TIMEOUT_MS = 20_000

/** JSON API timeout so a hung server can never hang the run. */
const API_TIMEOUT_MS = 15_000

/** Reserve a free TCP port by binding :0, then release it. */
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

/* ------------------------------------------------------------------------- */
/* Overseeker server                                                         */
/* ------------------------------------------------------------------------- */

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
      // Keep the cookie plain-HTTP so the CDP-set session cookie is sent back.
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

/** Minimal JSON API client with a raw session cookie. */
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

/** `wb_session=<token>` from a Set-Cookie header list. */
function sessionCookie(setCookies) {
  for (const header of setCookies) {
    const match = /^wb_session=([^;]*)/.exec(header)
    if (match) return `wb_session=${match[1]}`
  }
  throw new Error(`no wb_session cookie in: ${JSON.stringify(setCookies)}`)
}

function sessionToken(cookie) {
  return cookie.slice('wb_session='.length)
}

/* ------------------------------------------------------------------------- */
/* Chrome DevTools Protocol client                                           */
/* ------------------------------------------------------------------------- */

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
      lastCdpActivity = Date.now()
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

/** Page/session facade: one attached SPA target with evaluate/wait helpers. */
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

  /** Poll a page expression until it returns truthy. */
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

  async buttonTexts() {
    return this.evaluate(
      `[...document.querySelectorAll('button')].map((b) => (b.textContent || '').replace(/\\s+/g, ' ').trim()).filter(Boolean)`,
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

  /** Click the Edit/Delete/Confirm button inside the device row with this title. */
  async clickRowAction(rowTitle, action) {
    const result = await this.evaluate(`(() => {
      const li = [...document.querySelectorAll('.sidebar li')].find(
        (el) => (el.querySelector('.title')?.textContent || '').trim() === ${JSON.stringify(rowTitle)},
      )
      if (!li) return { ok: false, reason: 'row not found' }
      const button = [...li.querySelectorAll('button')].find(
        (b) => (b.textContent || '').trim() === ${JSON.stringify(action)},
      )
      if (!button) return { ok: false, reason: 'action button not found' }
      if (button.disabled) return { ok: false, reason: 'action disabled' }
      button.click()
      return { ok: true }
    })()`)
    if (!result?.ok) {
      throw new Error(`could not ${action} device ${JSON.stringify(rowTitle)}: ${result?.reason}`)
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

  async bodyText() {
    return this.evaluate(`document.body.textContent`)
  }

  async setViewport(width, height, mobile = true) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: mobile ? 2 : 1,
      mobile,
      screenWidth: width,
      screenHeight: height,
    })
  }

  async clearViewport() {
    await this.send('Emulation.clearDeviceMetricsOverride')
  }

  async navigate(url) {
    await this.send('Page.navigate', { url })
    await this.waitFor(`document.readyState === 'complete'`, `load of ${url}`)
  }

  async screenshot(path) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' })
    await writeFile(path, Buffer.from(data, 'base64'))
  }

  /** Move the real mouse pointer to the centre of the first matching element. */
  async hoverSelector(selector) {
    const found = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el) return false
      el.scrollIntoView({ block: 'center', inline: 'center' })
      return true
    })()`)
    if (!found) throw new Error(`hover target not found: ${selector}`)
    // Background targets do not paint animation frames in headless mode, so
    // wait from Node rather than for rAF inside the page.
    await delay(150)
    const point = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el) return null
      const rect = el.getBoundingClientRect()
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    })()`)
    if (!point) throw new Error(`hover target vanished: ${selector}`)
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: point.x,
      y: point.y,
      button: 'none',
      buttons: 0,
    })
    // Move a hair to make Chrome deliver a fresh pointerover on the trigger.
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: point.x + 1,
      y: point.y,
      button: 'none',
      buttons: 0,
    })
    await delay(120)
    return point
  }

  /** Read the visible Hint tooltip plus its geometry/clipping context. */
  async tooltipInfo() {
    return this.evaluate(`(() => {
      const tooltip = document.querySelector('.hint-tooltip')
      if (!tooltip) return null
      const rect = tooltip.getBoundingClientRect()
      const style = getComputedStyle(tooltip)
      let clippedByAncestor = false
      let clippingAncestor = null
      for (let parent = tooltip.parentElement; parent; parent = parent.parentElement) {
        const parentStyle = getComputedStyle(parent)
        const clips = (value) => value !== 'visible'
        if (clips(parentStyle.overflow) || clips(parentStyle.overflowX) || clips(parentStyle.overflowY)) {
          clippedByAncestor = true
          clippingAncestor = parent.tagName.toLowerCase() + (parent.className ? '.' + String(parent.className).split(' ').join('.') : '')
          break
        }
        // The portal target itself (body/html) may legitimately have overflow set
        // by global CSS; only count ancestors below body as clipping candidates.
        if (parent === document.body || parent === document.documentElement) break
      }
      return {
        text: (tooltip.textContent || '').trim(),
        position: style.position,
        visibility: style.visibility,
        opacity: Number(style.opacity),
        parentIsBody: tooltip.parentElement === document.body,
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        insideViewport:
          rect.width > 1 &&
          rect.height > 1 &&
          rect.left >= -0.5 &&
          rect.top >= -0.5 &&
          rect.right <= window.innerWidth + 0.5 &&
          rect.bottom <= window.innerHeight + 0.5,
        clippedByAncestor,
        clippingAncestor,
      }
    })()`)
  }

  async pressEscape() {
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    })
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: 'Escape',
      code: 'Escape',
      windowsVirtualKeyCode: 27,
      nativeVirtualKeyCode: 27,
    })
    await delay(120)
  }

  async clickAt(x, y) {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      buttons: 1,
      clickCount: 1,
    })
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      buttons: 0,
      clickCount: 1,
    })
    await delay(120)
  }
}

/* ------------------------------------------------------------------------- */
/* The script                                                                */
/* ------------------------------------------------------------------------- */

let server
let chrome
let browser
let page
let artifactsDir
let chromeProfileDir
let watchdogTimer
let keepArtifacts = false

/** Console errors / uncaught exceptions seen so far. */
const consoleErrors = []

/**
 * Network failures the browser logs at error level. Only the expected
 * instance-admin probe `403` for a normal owner may show up here.
 */
const expectedNetworkErrors = []

function describeRemoteObject(arg) {
  if (!arg) return 'unknown'
  if (arg.value !== undefined) return String(arg.value)
  if (arg.unserializableValue) return String(arg.unserializableValue)
  return arg.description || arg.type || 'unknown'
}

/** Attach to a fresh tab and expose a Page. */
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
      const text = `browser log error: ${entry.text}${entry.url ? ` (${entry.url})` : ''}`
      // The browser also logs failed *network* responses here. A 403 from
      // `/api/admin/settings` is the expected instance-admin probe result for a
      // normal owner, so it is tracked separately and asserted explicitly.
      if (entry.source === 'network') {
        const statusFromText = /status of (\d{3})/.exec(entry.text)
        const status = Number(entry.statusCode ?? statusFromText?.[1] ?? 0)
        expectedNetworkErrors.push({ text, url: entry.url || '', status })
      } else {
        consoleErrors.push(text)
      }
    }
  })

  const attached = new Page(client, sessionId)
  await attached.send('Page.enable')
  await attached.send('Runtime.enable')
  await attached.send('Log.enable')
  await attached.send('Network.enable')
  // A headless target is not a focused window until real pointer/key input
  // arrives, and an unfocused document does not dispatch focus/focusin for a
  // programmatic .focus(). Emulate focus so keyboard-focus checks are real.
  await attached.send('Emulation.setFocusEmulationEnabled', { enabled: true })
  return { client, page: attached }
}

/** Set the `wb_session` cookie for this origin (HttpOnly, like the server). */
async function setSession(page, token) {
  // Accept either the raw token or a full `wb_session=…` cookie header.
  if (token.startsWith('wb_session=')) token = sessionToken(token)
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
  if (process.env.DEBUG_UI) {
    const { cookies } = await page.send('Network.getCookies', { urls: [baseUrl] })
    const jar = cookies.find((cookie) => cookie.name === 'wb_session')
    console.log(
      `  [debug] setCookie success=${result.success} jar=${jar ? (jar.value === token ? 'match' : `MISMATCH(${jar.value.slice(0, 10)}…)`) : 'missing'} token=${token.slice(0, 10)}…`,
    )
  }
}

/** Reload the SPA for a different account and wait for the shell. */
async function loadAs(page, token, expectedName) {
  await setSession(page, token)
  await page.navigate(server.baseUrl)
  await page.waitFor(
    `document.querySelector('.topbar .who')?.textContent.includes(${JSON.stringify(expectedName)})`,
    `signed-in shell for ${expectedName}`,
  )
  // Wait for data loading without requiring an admin-only device form.
  await page.waitFor(
    `document.querySelector('#workspace-sidebar') && !document.body.textContent.includes('Loading workspace')`,
    `workspace data for ${expectedName}`,
  )
}

async function failWithScreenshot(label) {
  const safe = label.replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 60)
  const path = join(artifactsDir, `${safe}.png`)
  try {
    await page?.screenshot(path)
    return path
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------------- */
/* Checks                                                                    */
/* ------------------------------------------------------------------------- */

async function checkOwnerHelp() {
  console.log('\nHelp pane (workspace owner):')
  check('Setup & help button is offered', await page.hasButton('Setup & help'))
  await page.clickButton('Setup & help')
  await page.waitFor(`!!document.querySelector('section[aria-label="Setup and help"]')`, 'help pane')
  const helpVisible = await page.evaluate(`(() => {
    const el = document.querySelector('section[aria-label="Setup and help"]')
    if (!el) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 100 && rect.height > 100 && getComputedStyle(el).visibility !== 'hidden'
  })()`)
  check('Help pane opens visibly', helpVisible)
  check(
    'Help pane content renders (setup checklist)',
    (await page.bodyText()).includes('Setup checklist'),
  )
  check('topbar switches to "Hide help"', await page.hasButton('Hide help'))

  await page.pressEscape()
  await delay(150)
  check('Escape does not leave the Help pane (only the drawer close button does)', await page.hasButton('Hide help'))

  await page.clickButton('Hide help')
  await page.waitFor(`!document.querySelector('section[aria-label="Setup and help"]')`, 'help pane closed')
  check('Help pane closes from the topbar toggle', true)

  await page.clickButton('Setup & help')
  await page.waitFor(`!!document.querySelector('section[aria-label="Setup and help"]')`, 'help pane reopened')
  const closed = await page.evaluate(`(() => {
    const close = [...document.querySelectorAll('section[aria-label="Setup and help"] .drawer-header button')].find(
      (b) => (b.textContent || '').trim() === 'Close',
    )
    if (!close) return false
    close.click()
    return true
  })()`)
  check('Help drawer has a Close button', closed)
  await page.waitFor(`!document.querySelector('section[aria-label="Setup and help"]')`, 'help pane closed 2')
  check('Help pane closes from its Close button', true)
}

async function checkOwnerSettings() {
  console.log('\nSettings (owner / instance admin):')
  check('Settings button is offered to the owner', await page.hasButton('Settings'))
  await page.clickButton('Settings')
  await page.waitFor(`!!document.querySelector('section[aria-label="Settings"]')`, 'settings drawer')
  check('Settings drawer opens for the owner', true)
  await page.waitFor(
    `[...document.querySelectorAll('section[aria-label="Settings"] [role="tab"]')].some((b) => b.textContent.trim() === 'Members')`,
    'Members tab',
  )
  check('Members tab is present', true)
  // The Instance tab only appears once GET /api/admin/settings succeeds.
  const instanceTab = await page
    .waitFor(
      `[...document.querySelectorAll('section[aria-label="Settings"] [role="tab"]')].some((b) => b.textContent.trim() === 'Instance')`,
      'Instance tab (instance-admin probe)',
      8000,
    )
    .then(() => true)
    .catch(() => false)
  check('Instance tab is offered to the instance admin (first account)', instanceTab)
  if (instanceTab) {
    await page.clickButton('Instance')
    await page.waitFor(`!!document.querySelector('#instance-issuer')`, 'instance settings form')
    check('Instance settings form loads (OIDC issuer field)', true)
    check(
      'Instance form shows the SSO state and runtime panel',
      (await page.bodyText()).includes('SSO disabled') || (await page.bodyText()).includes('SSO enabled'),
    )
    check(
      'Instance form starts clean ("All changes saved.")',
      (await page.bodyText()).includes('All changes saved.'),
    )

    // --- Email section (docs/email.md) ------------------------------------
    check(
      'Email section starts unconfigured',
      (await page.bodyText()).includes('Email not configured'),
    )
    await page.setInput('#instance-email-host', '127.0.0.1')
    await page.setInput('#instance-email-from', 'hub@example.com')
    await page.clickButton('Save settings')
    await page.waitFor(
      `document.body.textContent.includes('Email configured (saved)')`,
      'email configured badge',
    )
    check('saving an SMTP provider shows "Email configured (saved)"', true)
    // Nothing listens on 127.0.0.1:587, so the test send must surface the
    // server failure (502) instead of pretending success.
    await page.setInput('#instance-email-test-to', 'qa@example.com')
    await page.clickButton('Send test email')
    await page.waitFor(
      `document.body.textContent.includes('could not send the test email')`,
      'test email failure surface',
    )
    check('test email against a dead SMTP port surfaces the failure', true)
    // Picking Custom SMTP leaves host/port alone; it must leave TLS alone
    // too. Set implicit TLS, re-pick Custom, expect implicit kept.
    await page.setSelect('#instance-email-tls', 'implicit')
    await page.setSelect('#instance-email-preset', 'custom')
    check(
      're-picking Custom SMTP keeps the chosen TLS mode',
      (await page.evaluate(`document.querySelector('#instance-email-tls')?.value`)) === 'implicit',
    )
    // The documented clear gesture empties host + sender only; the seeded
    // port stays filled. Saving must clear the provider (email: null), not
    // fail with a half-configured 400.
    await page.setInput('#instance-email-host', '')
    await page.setInput('#instance-email-from', '')
    await page.clickButton('Save settings')
    await page.waitFor(
      `document.body.textContent.includes('Email not configured')`,
      'email cleared badge',
    )
    check('clearing host + sender disables the saved provider', true)
    check(
      'the clear did not surface a host validation error',
      !(await page.bodyText()).includes('email.host is required'),
    )
  }
  await page.clickButton('Close')
  await page.waitFor(`!document.querySelector('section[aria-label="Settings"]')`, 'settings closed')
  check('Settings drawer closes', true)
}

async function checkDevices() {
  console.log('\nDevice add / edit / token rotation / delete (sidebar UI):')
  await page.waitFor(`document.body.textContent.includes('No devices yet')`, 'initial empty device state').catch(() => {})
  const initial = await page.bodyText()
  const emptyHint = await page.evaluate(`document.querySelector('.empty-hint')?.textContent ?? ''`)
  check(
    'empty device state is rendered before adding',
    initial.includes('No devices yet') && emptyHint.includes('No devices yet'),
    JSON.stringify({ emptyHint }),
  )

  // --- legacy local-device management -------------------------------------
  // The production UI deliberately has no Add local button: the hub's own OS
  // shell is not a tenant capability. Seed a legacy row through the admin API,
  // then verify the owner can still rename/remove it safely.
  check('the production UI does not offer Add local', !(await page.hasButton('Add local')))
  const createdLocal = await api(server.baseUrl, 'POST', '/api/devices', {
    cookie: ownerCookie,
    body: { name: DEVICE_LOCAL, kind: 'local' },
  })
  check('an owner can register a legacy local row through the API', createdLocal.status === 200, createdLocal.text)
  await page.navigate(server.baseUrl)
  await page.waitFor(
    `[...document.querySelectorAll('.sidebar li .title')].some((el) => el.textContent.trim() === ${JSON.stringify(DEVICE_LOCAL)})`,
    'local device row',
  )
  check('the legacy local device renders without offering a hub shell', true)
  const localRow = await page.evaluate(`(() => {
    const li = [...document.querySelectorAll('.sidebar li')].find((el) => (el.querySelector('.title')?.textContent || '').trim() === ${JSON.stringify(DEVICE_LOCAL)})
    return li ? { text: li.textContent, hasEdit: [...li.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Edit'), hasDelete: [...li.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Delete') } : null
  })()`)
  check('owner sees Edit/Delete actions on the row', Boolean(localRow?.hasEdit && localRow?.hasDelete))
  check('local row reports its kind/status', Boolean(localRow?.text.includes('local') && localRow?.text.includes('online')))

  // --- rename it ----------------------------------------------------------
  await page.clickRowAction(DEVICE_LOCAL, 'Edit')
  await page.waitFor(`!!document.querySelector('input[id^="edit-device-name-"]')`, 'inline edit form')
  await page.setInput('input[id^="edit-device-name-"]', DEVICE_LOCAL_RENAMED)
  await page.clickButton('Save')
  await page.waitFor(
    `[...document.querySelectorAll('.sidebar li .title')].some((el) => el.textContent.trim() === ${JSON.stringify(DEVICE_LOCAL_RENAMED)})`,
    'renamed device row',
  )
  check('editing a local device renames it in place', true)
  check(
    'the inline edit form closes after saving',
    !(await page.evaluate(`!!document.querySelector('input[id^="edit-device-name-"]')`)),
  )

  // --- add an open-terminal device with a token ---------------------------
  await page.setInput('#device-name', DEVICE_REMOTE)
  await page.setSelect('#device-kind', 'open-terminal')
  await page.waitFor(`!!document.querySelector('#device-base-url')`, 'remote device fields')
  await page.setInput('#device-base-url', REMOTE_BASE_URL)
  await page.setInput('#device-token', REMOTE_TOKEN_1)
  await page.clickButton('Add Open Terminal device')
  await page.waitFor(
    `[...document.querySelectorAll('.sidebar li .title')].some((el) => el.textContent.trim() === ${JSON.stringify(DEVICE_REMOTE)})`,
    'remote device row',
  )
  const remoteRow = await page.evaluate(`(() => {
    const li = [...document.querySelectorAll('.sidebar li')].find((el) => (el.querySelector('.title')?.textContent || '').trim() === ${JSON.stringify(DEVICE_REMOTE)})
    return li ? li.textContent : ''
  })()`)
  check('open-terminal row shows the base URL and "token set"', remoteRow.includes('token set') && remoteRow.includes(REMOTE_BASE_URL))
  const bodyAfterAdd = await page.bodyText()
  check(
    'the token value is never rendered back into the DOM',
    !bodyAfterAdd.includes(REMOTE_TOKEN_1) &&
      (await page.evaluate(
        `[...document.querySelectorAll('input')].every((input) => input.value !== ${JSON.stringify(REMOTE_TOKEN_1)})`,
      )),
  )

  // The API must not return the token either.
  const listBefore = await api(server.baseUrl, 'GET', '/api/devices', { cookie: ownerCookie })
  check(
    'GET /api/devices never returns the token',
    listBefore.status === 200 && !listBefore.text.includes(REMOTE_TOKEN_1),
  )
  const remoteDevice = (listBefore.json || []).find((device) => device.name === DEVICE_REMOTE)
  check(
    'GET /api/devices reports hasToken/baseUrl for the remote device',
    Boolean(remoteDevice?.hasToken && remoteDevice?.config?.baseUrl === REMOTE_BASE_URL && !('token' in (remoteDevice || {}))),
  )

  // --- rename the remote device, leaving the token blank (keep) -----------
  await page.clickRowAction(DEVICE_REMOTE, 'Edit')
  await page.waitFor(`!!document.querySelector('input[id^="edit-device-name-"]')`, 'remote edit form')
  await page.setInput('input[id^="edit-device-name-"]', DEVICE_REMOTE_RENAMED)
  check(
    'edit form token field starts blank (write-only token)',
    (await page.evaluate(`document.querySelector('input[id^="edit-device-token-"]')?.value ?? ''`)) === '',
  )
  await page.clickButton('Save')
  await page.waitFor(
    `[...document.querySelectorAll('.sidebar li .title')].some((el) => el.textContent.trim() === ${JSON.stringify(DEVICE_REMOTE_RENAMED)})`,
    'remote renamed row',
  )
  const afterKeep = await api(server.baseUrl, 'GET', '/api/devices', { cookie: ownerCookie })
  const kept = (afterKeep.json || []).find((device) => device.name === DEVICE_REMOTE_RENAMED)
  check('blank token field keeps the stored token', kept?.hasToken === true)

  // --- rotate the token ---------------------------------------------------
  await page.clickRowAction(DEVICE_REMOTE_RENAMED, 'Edit')
  await page.waitFor(`!!document.querySelector('input[id^="edit-device-token-"]')`, 'remote edit form 2')
  await page.setInput('input[id^="edit-device-token-"]', REMOTE_TOKEN_2)
  await page.clickButton('Save')
  await page.waitFor(
    `![...document.querySelectorAll('input[id^="edit-device-token-"]')].length`,
    'token edit form closed',
  )
  const afterRotate = await api(server.baseUrl, 'GET', '/api/devices', { cookie: ownerCookie })
  const rotated = (afterRotate.json || []).find((device) => device.name === DEVICE_REMOTE_RENAMED)
  check('rotating the token is accepted and still reports hasToken', rotated?.hasToken === true)
  check(
    'neither token value is ever returned by the API',
    !afterRotate.text.includes(REMOTE_TOKEN_1) && !afterRotate.text.includes(REMOTE_TOKEN_2),
  )
  check(
    'the rotated token is never rendered in the DOM',
    !(await page.bodyText()).includes(REMOTE_TOKEN_2),
  )

  // --- delete both devices (two-step confirmation) ------------------------
  await page.clickRowAction(DEVICE_LOCAL_RENAMED, 'Delete')
  await page.waitFor(
    `(() => {
      const li = [...document.querySelectorAll('.sidebar li')].find((el) => (el.querySelector('.title')?.textContent || '').trim() === ${JSON.stringify(DEVICE_LOCAL_RENAMED)})
      return !!li && [...li.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Confirm')
    })()`,
    'delete confirmation',
  )
  await page.clickRowAction(DEVICE_LOCAL_RENAMED, 'Confirm')
  await page.waitFor(
    `![...document.querySelectorAll('.sidebar li .title')].some((el) => el.textContent.trim() === ${JSON.stringify(DEVICE_LOCAL_RENAMED)})`,
    'local device deleted',
  )
  check('delete asks for confirmation and removes the local device', true)

  await page.clickRowAction(DEVICE_REMOTE_RENAMED, 'Delete')
  await page.waitFor(
    `(() => {
      const li = [...document.querySelectorAll('.sidebar li')].find((el) => (el.querySelector('.title')?.textContent || '').trim() === ${JSON.stringify(DEVICE_REMOTE_RENAMED)})
      return !!li && [...li.querySelectorAll('button')].some((b) => b.textContent.trim() === 'Confirm')
    })()`,
    'remote delete confirmation',
  )
  await page.clickRowAction(DEVICE_REMOTE_RENAMED, 'Confirm')
  await page.waitFor(
    `![...document.querySelectorAll('.sidebar li .title')].length`,
    'remote device deleted',
  )
  await page.waitFor(`document.body.textContent.includes('No devices yet')`, 'empty device state after delete').catch(() => {})
  const emptyAfterDelete = await page.evaluate(`document.querySelector('.empty-hint')?.textContent ?? ''`)
  check(
    'removing the last device returns the empty state',
    emptyAfterDelete.includes('No devices yet'),
    JSON.stringify({ emptyAfterDelete }),
  )

  // --- the mutations are audited, and audit rows carry no token -----------
  const audit = await api(server.baseUrl, 'GET', '/api/audit?limit=100', { cookie: ownerCookie })
  const actions = (audit.json?.events || []).map((event) => event.action)
  check(
    'device.create / device.update / device.delete are audited',
    ['device.create', 'device.update', 'device.delete'].every((action) => actions.includes(action)),
  )
  const updates = (audit.json?.events || []).filter((event) => event.action === 'device.update')
  check(
    'device.update audit rows name the changed fields but never a token',
    updates.length >= 2 &&
      updates.every(
        (event) =>
          Array.isArray(event.metadata?.changed) &&
          !JSON.stringify(event).includes(REMOTE_TOKEN_1) &&
          !JSON.stringify(event).includes(REMOTE_TOKEN_2),
      ),
  )
}

async function checkHints() {
  console.log('\nHint tooltips (hover, focus, clipping):')
  // A hint in the sidebar (inside an overflow-y:auto container) is the
  // interesting clipping case: the bubble is portalled out to <body>.
  const hoverPoint = await page.hoverSelector('.sidebar .hint-trigger')
  await page.waitFor(`!!document.querySelector('.hint-tooltip')`, 'hover tooltip')
  const hoverInfo = await page.tooltipInfo()
  check('hovering a hint shows the tooltip', Boolean(hoverInfo))
  if (hoverInfo) {
    check('tooltip carries the explanation text', hoverInfo.text.length > 10, hoverInfo.text)
    check('tooltip is position:fixed (escapes overflow ancestors)', hoverInfo.position === 'fixed')
    check('tooltip is portalled directly under <body>', hoverInfo.parentIsBody)
    check('tooltip is not clipped by a scroll container', hoverInfo.clippedByAncestor === false, hoverInfo.clippingAncestor || '')
    check(
      'tooltip is fully inside the viewport',
      hoverInfo.insideViewport,
      JSON.stringify({ rect: [hoverInfo.left, hoverInfo.top, hoverInfo.right, hoverInfo.bottom], viewport: [hoverInfo.viewportWidth, hoverInfo.viewportHeight] }),
    )
  }

  // Moving the mouse away closes an unpinned bubble.
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 4, y: 4, button: 'none', buttons: 0 })
  await delay(200)
  check('moving the pointer away hides the tooltip', !(await page.evaluate(`!!document.querySelector('.hint-tooltip')`)))

  // Keyboard focus opens it (screen-reader/keyboard path).
  const focused = await page.evaluate(`(() => {
    const trigger = document.querySelector('.sidebar .hint-trigger')
    if (!trigger) return false
    trigger.focus()
    return document.activeElement === trigger
  })()`)
  check('hint trigger is keyboard focusable', focused)
  await page.waitFor(`!!document.querySelector('.hint-tooltip')`, 'focus tooltip')
  const focusInfo = await page.tooltipInfo()
  check('focusing a hint shows the tooltip', Boolean(focusInfo))
  if (focusInfo) {
    check('focused tooltip is fully inside the viewport', focusInfo.insideViewport)
    check('focused tooltip is not clipped', focusInfo.clippedByAncestor === false)
  }
  await page.pressEscape()
  check('Escape dismisses the tooltip', !(await page.evaluate(`!!document.querySelector('.hint-tooltip')`)))

  // The same inside the scrollable Help drawer: portal, no clipping.
  await page.clickButton('Setup & help')
  await page.waitFor(`!!document.querySelector('section[aria-label="Setup and help"]')`, 'help pane for hints')
  await page.hoverSelector('section[aria-label="Setup and help"] .hint-trigger')
  await page.waitFor(`!!document.querySelector('.hint-tooltip')`, 'help drawer tooltip')
  const drawerInfo = await page.tooltipInfo()
  check('hint inside the scrollable Help drawer opens', Boolean(drawerInfo))
  if (drawerInfo) {
    check('Help-drawer tooltip is portalled and unclipped', drawerInfo.parentIsBody && drawerInfo.clippedByAncestor === false)
    check('Help-drawer tooltip stays inside the viewport', drawerInfo.insideViewport)
  }
  await page.clickAt(4, 4)
  check('clicking outside dismisses the tooltip', !(await page.evaluate(`!!document.querySelector('.hint-tooltip')`)))
  await page.clickButton('Hide help')
  await page.waitFor(`!document.querySelector('section[aria-label="Setup and help"]')`, 'help closed after hints')
  check('Help closes after the tooltip checks', true)
  return hoverPoint
}

async function checkNormalOwner() {
  console.log('\nSettings (owner without the instance-admin seat):')
  await loadAs(page, sessionToken(ownerBCookie), OWNER_B.name)
  check('normal owner has no instance-admin seat', ownerBIsInstanceAdmin === false)
  check('Settings button is offered to a normal owner', await page.hasButton('Settings'))
  check('Audit button is offered to a normal owner', await page.hasButton('Audit'))
  await page.clickButton('Settings')
  await page.waitFor(`!!document.querySelector('section[aria-label="Settings"]')`, 'normal owner settings')
  check('Settings opens for a normal owner', true)
  await page.waitFor(
    `[...document.querySelectorAll('section[aria-label="Settings"] [role="tab"]')].some((b) => b.textContent.trim() === 'Members')`,
    'normal owner Members tab',
  )
  check('normal owner sees the Members tab', true)
  // Give the 403 probe time to settle, then assert the tab never appeared.
  await delay(1200)
  const instanceTab = await page.evaluate(
    `[...document.querySelectorAll('section[aria-label="Settings"] [role="tab"]')].some((b) => b.textContent.trim() === 'Instance')`,
  )
  check('normal owner does NOT get the Instance tab', instanceTab === false)
  check(
    'normal owner never sees the instance form',
    !(await page.evaluate(`!!document.querySelector('#instance-issuer')`)),
  )
  const probe = await api(server.baseUrl, 'GET', '/api/admin/settings', { cookie: ownerBCookie })
  check('the API refuses instance settings for a normal owner (403)', probe.status === 403)
  await page.clickButton('Close')
  await page.waitFor(`!document.querySelector('section[aria-label="Settings"]')`, 'normal owner settings closed')
}

async function checkMember() {
  console.log('\nMember role (Settings/Audit hidden, server enforces):')
  await loadAs(page, sessionToken(memberCookie), MEMBER.name)
  const buttons = await page.buttonTexts()
  check('member shell shows the role in the topbar', (await page.bodyText()).includes('member'))
  check('member has no Settings button', !buttons.includes('Settings'))
  check('member has no Audit button', !buttons.includes('Audit'))
  check(
    'member cannot open the Settings pane',
    !(await page.evaluate(`!!document.querySelector('section[aria-label="Settings"]')`)),
  )
  check(
    'member does not get owner/admin device-management controls',
    !(await page.evaluate(`!!document.querySelector('#device-name')`)),
  )
  check(
    'member does not see owner-only Edit/Delete row actions',
    (await page.evaluate(`[...document.querySelectorAll('.sidebar li button')].every((b) => !['Edit', 'Delete'].includes((b.textContent || '').trim()))`)),
  )
  check('member can still open Help', await page.hasButton('Setup & help'))
  await page.clickButton('Setup & help')
  await page.waitFor(`!!document.querySelector('section[aria-label="Setup and help"]')`, 'member help pane')
  check('Help opens for a member', true)
  await page.clickButton('Hide help')
  await page.waitFor(`!document.querySelector('section[aria-label="Setup and help"]')`, 'member help closed')

  // UI hiding is cosmetic: the server must keep refusing the mutations.
  const created = await api(server.baseUrl, 'POST', '/api/devices', {
    cookie: memberCookie,
    body: { name: 'member-api-device', kind: 'local' },
  })
  check('the API refuses a member device create with 403', created.status === 403, created.text)
  const ownerCreated = await api(server.baseUrl, 'POST', '/api/devices', {
    cookie: ownerCookie,
    body: { name: 'member-mutation-target', kind: 'local' },
  })
  const deviceId = ownerCreated.json?.id
  check('the owner can create the mutation-test device', ownerCreated.status === 200)
  const patch = await api(server.baseUrl, 'PATCH', `/api/devices/${deviceId}`, {
    cookie: memberCookie,
    body: { name: 'nope' },
  })
  const del = await api(server.baseUrl, 'DELETE', `/api/devices/${deviceId}`, { cookie: memberCookie })
  check('the API refuses a member PATCH with 403', patch.status === 403, patch.text)
  check('the API refuses a member DELETE with 403', del.status === 403, del.text)
  const cleanup = await api(server.baseUrl, 'DELETE', `/api/devices/${deviceId}`, { cookie: ownerCookie })
  check('the owner can remove the mutation-test device', cleanup.status === 200)
}

async function checkMobile() {
  console.log('\nMobile-ish viewport (390×844, no horizontal overflow):')
  await setSession(page, sessionToken(ownerCookie))
  await page.navigate(server.baseUrl)
  await page.waitFor(`document.querySelector('.topbar .who')?.textContent.includes(${JSON.stringify(OWNER.name)})`, 'owner shell for mobile')
  await page.waitFor(`!!document.querySelector('#device-name')`, 'device form for mobile')
  await page.setViewport(390, 844, true)
  await delay(400)

  const overflow = await page.evaluate(`(() => {
    const width = window.innerWidth
    const offenders = []
    for (const el of document.querySelectorAll('body *')) {
      const rect = el.getBoundingClientRect()
      if (rect.width > 0 && rect.right > width + 1) {
        offenders.push({
          tag: el.tagName.toLowerCase(),
          className: typeof el.className === 'string' ? el.className.slice(0, 80) : '',
          right: Math.round(rect.right),
          width: Math.round(rect.width),
        })
        if (offenders.length >= 8) break
      }
    }
    return {
      viewportWidth: width,
      documentScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      horizontalOverflow: document.documentElement.scrollWidth > width + 1 || document.body.scrollWidth > width + 1,
      offenders,
    }
  })()`)
  check(
    'no horizontal overflow at 390px',
    overflow.horizontalOverflow === false,
    JSON.stringify(overflow),
  )
  check('mobile viewport width is applied', overflow.viewportWidth === 390, String(overflow.viewportWidth))

  // The sidebar is an off-canvas drawer on a phone: open it from the ☰ toggle.
  check('workspace menu toggle is available on mobile', await page.hasButton('☰'))
  await page.clickButton('☰')
  await page.waitFor(`document.querySelector('.sidebar')?.className.includes('open')`, 'mobile drawer open')
  // The drawer slides in over 220ms (visible now that focus emulation lets
  // CSS transitions run); wait for it to settle before measuring/focusing.
  await page.waitFor(
    `(() => {
      const el = document.querySelector('.sidebar')
      if (!el) return false
      const rect = el.getBoundingClientRect()
      return rect.left >= -1 && rect.width > 100 && getComputedStyle(el).visibility === 'visible'
    })()`,
    'mobile drawer settled',
    4000,
  )
  const drawerFits = await page.evaluate(`(() => {
    const sidebar = document.querySelector('.sidebar')
    if (!sidebar) return { ok: false, reason: 'missing' }
    const rect = sidebar.getBoundingClientRect()
    return { ok: rect.left >= -1 && rect.right <= window.innerWidth + 1, left: rect.left, right: rect.right, width: window.innerWidth }
  })()`)
  check('the mobile drawer fits the viewport', drawerFits.ok === true, JSON.stringify(drawerFits))
  const drawerOverflow = await page.evaluate(
    `document.documentElement.scrollWidth > window.innerWidth + 1 || document.body.scrollWidth > window.innerWidth + 1`,
  )
  check('no horizontal overflow with the drawer open', drawerOverflow === false)

  // Focus/tap a hint on mobile and keep the bubble inside the narrow viewport.
  const mobileTrigger = await page.evaluate(`(() => {
    const trigger = document.querySelector('.sidebar .hint-trigger')
    if (!trigger) return null
    trigger.focus()
    const focused = document.activeElement === trigger
    const rect = trigger.getBoundingClientRect()
    return { focused, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })()`)
  check('hint is focusable on mobile', mobileTrigger?.focused === true)
  if (process.env.DEBUG_UI) {
    const diag = await page.evaluate(`(() => {
      const trigger = document.querySelector('.sidebar .hint-trigger')
      const rect = trigger?.getBoundingClientRect()
      return {
        active: document.activeElement === trigger,
        expanded: trigger?.getAttribute('aria-expanded') ?? null,
        tooltip: !!document.querySelector('.hint-tooltip'),
        drawerClass: document.querySelector('.sidebar')?.className ?? null,
        visibility: trigger ? getComputedStyle(trigger).visibility : null,
        rect: rect ? [Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)] : null,
      }
    })()`)
    console.log(`  [debug] mobile hint focus: ${JSON.stringify(diag)}`)
  }
  let mobileTooltipOpen = await page
    .waitFor(`!!document.querySelector('.hint-tooltip')`, 'mobile tooltip after focus', 3000)
    .then(() => true)
    .catch(() => false)
  check('focusing a hint shows the tooltip on mobile', mobileTooltipOpen)
  if (!mobileTooltipOpen) {
    // Mobile is a tap-first surface: a real tap pins the bubble open too.
    await page.clickAt(mobileTrigger.x, mobileTrigger.y)
    mobileTooltipOpen = await page
      .waitFor(`!!document.querySelector('.hint-tooltip')`, 'mobile tooltip after tap', 5000)
      .then(() => true)
      .catch(() => false)
    check('tapping a hint shows the tooltip on mobile', mobileTooltipOpen)
  }
  const tooltip = mobileTooltipOpen ? await page.tooltipInfo() : null
  check(
    'mobile tooltip is unclipped and inside the 390px viewport',
    Boolean(tooltip?.insideViewport && tooltip?.clippedByAncestor === false),
    JSON.stringify(tooltip),
  )
  await page.pressEscape()

  // The Help drawer must also fit, and open/close on mobile. The menu toggle's
  // glyph flips to ✕ while the drawer is open, so close it by its aria-label.
  await page.evaluate(`(() => {
    const toggle = [...document.querySelectorAll('button')].find(
      (b) => b.getAttribute('aria-label') === 'Close workspace menu',
    )
    if (toggle) toggle.click()
  })()`)
  await delay(250)
  await page.clickButton('Setup & help')
  await page.waitFor(`!!document.querySelector('section[aria-label="Setup and help"]')`, 'mobile help')
  await delay(300)
  const helpFits = await page.evaluate(`(() => {
    const help = document.querySelector('section[aria-label="Setup and help"]')
    if (!help) return { ok: false }
    const rect = help.getBoundingClientRect()
    return { ok: rect.left >= -1 && rect.right <= window.innerWidth + 1, left: rect.left, right: rect.right }
  })()`)
  check('Help drawer fits the 390px viewport', helpFits.ok === true, JSON.stringify(helpFits))
  const helpOverflow = await page.evaluate(
    `document.documentElement.scrollWidth > window.innerWidth + 1 || document.body.scrollWidth > window.innerWidth + 1`,
  )
  check('no horizontal overflow with Help open', helpOverflow === false)
  await page.clickButton('Hide help')
  await page.waitFor(`!document.querySelector('section[aria-label="Setup and help"]')`, 'mobile help closed')
  await page.clearViewport()
}

/* ------------------------------------------------------------------------- */
/* Main                                                                      */
/* ------------------------------------------------------------------------- */

/**
 * Create a second owner (no instance-admin seat) and a plain member through the
 * real member-administration API, and return their session cookies.
 */
async function provisionExtraAccounts() {
  const createOwnerB = await api(server.baseUrl, 'POST', '/api/members', {
    cookie: ownerCookie,
    body: { email: OWNER_B.email, name: OWNER_B.name, password: OWNER_B.password, role: 'admin' },
  })
  if (createOwnerB.status !== 200) {
    throw new Error(`could not create the second owner: ${createOwnerB.status} ${createOwnerB.text}`)
  }
  const promote = await api(server.baseUrl, 'PATCH', `/api/members/${createOwnerB.json.userId}`, {
    cookie: ownerCookie,
    body: { role: 'owner' },
  })
  if (promote.status !== 200) {
    throw new Error(`could not promote the second owner: ${promote.status} ${promote.text}`)
  }

  const createMember = await api(server.baseUrl, 'POST', '/api/members', {
    cookie: ownerCookie,
    body: { email: MEMBER.email, name: MEMBER.name, password: MEMBER.password, role: 'member' },
  })
  if (createMember.status !== 200) {
    throw new Error(`could not create the member: ${createMember.status} ${createMember.text}`)
  }

  const ownerBLogin = await api(server.baseUrl, 'POST', '/api/auth/login', {
    body: { email: OWNER_B.email, password: OWNER_B.password },
  })
  if (ownerBLogin.status !== 200) {
    throw new Error(`second owner login failed: ${ownerBLogin.status} ${ownerBLogin.text}`)
  }
  const memberLogin = await api(server.baseUrl, 'POST', '/api/auth/login', {
    body: { email: MEMBER.email, password: MEMBER.password },
  })
  if (memberLogin.status !== 200) {
    throw new Error(`member login failed: ${memberLogin.status} ${memberLogin.text}`)
  }

  return {
    ownerBCookie: sessionCookie(ownerBLogin.setCookies),
    ownerBIsInstanceAdmin: ownerBLogin.json.instanceAdmin === true,
    memberCookie: sessionCookie(memberLogin.setCookies),
  }
}

let ownerCookie
let ownerBCookie
let memberCookie
let ownerBIsInstanceAdmin = true

async function main() {
  console.log('Overseeker headless UI smoke test')
  console.log('=================================')

  if (!existsSync(join(WEB_DIST, 'index.html'))) {
    throw new Error(`web bundle missing at ${WEB_DIST}; run: npm run build -w apps/web`)
  }
  if (!existsSync(CHROME_BIN)) {
    throw new Error(`Chrome not found at ${CHROME_BIN}; set CHROME_BIN`)
  }

  artifactsDir = await mkdtemp(join(tmpdir(), 'overseeker-ui-smoke-'))
  chromeProfileDir = await mkdtemp(join(tmpdir(), 'overseeker-chrome-profile-'))

  server = await startServer()
  console.log(`server: ${server.baseUrl} (in-memory PGlite, ephemeral port)`)

  // --- API fixtures ------------------------------------------------------
  const register = await api(server.baseUrl, 'POST', '/api/auth/register', { body: OWNER })
  if (register.status !== 200) throw new Error(`owner registration failed: ${register.status} ${register.text}`)
  ownerCookie = sessionCookie(register.setCookies)
  check('owner registration returns an authenticated session', register.json?.role === 'owner' && Boolean(register.json?.org?.id))
  // The register route claims the instance-admin seat and then recomputes the
  // session user, so the reply already reports the seat (no reload needed).
  check('registration response already reports the claimed instance-admin seat', register.json?.instanceAdmin === true)
  const firstMe = await api(server.baseUrl, 'GET', '/api/auth/me', { cookie: ownerCookie })
  check('first registered account is the instance admin (/api/auth/me)', firstMe.json?.instanceAdmin === true, firstMe.text.slice(0, 200))

  const extra = await provisionExtraAccounts()
  ownerBCookie = extra.ownerBCookie
  memberCookie = extra.memberCookie
  ownerBIsInstanceAdmin = extra.ownerBIsInstanceAdmin
  check('second owner can be created and signed in', Boolean(ownerBCookie))
  check('member can be created and signed in', Boolean(memberCookie))

  // --- Chrome ------------------------------------------------------------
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
        const json = await res.json()
        wsUrl = json.webSocketDebuggerUrl
        break
      }
    } catch {
      /* not up yet */
    }
    await delay(120)
  }
  if (!wsUrl) throw new Error('Chrome DevTools endpoint did not come up')
  console.log(`chrome: ${(await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json()).Browser}`)

  const opened = await openPage(wsUrl)
  browser = opened.client
  page = opened.page
  // Fixed desktop viewport so the sidebar is on screen (the CSS off-canvas
  // drawer starts at ≤760px); the mobile phase emulates 390×844 explicitly.
  await page.setViewport(1280, 800, false)

  // Backstop: if the CDP round-trip stalls (killed helper process, wedged
  // renderer) fail fast with the last activity gap instead of hanging forever.
  let phase = 'setup'
  const originalLog = console.log
  console.log = (...args) => {
    if (typeof args[0] === 'string' && /^[A-Z].*:$/.test(args[0].trim())) phase = args[0].trim()
    originalLog(...args)
  }
  watchdogTimer = setInterval(() => {
    if (Date.now() - lastCdpActivity < 90_000) return
    originalLog(`\nFATAL: no CDP response for 90s while in "${phase}" — Chrome target wedged/killed`)
    keepArtifacts = true
    clearInterval(watchdogTimer)
    void cleanup().finally(() => process.exit(1))
  }, 10_000)
  watchdogTimer.unref()

  // --- owner (instance admin) -------------------------------------------
  await loadAs(page, sessionToken(ownerCookie), OWNER.name)
  check('SPA loads the signed-in shell for the owner', true)
  const ownerButtons = await page.buttonTexts()
  check('owner sees Audit in the topbar', ownerButtons.includes('Audit'))
  check('owner sees Settings in the topbar', ownerButtons.includes('Settings'))
  await checkOwnerHelp()
  await checkOwnerSettings()
  await checkDevices()
  await checkHints()
  await page.screenshot(join(artifactsDir, 'owner-desktop.png')).catch(() => undefined)

  // --- owner without the instance-admin seat ----------------------------
  await checkNormalOwner()

  // --- plain member ------------------------------------------------------
  await checkMember()

  // --- mobile-ish viewport ----------------------------------------------
  await checkMobile()
  await page.screenshot(join(artifactsDir, 'owner-mobile.png')).catch(() => undefined)

  // --- console errors ----------------------------------------------------
  console.log('\nConsole:')
  check(
    'no console errors or uncaught exceptions during the run',
    consoleErrors.length === 0,
    consoleErrors.slice(0, 10).join(' || '),
  )
  const unexpectedNetworkErrors = expectedNetworkErrors.filter(
    (entry) =>
      !(
        entry.url.includes('/api/admin/settings') &&
        (entry.status === 403 || /status of 403/.test(entry.text))
      ) &&
      // The Email section deliberately sends a test email to a dead SMTP
      // port; the resulting 502 on the test endpoint is expected (and the
      // failure surface itself is asserted in checkOwnerSettings).
      !(
        entry.url.includes('/api/admin/settings/email/test') &&
        (entry.status === 502 || /status of 502/.test(entry.text))
      ),
  )
  check(
    'only the expected instance-admin 403 and test-email 502 appear in the browser network log',
    unexpectedNetworkErrors.length === 0,
    unexpectedNetworkErrors.map((entry) => entry.text).join(' || '),
  )
  if (process.env.DEBUG_UI && expectedNetworkErrors.length > 0) {
    console.log(`  [debug] expected network-log errors: ${expectedNetworkErrors.map((entry) => `${entry.status} ${entry.url}`).join(', ')}`)
  }

  // --- summary -----------------------------------------------------------
  console.log('\n=================================')
  console.log(`${passes} checks passed, ${failures.length} failed`)
  if (failures.length > 0) {
    console.log('Failures:')
    for (const failure of failures) console.log(`  - ${failure}`)
    const shot = await failWithScreenshot('failure')
    if (shot) console.log(`Failure screenshot: ${shot}`)
    console.log(`Artifacts kept for debugging: ${artifactsDir}`)
    keepArtifacts = true
    process.exitCode = 1
    return
  }
  await rm(artifactsDir, { recursive: true, force: true })
  console.log('All checks passed. Screenshots removed (temp cleaned).')
}

/** Kill children and remove temp dirs (always runs). */
async function cleanup() {
  if (watchdogTimer) clearInterval(watchdogTimer)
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
  if (chromeProfileDir) await rm(chromeProfileDir, { recursive: true, force: true }).catch(() => undefined)
}

main()
  .catch(async (err) => {
    keepArtifacts = true
    console.error(`\nFATAL: ${err?.stack || err}`)
    if (server?.getLog) {
      const log = server.getLog().trim()
      if (log) console.error(`\n--- server log ---\n${log.slice(-4000)}\n------------------`)
    }
    if (page && artifactsDir) {
      const shot = await failWithScreenshot('fatal')
      if (shot) console.error(`Failure screenshot: ${shot}`)
    }
    process.exitCode = 1
  })
  .finally(async () => {
    await cleanup()
  })
