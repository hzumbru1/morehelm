#!/usr/bin/env node
/**
 * Real click-through interactive E2E regression suite for MoreHelm's core UI flows:
 *   1. Personal vs Admin Settings separation (Settings -> Account, Admin -> Remote access)
 *   2. Remote Access inline validation (.ui-field-error in viewport + focus) & state hygiene
 *   3. Unified Plugin Installer JSONC parsing + literal [REDACTED] CLI arg save guard
 *   4. Settings instant search (`/` shortcut -> cloudflare & hub-hosted jumps)
 *   5. 390x844 & 375x667 mobile modal tab bounds (zero horizontal clipping)
 *   6. Zero uncaught page errors and zero console errors across the entire run
 *
 * Boots an ephemeral in-memory MoreHelm hub serving `apps/web/dist` and drives
 * headless Chrome over CDP with zero extra npm dependencies.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SERVER_ENTRY = join(REPO_ROOT, 'apps/server/src/index.ts')
const WEB_DIST = join(REPO_ROOT, 'apps/web/dist')
const TSX_BIN = join(REPO_ROOT, `node_modules/.bin/tsx${process.platform === 'win32' ? '.cmd' : ''}`)

const CHROME_CANDIDATES =
  process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium']
    : process.platform === 'win32'
      ? [
          'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
          'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        ]
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser']

const CHROME_BIN = process.env.CHROME_BIN || CHROME_CANDIDATES.find((p) => existsSync(p)) || CHROME_CANDIDATES[0]
const ACTIVE_TAB_EXPR = `document.querySelector('section[aria-label="Settings"] .settings-tabs-list [role="tab"][data-state="active"]')?.textContent?.trim()`
const JSONC_SNIPPET =
  '// cursor comment\n{ "mcpServers": { "demo": { "command": "npx", "args": ["-y", "@example/mcp", "--api-key=secret-123"] } } }'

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function freePort() {
  return new Promise((res, rej) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => res(port))
    })
    srv.on('error', rej)
  })
}

async function waitForHttp(url, timeoutMs = 20_000, getLog = null) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      if ((await fetch(url)).ok) return
    } catch { /* retry until ready */ }
    await sleep(150)
  }
  const tail = getLog ? `\n${getLog()}` : ''
  throw new Error(`Timed out waiting for ${url}${tail}`)
}

async function stopChild(proc) {
  if (!proc || proc.exitCode !== null) return
  try { proc.kill('SIGTERM') } catch { return }
  const deadline = Date.now() + 3_000
  while (proc.exitCode === null && Date.now() < deadline) await sleep(50)
  if (proc.exitCode === null) {
    try { proc.kill('SIGKILL') } catch { /* already exited */ }
  }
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
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params?.exceptionDetails
        pageErrors.push(d?.exception?.description || d?.text || 'uncaught exception')
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        consoleErrors.push((msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' '))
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

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
    return res.result?.value
  }

  async waitFor(expr, label, timeoutMs = 10_000) {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      if (await this.eval(expr)) return true
      await sleep(100)
    }
    throw new Error(`Timed out waiting for: ${label}`)
  }

  async setViewport(width, height, mobile = false) {
    await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile })
    await sleep(180)
  }

  async clickSelector(selector) {
    const ok = await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el) return false
      el.scrollIntoView({ block: 'center', inline: 'center' })
      el.click()
      return true
    })()`)
    if (!ok) throw new Error(`Could not find selector ${selector}`)
    await sleep(180)
  }

  async clickText(selector, text) {
    const ok = await this.eval(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => {
        const s = getComputedStyle(e)
        if (s.display === 'none' || s.visibility === 'hidden') return false
        const r = e.getBoundingClientRect()
        return r.width > 0 && r.height > 0 && (e.textContent || '').trim().includes(${JSON.stringify(text)})
      })
      if (!el) return false
      el.scrollIntoView({ block: 'center', inline: 'center' })
      el.click()
      return true
    })()`)
    if (!ok) throw new Error(`Could not find visible ${selector} containing "${text}"`)
    await sleep(200)
  }

  async realClickSelector(selector) {
    const pt = await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el) return null
      el.scrollIntoView({ block: 'center', inline: 'center' })
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null
    })()`)
    if (!pt) throw new Error(`Could not find visible selector ${selector} for pointer click`)
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
    await sleep(200)
  }

  async realClickText(selector, text) {
    const pt = await this.eval(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => {
        const s = getComputedStyle(e)
        if (s.display === 'none' || s.visibility === 'hidden') return false
        const r = e.getBoundingClientRect()
        return r.width > 0 && r.height > 0 && (e.textContent || '').trim().includes(${JSON.stringify(text)})
      })
      if (!el) return null
      el.scrollIntoView({ block: 'center', inline: 'center' })
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)
    if (!pt) throw new Error(`Could not find visible ${selector} containing "${text}" for pointer click`)
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
    await sleep(200)
  }

  async setValue(selector, value) {
    const ok = await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)})
      if (!el) return false
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      if (!setter) return false
      el.focus()
      setter.call(el, ${JSON.stringify(value)})
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    })()`)
    if (!ok) throw new Error(`Could not set value on ${selector}`)
    await sleep(160)
  }

  async pressKey(key, code, vk) {
    const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }
    await this.send('Input.dispatchKeyEvent', { ...base, type: 'keyDown', text: key.length === 1 ? key : undefined })
    await this.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' })
    await sleep(160)
  }

  measureDialogTabs() {
    return this.eval(`(() => {
      const vw = window.innerWidth
      return [...document.querySelectorAll('[role="dialog"] [role="tab"]')].map((t) => {
        const r = t.getBoundingClientRect()
        return {
          label: t.textContent?.trim(),
          left: Math.round(r.left),
          right: Math.round(r.right),
          vw,
          fits: r.width > 0 && r.left >= -1 && r.right <= vw + 1,
        }
      })
    })()`)
  }

  installButtonState() {
    return this.eval(`(() => {
      const dlg = document.querySelector('[role="dialog"]')
      const text = dlg?.textContent || ''
      const btn = [...(dlg?.querySelectorAll('button') || [])].find((b) =>
        (b.textContent || '').includes('Install 1 server'),
      )
      return {
        parsedOk: text.includes('1 MCP server detected from JSON') && !text.includes('Could not parse'),
        hasRedactedWarning: text.includes('Redacted arg required') && text.includes('literal [REDACTED]'),
        disabled: Boolean(btn?.disabled),
        present: Boolean(btn),
        hasReplacementInput: Boolean(document.querySelector('#snippet-arg-demo-2')),
      }
    })()`)
  }
}

const SHOTS_FLAG = process.argv.indexOf('--screenshots')
const SHOTS_DIR = SHOTS_FLAG !== -1 ? process.argv[SHOTS_FLAG + 1] : null

async function saveShot(page, name) {
  if (!SHOTS_DIR) return
  const { mkdir, writeFile } = await import('node:fs/promises')
  await mkdir(SHOTS_DIR, { recursive: true })
  const res = await page.send('Page.captureScreenshot', { format: 'png' })
  await writeFile(join(SHOTS_DIR, `${name}.png`), Buffer.from(res.data, 'base64'))
}

async function runFlows(page) {
  // Flow 1: Personal vs Admin Settings separation
  console.log('\nFlow 1: Personal vs Admin Settings separation')
  await page.clickSelector('button[aria-label="Settings"]')
  await page.waitFor(`!!document.querySelector('section[aria-label="Settings"]')`, 'Settings drawer')
  const defaultTab = await page.eval(ACTIVE_TAB_EXPR)
  check('Sidebar Settings opens Personal -> Account by default', defaultTab === 'Account', `got "${defaultTab}"`)

  await page.clickSelector('button[aria-label="Admin"]')
  await page.waitFor(`${ACTIVE_TAB_EXPR} === 'Remote access'`, 'Remote access active tab')
  await page.waitFor(`!!document.querySelector('#remote-access-mode')`, 'Remote access mode cards')
  check('Sidebar Admin opens Admin & Server -> Remote access directly', true)

  // Flow 2: Remote Access inline validation & state hygiene
  console.log('\nFlow 2: Remote Access inline validation & state hygiene')
  await page.clickText('[role="radio"]', 'Cloudflare Named Tunnel')
  await page.waitFor(`!!document.querySelector('#remote-access-public-url')`, 'Public HTTPS URL input')
  await page.setValue('#remote-access-public-url', '')
  await page.clickText('section[aria-label="Settings"] button[type="submit"]', 'Save & connect')
  await page.waitFor(`!!document.querySelector('#remote-access-public-url-error.ui-field-error')`, 'inline URL error')
  await sleep(200)

  const urlVal = await page.eval(`(() => {
    const err = document.querySelector('#remote-access-public-url-error.ui-field-error')
    if (!err) return null
    const r = err.getBoundingClientRect()
    return {
      text: err.textContent?.trim() || '',
      inViewport: r.width > 0 && r.height > 0 && r.top >= 0 && r.bottom <= window.innerHeight,
      activeId: document.activeElement?.id || '',
      rect: { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: window.innerHeight },
    }
  })()`)
  check('Empty Cloudflare Named Tunnel URL shows visible inline .ui-field-error inside viewport', Boolean(urlVal?.text && urlVal.inViewport), JSON.stringify(urlVal))
  check('Validation error moves focus directly to #remote-access-public-url', urlVal?.activeId === 'remote-access-public-url', `activeId="${urlVal?.activeId}"`)

  await page.clickText('[role="radio"]', 'Off (Local / Private only)')
  await sleep(150)
  const remainingErrors = await page.eval(`document.querySelectorAll('section[aria-label="Settings"] .ui-field-error, section[aria-label="Settings"] [role="alert"]').length`)
  check('Switching Remote access mode to Off clears validation errors cleanly', remainingErrors === 0, `remaining=${remainingErrors}`)

  // Flow 3: Unified Plugin Installer — JSONC + Redacted Arg Guard
  console.log('\nFlow 3: Unified Plugin Installer — JSONC + Redacted Arg Guard')
  await page.clickText('section[aria-label="Settings"] [role="tab"]', 'Apps & tools')
  await page.waitFor(`[...document.querySelectorAll('section[aria-label="Settings"] button')].some((b) => (b.textContent || '').includes('Add plugin or connector'))`, 'Add plugin CTA')
  await page.clickText('section[aria-label="Settings"] button', 'Add plugin or connector')
  await page.waitFor(`!!document.querySelector('[role="dialog"] textarea')`, 'Unified Plugin Installer dialog')

  await page.setValue('[role="dialog"] textarea', JSONC_SNIPPET)
  await page.waitFor(`document.querySelector('[role="dialog"]')?.textContent?.includes('1 MCP server detected from JSON')`, 'JSONC parsed preview')
  const initialState = await page.installButtonState()
  check('Commented JSONC parses cleanly without syntax error', initialState.parsedOk, JSON.stringify(initialState))
  check('Redacted CLI arg warning renders and disables Install button until filled', initialState.hasRedactedWarning && initialState.disabled && initialState.hasReplacementInput, JSON.stringify(initialState))

  await page.setValue('#snippet-arg-demo-2', '[REDACTED]')
  const literalState = await page.installButtonState()
  check('Typing literal [REDACTED] keeps Install button blocked', literalState.disabled, JSON.stringify(literalState))

  await page.setValue('#snippet-arg-demo-2', 'real-test-key-value')
  const filledState = await page.installButtonState()
  check('Providing a real replacement value unblocks Install button', filledState.present && !filledState.disabled && !filledState.hasRedactedWarning, JSON.stringify(filledState))

  await page.clickText('[role="dialog"] button', 'Cancel')
  await page.waitFor(`!document.querySelector('[role="dialog"]')`, 'installer dialog closed')

  // Flow 4: Settings instant search (`/` shortcut)
  console.log('\nFlow 4: Settings instant search')
  await page.eval(`if (document.activeElement instanceof HTMLElement) document.activeElement.blur()`)
  await page.pressKey('/', 'Slash', 191)
  check('Pressing "/" inside Settings focuses instant search input', await page.eval(`document.activeElement?.classList?.contains('settings-search-input') === true`))

  await page.setValue('.settings-search-input', 'cloudflare')
  await page.waitFor(`!!document.querySelector('.settings-search-result')`, 'cloudflare search results')
  await page.pressKey('Enter', 'Enter', 13)
  await page.waitFor(`${ACTIVE_TAB_EXPR} === 'Remote access'`, 'jump to Remote access')
  check('Searching "cloudflare" jumps directly to Remote access tab', true)

  await page.setValue('.settings-search-input', 'hub-hosted')
  await page.waitFor(`!!document.querySelector('.settings-search-result')`, 'hub-hosted search results')
  await page.pressKey('Enter', 'Enter', 13)
  await page.waitFor(`${ACTIVE_TAB_EXPR} === 'Apps & tools'`, 'jump to Apps & tools')
  await page.waitFor(`[...document.querySelectorAll('section[aria-label="Settings"] [role="tab"][data-state="active"]')].some((t) => (t.textContent || '').includes('MCP servers'))`, 'MCP servers sub-tab active')
  check('Searching "hub-hosted" jumps directly to Apps & tools -> MCP servers', true)

  // Flow 5: 390px & 375px Mobile Modal Tab Bounds
  console.log('\nFlow 5: 390px & 375px mobile modal tab bounds')
  await page.setViewport(390, 844, true)
  await page.clickText('section[aria-label="Settings"] button', 'Add plugin or connector')
  await page.waitFor(`document.querySelectorAll('[role="dialog"] [role="tab"]').length >= 2`, 'mobile installer tabs')
  const installerTabs = await page.measureDialogTabs()
  check('390x844 Add plugin or connector modal tabs fit strictly within viewport', installerTabs.length >= 2 && installerTabs.every((t) => t.fits), JSON.stringify(installerTabs))
  await page.clickText('[role="dialog"] button', 'Cancel')
  await page.waitFor(`!document.querySelector('[role="dialog"]')`, 'mobile installer closed')

  await page.setViewport(375, 667, true)
  await page.clickText('section[aria-label="Settings"] button', 'Close')
  await page.waitFor(`!document.querySelector('section[aria-label="Settings"]')`, 'Settings closed')
  await page.clickSelector('button[aria-label="Open workspace menu"]')
  await page.waitFor(`!!document.querySelector('#workspace-sidebar.open')`, 'mobile sidebar open')
  await page.realClickSelector('button[aria-label="Help and legal"]')
  await page.waitFor(`!!document.querySelector('[role="menu"]')`, 'Help and legal menu')
  await page.clickText('[role="menuitem"]', 'License & terms')
  await page.waitFor(`document.querySelectorAll('[role="dialog"] [role="tab"]').length >= 3`, 'Legal modal tabs')
  const legalTabs = await page.measureDialogTabs()
  check('375x667 LegalModal (Terms / Disclaimer / License) tabs fit strictly within viewport', legalTabs.length >= 3 && legalTabs.every((t) => t.fits), JSON.stringify(legalTabs))
  await page.clickText('[role="dialog"] button', 'Close')
  await page.waitFor(`!document.querySelector('[role="dialog"]')`, 'Legal modal closed')

  // Flow 6: Outbound Tunnel device migration, key rotation, and tunnel edit guard
  console.log('\nFlow 6: Outbound Tunnel device migration, key rotation, and tunnel edit guard')
  await page.setViewport(1280, 900, false)
  const createdDevice = await page.eval(`(async () => {
    const csrfRes = await fetch('/api/auth/csrf', { credentials: 'same-origin' })
    const { csrfToken } = await csrfRes.json()
    const res = await fetch('/api/devices', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-csrf-token': csrfToken },
      body: JSON.stringify({
        name: 'Alice Workstation',
        kind: 'open-terminal',
        baseUrl: 'http://100.64.0.10:18080',
        token: 'direct-test-token-1234',
      }),
    })
    return { status: res.status, body: await res.json() }
  })()`)
  check('Seeded Direct open-terminal device via API', createdDevice?.status === 200 && createdDevice.body?.transport !== 'tunnel', JSON.stringify(createdDevice))

  await page.eval(`window.__e2eBeforeReload = true`)
  await page.send('Page.reload')
  await page.waitFor(
    `!window.__e2eBeforeReload && [...document.querySelectorAll('nav button, aside button')].some((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 && (b.textContent || '').includes('Devices') })`,
    'app reloaded with visible Devices nav button',
  )
  await page.clickText('nav button, aside button', 'Devices')
  await page.waitFor(`(document.body?.textContent || "").includes('Alice Workstation')`, 'Alice Workstation visible in Devices')
  const hasDirectTag = await page.eval(`[...document.querySelectorAll('.device-card .ui-tag')].some((t) => t.textContent?.trim() === 'Direct')`)
  check('Direct device card displays Direct tag', hasDirectTag)

  await page.realClickSelector('button[aria-label="Device actions for Alice Workstation"]')
  await page.waitFor(`!!document.querySelector('[role="menu"]')`, 'Device actions menu')
  await page.clickText('[role="menuitem"]', 'Switch to Tunnel')
  await page.waitFor(`document.querySelector('[role="dialog"]')?.textContent?.includes('Switch Alice Workstation to Outbound Tunnel')`, 'Switch to Tunnel dialog')
  await saveShot(page, 'tunnel-modal-confirm-desktop')
  await page.clickText('[role="dialog"] button', 'Switch to Tunnel')
  await page.waitFor(`document.querySelector('[role="dialog"] .pair-command')?.textContent?.includes('MOREHELM_TUNNEL_TOKEN=')`, 'One-time tunnel migration command')

  const firstUnixCmd = await page.eval(`document.querySelector('[role="dialog"] .pair-command')?.textContent || ''`)
  check('Migration modal renders quoted Unix tunnel command with device ID and env tunnel token', firstUnixCmd.includes('--transport tunnel') && firstUnixCmd.includes('--device-id') && firstUnixCmd.includes('MOREHELM_TUNNEL_TOKEN='), firstUnixCmd)

  await page.realClickText('[role="dialog"] [role="tab"]', 'Windows')
  await page.waitFor(`document.querySelector('[role="dialog"] .pair-command')?.textContent?.includes('-Transport tunnel')`, 'Windows tunnel command')
  await page.clickSelector('[role="dialog"] [role="switch"]')
  await page.waitFor(`document.querySelector('[role="dialog"] .pair-command')?.textContent?.includes('CF_ACCESS_CLIENT_ID')`, 'CF Access placeholders')
  await saveShot(page, 'tunnel-modal-command-desktop')

  await page.setViewport(390, 844, true)
  await sleep(150)
  const tunnelModalTabs = await page.measureDialogTabs()
  check('390x844 DeviceTunnelModal OS tabs fit strictly within viewport', tunnelModalTabs.length >= 2 && tunnelModalTabs.every((t) => t.fits), JSON.stringify(tunnelModalTabs))
  await saveShot(page, 'tunnel-modal-command-mobile')

  await page.setViewport(1280, 900, false)
  await page.clickText('[role="dialog"] button', 'Done')
  await page.waitFor(`!document.querySelector('[role="dialog"]')`, 'Switch to Tunnel dialog closed')
  await page.waitFor(`[...document.querySelectorAll('.device-card .ui-tag')].some((t) => (t.textContent || '').includes('Tunnel'))`, 'Device card updated to Tunnel tag')
  check('Migrated device card updates to Tunnel tag', true)

  await page.realClickSelector('button[aria-label="Device actions for Alice Workstation"]')
  await page.waitFor(`!!document.querySelector('[role="menu"]')`, 'Tunnel device actions menu')
  await page.clickText('[role="menuitem"]', 'Rotate tunnel key')
  await page.waitFor(`document.querySelector('[role="dialog"]')?.textContent?.includes('Rotate tunnel key for Alice Workstation')`, 'Rotate tunnel key dialog')
  const staleCmdBeforeRotate = await page.eval(`Boolean(document.querySelector('[role="dialog"] .pair-command'))`)
  check('Reopening DeviceTunnelModal starts clean with previous one-time token cleared', !staleCmdBeforeRotate)
  await page.clickText('[role="dialog"] button', 'Rotate tunnel key')
  await page.waitFor(`Boolean(document.querySelector('[role="dialog"] .pair-command'))`, 'Rotated tunnel command')
  await page.realClickText('[role="dialog"] [role="tab"]', 'macOS / Linux')
  await page.waitFor(`document.querySelector('[role="dialog"] .pair-command')?.textContent?.includes('MOREHELM_TUNNEL_TOKEN=')`, 'Rotated Unix tunnel command')
  const rotatedUnixCmd = await page.eval(`document.querySelector('[role="dialog"] .pair-command')?.textContent || ''`)
  check('Key rotation issues a distinct fresh tunnel token', Boolean(rotatedUnixCmd) && rotatedUnixCmd !== firstUnixCmd)
  await page.clickText('[role="dialog"] button', 'Done')
  await page.waitFor(`!document.querySelector('[role="dialog"]')`, 'Rotate dialog closed')

  await page.realClickSelector('button[aria-label="Device actions for Alice Workstation"]')
  await page.waitFor(`!!document.querySelector('[role="menu"]')`, 'Tunnel device edit menu')
  await page.clickText('[role="menuitem"]', 'Edit')
  await page.waitFor(`!!document.querySelector('.device-edit-form')`, 'Tunnel device edit form')
  const tunnelEditClean = await page.eval(`(() => {
    const form = document.querySelector('.device-edit-form')
    return Boolean(form) && !form.querySelector('input[placeholder*=":18080"]') && (form.textContent || '').includes('Rotate tunnel key')
  })()`)
  check('Editing a tunneled device hides direct Base URL/Token inputs and allows renaming', tunnelEditClean)
  await page.setValue('.device-edit-form input[aria-label="Device name"]', 'Alice Tunnel PC')
  await page.clickText('.device-edit-form button[type="submit"]', 'Save')
  await page.waitFor(`!document.querySelector('.device-edit-form') && (document.body?.textContent || "").includes('Alice Tunnel PC')`, 'Tunneled device renamed')
  check('Renaming a tunneled device saves cleanly without Base URL error', true)

  // Flow 7: Clean console & page health
  console.log('\nFlow 7: Clean console & page health')
  check('Zero browser console.error messages', consoleErrors.length === 0, consoleErrors.join('; '))
  check('Zero uncaught pageerror exceptions', pageErrors.length === 0, pageErrors.join('; '))
}

async function main() {
  if (!existsSync(join(WEB_DIST, 'index.html'))) {
    throw new Error(`Built web bundle missing at ${WEB_DIST}. Run "npm run build -w apps/web" first.`)
  }
  if (!existsSync(CHROME_BIN)) throw new Error(`Chrome binary not found at ${CHROME_BIN}`)

  const hubPort = await freePort()
  const cdpPort = await freePort()
  const baseUrl = `http://127.0.0.1:${hubPort}`
  const userDataDir = await mkdtemp(join(tmpdir(), 'morehelm-e2e-flows-'))
  let serverLog = ''

  const serverProc = spawn(TSX_BIN, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: String(hubPort),
      PUBLIC_URL: baseUrl,
      DATABASE_URL: ':memory:',
      WEB_DIST,
      INSTANCE_SECRET_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      MOREHELM_ALLOW_LOCAL_TERMINAL: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  serverProc.stderr?.on('data', (d) => { serverLog = (serverLog + String(d)).slice(-2000) })

  let chromeProc
  let ws
  try {
    await waitForHttp(`${baseUrl}/health`, 20_000, () => serverLog)
    console.log(`E2E hub booted at ${baseUrl}`)

    chromeProc = spawn(
      CHROME_BIN,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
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
    if (!target?.webSocketDebuggerUrl) throw new Error('No Chrome page target found')

    ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((r) => ws.once('open', r))
    const page = new CdpPage(ws)
    await page.send('Page.enable')
    await page.send('Runtime.enable')
    await page.send('Network.enable')
    await page.setViewport(1280, 900, false)

    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.com', password: 'alice-e2e-password-1234', name: 'Alice Example' }),
    })
    if (regRes.status !== 200) throw new Error(`Register failed (${regRes.status})`)
    const match = /wb_session=([^;]+)/.exec(regRes.headers.get('set-cookie') || '')
    if (!match) throw new Error('Missing wb_session cookie')
    await page.send('Network.setCookie', { name: 'wb_session', value: match[1], url: baseUrl, path: '/', httpOnly: true })

    await page.send('Page.navigate', { url: baseUrl })
    await page.waitFor(`(document.body?.textContent || "").includes('Review & accept MoreHelm Terms of Use')`, 'legal gate')
    await page.clickSelector('[role="dialog"] input[type="checkbox"]')
    await page.clickText('[role="dialog"] button', 'Accept & continue')
    await page.waitFor(`!!document.querySelector('[aria-label="First-run setup wizard"]')`, 'first-run setup wizard')
    await page.clickText('[aria-label="First-run setup wizard"] button', 'Skip for now')
    await page.waitFor(`!document.querySelector('[role="dialog"]')`, 'wizard dismissed')
    await page.waitFor(`!!document.querySelector('button[aria-label="Settings"]')`, 'sidebar ready')

    await runFlows(page)
    console.log(`\nInteractive E2E Summary: ${passed} passed, ${failures.length} failed`)
    if (failures.length > 0) process.exitCode = 1
  } finally {
    try { ws?.close() } catch { /* ignore close error */ }
    await stopChild(chromeProc)
    await stopChild(serverProc)
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {})
  }
}

main().catch((err) => {
  console.error('INTERACTIVE E2E FAILED:', err)
  process.exit(1)
})
