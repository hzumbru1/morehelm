#!/usr/bin/env node
/**
 * Real headless-Chrome E2E smoke test for MoreHelm's enterprise & productivity UI
 * (Legal gate, Settings -> Apps & tools / Governance / SCIM 2.0, Account -> TOTP 2FA /
 * Instructions / Memory / MCP Credentials, Research rail, Temporary chat).
 *
 * Boots a real MoreHelm server (`apps/server/src/index.ts`) serving `apps/web/dist`
 * with an in-memory PGlite DB + INSTANCE_SECRET_KEY, drives headless Chrome over CDP,
 * and fails on any missing UI element, API failure, console error, or uncaught exception.
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SERVER_ENTRY = join(REPO_ROOT, 'apps/server/src/index.ts')
const TSX_BIN = join(REPO_ROOT, 'node_modules/.bin/tsx')

function resolveChromeBin() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN
  const candidates =
    process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : process.platform === 'win32'
        ? [
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
            'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
          ]
  return candidates.find((p) => existsSync(p)) || candidates[0]
}

const CHROME_BIN = resolveChromeBin()

let passed = 0
const failures = []
const consoleErrors = []
const pageErrors = []

function check(label, ok, detail = '') {
  if (ok) {
    passed += 1
    console.log(`  ✓ ${label}`)
    return true
  }
  const msg = detail ? `${label} — ${detail}` : label
  failures.push(msg)
  console.log(`  ✗ ${msg}`)
  return false
}

async function freePort() {
  return new Promise((res, rej) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address()
      s.close(() => res(addr.port))
    })
    s.on('error', rej)
  })
}

async function waitForHttp(url, timeoutMs = 15000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url)
      if (r.ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Timed out waiting for ${url}`)
}

class CdpPage {
  constructor(ws) {
    this.ws = ws
    this.seq = 0
    this.pending = new Map()
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw))
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      } else if (msg.method === 'Runtime.exceptionThrown') {
        pageErrors.push(msg.params?.exceptionDetails?.text || 'uncaught exception')
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        const txt = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ')
        consoleErrors.push(txt)
      }
    })
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval(expr) {
    const res = await this.send('Runtime.evaluate', {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    })
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
    }
    return res.result?.value
  }
  async waitFor(expr, label, timeoutMs = 10000) {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      if (await this.eval(expr)) return true
      await new Promise((r) => setTimeout(r, 120))
    }
    throw new Error(`Timed out waiting for: ${label}`)
  }
  async realClick(selector) {
    const pt = await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el) return null
      el.scrollIntoView({ block: 'center', inline: 'center' })
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)
    if (!pt) throw new Error(`Could not find ${selector} to click`)
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
  }
  async pressEscape() {
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  }
  async clickText(selector, text) {
    const clicked = await this.eval(`(() => {
      const els = [...document.querySelectorAll(${JSON.stringify(selector)})]
      const el = els.find(e => e.textContent && e.textContent.trim().includes(${JSON.stringify(text)}))
      if (!el) return false
      el.click()
      return true
    })()`)
    if (!clicked) throw new Error(`Could not find ${selector} containing "${text}"`)
  }
}

async function main() {
  if (!existsSync(CHROME_BIN)) {
    throw new Error(`Chrome not found at ${CHROME_BIN}`)
  }
  const hubPort = await freePort()
  const cdpPort = await freePort()
  const baseUrl = `http://127.0.0.1:${hubPort}`
  const userDataDir = await mkdtemp(join(tmpdir(), 'morehelm-enterprise-smoke-'))

  const serverProc = spawn(TSX_BIN, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: String(hubPort),
      PUBLIC_URL: baseUrl,
      DATABASE_URL: ':memory:',
      WEB_DIST: join(REPO_ROOT, 'apps/web/dist'),
      INSTANCE_SECRET_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      MOREHELM_ALLOW_LOCAL_TERMINAL: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let chromeProc
  let ws
  try {
    await waitForHttp(`${baseUrl}/health`)
    console.log(`Live hub booted at ${baseUrl}`)

    // 1. Verify /api/legal/documents live
    const legalRes = await fetch(`${baseUrl}/api/legal/documents`)
    const legalJson = await legalRes.json()
    check('GET /api/legal/documents serves Apache-2.0 live', legalRes.ok && legalJson.licenseName === 'Apache-2.0')

    // 2. Launch headless Chrome
    chromeProc = spawn(
      CHROME_BIN,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--window-size=1280,900',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    await waitForHttp(`http://127.0.0.1:${cdpPort}/json/version`)
    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()
    const target = targets.find((t) => t.type === 'page')
    ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((r) => ws.once('open', r))
    const page = new CdpPage(ws)
    await page.send('Page.enable')
    await page.send('Runtime.enable')
    await page.send('Network.enable')

    // 3. Open Login page and test License/Terms viewer before sign-in
    await page.send('Page.navigate', { url: baseUrl })
    await page.waitFor(`document.body.textContent.includes('MoreHelm')`, 'login screen')
    check('Login screen renders License/Terms link', await page.eval(`document.body.textContent.includes('License, Terms of Use')`))
    await page.clickText('button', 'License, Terms of Use')
    await page.waitFor(`!!document.querySelector('[role="dialog"]') && document.body.textContent.includes('Apache-2.0')`, 'pre-login legal modal')
    check('Pre-login Legal modal opens and shows Apache-2.0 terms', true)
    await page.clickText('[role="dialog"] button', 'Close')

    // 4. Register first account via real UI API + set cookie
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'live-owner@example.com',
        password: 'live-owner-password-1234',
        name: 'Live Owner',
      }),
    })
    check('First account registers live via POST /api/auth/register', regRes.status === 200)
    const setCookie = regRes.headers.get('set-cookie') || ''
    const match = /wb_session=([^;]+)/.exec(setCookie)
    if (!match) throw new Error('Missing wb_session cookie')
    await page.send('Network.setCookie', {
      name: 'wb_session',
      value: match[1],
      url: baseUrl,
      path: '/',
      httpOnly: true,
    })

    // 5. Reload signed-in app -> Legal Acceptance Gate appears
    await page.send('Page.navigate', { url: baseUrl })
    const gateAppeared = await page.waitFor(
      `document.body.textContent.includes('Review & accept MoreHelm Terms of Use')`,
      'legal acceptance gate',
    )
    check('First-run Legal Acceptance Gate modal appears on sign-in', gateAppeared)
    await page.eval(`document.querySelector('[role="dialog"] input[type="checkbox"]').click()`)
    await page.clickText('[role="dialog"] button', 'Accept & continue')
    const gateDismissed = await page.waitFor(
      `!document.body.textContent.includes('Review & accept MoreHelm Terms of Use')`,
      'legal modal dismissed',
    )
    // First-run setup wizard opens automatically once when the user has 0 devices.
    const wizardOpened = await page.waitFor(
      `!!document.querySelector('[aria-label="First-run setup wizard"]')`,
      'first-run setup wizard auto-open',
    )
    check('First-run setup wizard opens automatically once for 0-device users', wizardOpened)
    // Claim the pairing code the way the installer does; the wizard must move on by itself.
    await page.eval(`(() => {
      const inp = document.querySelector('#first-run-sandbox-root')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(inp, '/srv/projects')
      inp.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await page.clickText('[aria-label="First-run setup wizard"] button', 'Get the command')
    await page.waitFor(`!!document.querySelector('.first-run-wizard .settings-code-block')`, 'pairing command')
    const pairCode = await page.eval(
      `/--pair-code (\\S+)/.exec(document.querySelector('.first-run-wizard .settings-code-block').textContent)[1]`,
    )
    // On a plain http address there is no navigator.clipboard, and the dialog holds the focus.
    const copyPoint = await page.eval(`(() => {
      Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
      document.addEventListener('copy', (e) => { window.__copied = e.target.value }, { once: true })
      const btn = [...document.querySelectorAll('.first-run-wizard button')].find((b) => b.textContent === 'Copy command')
      btn.scrollIntoView({ block: 'center' })
      const r = btn.getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })()`)
    for (const type of ['mousePressed', 'mouseReleased']) {
      await page.send('Input.dispatchMouseEvent', { type, ...copyPoint, button: 'left', clickCount: 1 })
    }
    const copiedCommand = await page.waitFor(
      `window.__copied === document.querySelector('.first-run-wizard .settings-code-block').textContent && document.activeElement.textContent === 'Copied'`,
      'pairing command copied without navigator.clipboard',
    )
    check('Copy command copies the command on a plain http address and keeps focus on the button', copiedCommand)
    const claimRes = await fetch(`${baseUrl}/api/pair/claim`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        code: pairCode,
        name: 'Smoke computer',
        baseUrl: 'http://127.0.0.1:9',
        token: 'smoke-test-token-0123456789abcdef',
      }),
    })
    const claimJson = await claimRes.json()
    const movedOn = await page.waitFor(
      `document.querySelector('.first-run-step.active')?.textContent.includes('Find models')`,
      'wizard step 2 after pairing',
    )
    check('First-run setup wizard moves to step 2 once the computer connects', movedOn)
    await page.eval(`(async () => {
      const { csrfToken } = await (await fetch('/api/auth/csrf')).json()
      await fetch('/api/devices/${claimJson.deviceId}', { method: 'DELETE', headers: { 'x-csrf-token': csrfToken } })
    })()`)
    await page.clickText('[aria-label="First-run setup wizard"] button', 'Back')
    await page.clickText('[aria-label="First-run setup wizard"] button', 'Skip for now')
    await page.waitFor(`!document.querySelector('[role="dialog"]')`, 'first-run wizard dismissed')
    const acceptCheckRes = await fetch(`${baseUrl}/api/account/legal-acceptance`, {
      headers: { cookie: `wb_session=${match[1]}` },
    })
    const acceptCheckJson = acceptCheckRes.ok ? await acceptCheckRes.json() : null
    const persistedApi = Boolean(
      acceptCheckRes.ok && acceptCheckJson?.accepted === true && acceptCheckJson?.acceptedAt,
    )
    // Reload the app and assert the legal gate does NOT reappear (#26).
    await page.send('Page.navigate', { url: baseUrl })
    const reloadedMain = await page.waitFor(
      `document.body.textContent.includes('New conversation')`,
      'main workspace after reload',
    )
    const gateGoneAfterReload = await page.eval(`!document.querySelector('[role="dialog"]')`)
    check(
      'Accepting legal terms dismisses gate and persists across reload & API',
      gateDismissed && persistedApi && reloadedMain && gateGoneAfterReload,
      `dismissed=${gateDismissed} api=${persistedApi} reload=${reloadedMain} noDialog=${gateGoneAfterReload}`,
    )

    // 6. Verify Chat-First sidebar controls (New conversation, Temporary chat, Help & legal -> License & terms)
    check(
      'Sidebar shows "New conversation" and Temporary chat trigger',
      await page.eval(
        `document.body.textContent.includes('New conversation') && !!document.querySelector('button[aria-label="Temporary chat"]')`,
      ),
    )
    await page.realClick('button[aria-label="Help and legal"]')
    await page.waitFor(`document.body.textContent.includes('License & terms')`, 'help and legal menu')
    check('Sidebar Help & legal menu shows "License & terms"', true)
    await page.pressEscape()
    await page.waitFor(`!document.querySelector('[role="menu"]')`, 'help and legal menu closed')

    // 7. Open Settings -> Apps & tools, Workspace -> Governance, Workspace -> SCIM 2.0
    await page.clickText('button', 'Settings')
    await page.waitFor(`!!document.querySelector('section[aria-label="Settings"]')`, 'Settings drawer')
    await page.clickText('[role="tab"]', 'Apps & tools')
    await page.clickText('[role="tab"]', 'MCP servers')
    await page.waitFor(`document.body.textContent.includes('Add MCP servers')`, 'MCP servers tab')
    await page.clickText('[role="tab"]', 'Skills')
    await page.waitFor(`document.body.textContent.includes('New skill')`, 'Skills tab')
    check('Settings -> Apps & tools renders live', true)

    await page.clickText('[role="tab"]', 'Workspace')
    await page.clickText('[role="tab"]', 'Governance')
    await page.waitFor(`document.body.textContent.includes('Workspace governance')`, 'Governance panel')
    check('Settings -> Workspace -> Governance renders live', true)

    await page.clickText('[role="tab"]', 'SCIM 2.0')
    await page.waitFor(`document.body.textContent.includes('SCIM 2.0 user & group provisioning')`, 'SCIM 2.0 panel')
    check('Settings -> Workspace -> SCIM 2.0 renders live', true)

    // Create a SCIM bearer token right in the real browser UI!
    await page.eval(`(() => {
      const inp = document.querySelector('input[placeholder*="Okta"]')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(inp, 'Live Chrome Test Token')
      inp.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await page.clickText('button', 'Create bearer token')
    await page.waitFor(`document.body.textContent.includes('New bearer token')`, 'SCIM token created banner')
    check('Creating a SCIM bearer token works live in Chrome UI', true)

    // 8. Open Account -> verify Account tab inside Settings with TOTP 2FA, Custom instructions, Memory
    await page.eval(`document.querySelector('button[aria-label="Account"]')?.click()`)
    await page.waitFor(`document.body.textContent.includes('Two-factor authentication (TOTP)')`, 'Account TOTP section')
    check(
      'Account opens inside Settings on the Account tab',
      await page.eval(
        `!!document.querySelector('section[aria-label="Settings"]') && document.querySelector('section[aria-label="Settings"] [role="tab"][data-state="active"]')?.textContent?.trim() === 'Account'`,
      ),
    )
    check('Account -> TOTP 2FA section renders live', true)
    check('Account -> Custom instructions renders live', await page.eval(`document.body.textContent.includes('Custom instructions')`))
    check('Account -> Memory renders live', await page.eval(`document.querySelector('section[aria-label="Memory"]') !== null`))

    await page.waitFor(
      `[...document.querySelectorAll('button')].some((b) => (b.textContent || '').includes('Set up two-factor authentication'))`,
      'TOTP setup form',
    )
    await page.eval(`(() => {
      const btn = [...document.querySelectorAll('button')].find((b) =>
        (b.textContent || '').includes('Set up two-factor authentication'),
      )
      const inp = btn?.closest('form')?.querySelector('input[type="password"]')
      if (!inp) throw new Error('TOTP setup password input not found')
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(inp, 'live-owner-password-1234')
      inp.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await page.waitFor(
      `(() => {
        const btn = [...document.querySelectorAll('button')].find((b) =>
          (b.textContent || '').includes('Set up two-factor authentication'),
        )
        return !!btn && !btn.disabled
      })()`,
      'TOTP setup button enabled',
    )
    await page.clickText('button', 'Set up two-factor authentication')
    await page.waitFor(`document.body.textContent.includes('otpauth://totp/')`, 'TOTP setup secret')
    check('TOTP 2FA enrollment generates live Base32 secret & otpauth URI in UI', true)

    // 9. Zero console errors / uncaught exceptions
    check('Zero browser console errors', consoleErrors.length === 0, consoleErrors.join('; '))
    check('Zero uncaught JS page exceptions', pageErrors.length === 0, pageErrors.join('; '))

    console.log(`\nEnterprise UI Smoke Summary: ${passed} passed, ${failures.length} failed`)
    if (failures.length > 0) process.exitCode = 1
  } finally {
    try { ws?.close() } catch {}
    try { chromeProc?.kill('SIGTERM') } catch {}
    try { serverProc?.kill('SIGTERM') } catch {}
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {})
  }
}

main().catch((err) => {
  console.error('SMOKE FAILED:', err)
  process.exit(1)
})
