#!/usr/bin/env node
/**
 * Captures crisp, up-to-date 1440×900 UI screenshots (16 images: 01–15 dark
 * mode + 16 OLED True Black with open sidebar Appearance popover) for
 * `docs/guides/images/` against a throwaway local MoreHelm hub
 * (in-memory PGlite, in-process mock Open Terminal stub, dummy QA data,
 * zero real secrets or host paths).
 *
 * Usage:  node scripts/capture-guide-screenshots.mjs
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SERVER_ENTRY = join(REPO_ROOT, 'apps/server/src/index.ts')
const TSX_BIN = join(REPO_ROOT, 'node_modules/.bin/tsx')
const OUT_DIR = join(REPO_ROOT, 'docs/guides/images')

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

const CHROME = resolveChromeBin()

/**
 * Tiny in-process mock Open Terminal stub bound to an ephemeral loopback port.
 * Lets the Folder Picker and Chat workspace render clean `/Users/demo/workspace`
 * fixtures without ever exposing host paths or enabling local hub execution.
 */
function startMockOpenTerminalStub() {
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = url.pathname
    if (pathname === '/agents') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          agents: [
            {
              id: 'opencode',
              name: 'OpenCode',
              available: true,
              models: [
                { id: 'openai/gpt-5', name: 'GPT-5' },
                { id: 'anthropic/claude-sonnet-4', name: 'Claude Sonnet 4' },
                { id: 'local/qwen-35b', name: 'Qwen 35B Local' },
              ],
            },
          ],
        }),
      )
      return
    }
    if (pathname === '/files/list') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          dir: '/Users/demo/workspace',
          writable: true,
          entries: [
            { name: 'acme-api', type: 'directory' },
            { name: 'acme-web', type: 'directory' },
            { name: 'docs', type: 'directory' },
            { name: 'infra', type: 'directory' },
            { name: 'scripts', type: 'directory' },
            { name: 'README.md', type: 'file', size: 2480 },
            { name: 'package.json', type: 'file', size: 1120 },
          ],
        }),
      )
      return
    }
    if (pathname === '/files/read') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('# Demo Workspace\n\nClean fixture served by the local screenshot stub.\n')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  return new Promise((resolvePromise, rejectPromise) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolvePromise({ server, port: addr.port })
    })
    server.on('error', rejectPromise)
  })
}

async function freePort() {
  return new Promise((res, rej) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => res(p))
    })
    s.on('error', rej)
  })
}

async function waitHttp(url, ms = 15000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try {
      if ((await fetch(url)).ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 120))
  }
  throw new Error('timeout ' + url)
}

mkdirSync(OUT_DIR, { recursive: true })
const hubPort = await freePort()
const cdpPort = await freePort()
const mockOt = await startMockOpenTerminalStub()
const BASE = `http://127.0.0.1:${hubPort}`
const DEMO_PASSWORD = 'acme-demo-password-1234'
const userDataDir = await mkdtemp(join(tmpdir(), 'morehelm-guide-shots-'))

const server = spawn(TSX_BIN, [SERVER_ENTRY], {
  cwd: REPO_ROOT,
  env: {
    ...process.env,
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: String(hubPort),
    PUBLIC_URL: BASE,
    DATABASE_URL: ':memory:',
    WEB_DIST: join(REPO_ROOT, 'apps/web/dist'),
    INSTANCE_SECRET_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    MOREHELM_ALLOW_LOCAL_TERMINAL: '0',
  },
  stdio: 'ignore',
})

let chrome
let ws
try {
  await waitHttp(`${BASE}/health`)
  chrome = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--window-size=1440,900',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  )
  await waitHttp(`http://127.0.0.1:${cdpPort}/json/version`)
  const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()
  const target = targets.find((t) => t.type === 'page')
  ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((r) => ws.once('open', r))

  let seq = 0
  const pending = new Map()
  ws.on('message', (raw) => {
    const m = JSON.parse(String(raw))
    if (m.id && pending.has(m.id)) {
      const { res, rej } = pending.get(m.id)
      pending.delete(m.id)
      m.error ? rej(new Error(m.error.message)) : res(m.result)
    }
  })
  const send = (method, params = {}) =>
    new Promise((res, rej) => {
      const id = ++seq
      pending.set(id, { res, rej })
      ws.send(JSON.stringify({ id, method, params }))
    })
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    })
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    }
    return r.result?.value
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const waitFor = async (expr, label, ms = 12000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (await ev(expr)) return
      await sleep(120)
    }
    throw new Error('Timed out: ' + label)
  }
  const shot = async (name) => {
    await sleep(320)
    const { data } = await send('Page.captureScreenshot', { format: 'png' })
    const p = join(OUT_DIR, `${name}.png`)
    await writeFile(p, Buffer.from(data, 'base64'))
    console.log(`Captured ${name}.png`)
  }
  const setInput = async (sel, val) => {
    const ok = await ev(`(() => {
      const el = document.querySelector(${JSON.stringify(sel)})
      if (!el) return false
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(val)})
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    })()`)
    if (!ok) throw new Error('Input not found: ' + sel)
  }
  const clickText = async (sel, txt) => {
    const ok = await ev(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find((e) => {
        const s = getComputedStyle(e)
        if (s.display === 'none' || s.visibility === 'hidden') return false
        const r = e.getBoundingClientRect()
        if (r.width === 0 || r.height === 0) return false
        return (e.textContent || '').trim().includes(${JSON.stringify(txt)})
      })
      if (!el) return false
      el.click()
      return true
    })()`)
    if (!ok) throw new Error(`Visible element not found: ${sel} "${txt}"`)
    await sleep(140)
  }
  const clickAria = async (sel, label) => {
    const ok = await ev(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find((e) => {
        const s = getComputedStyle(e)
        if (s.display === 'none' || s.visibility === 'hidden') return false
        const r = e.getBoundingClientRect()
        if (r.width === 0 || r.height === 0) return false
        return (e.getAttribute('aria-label') || '').trim() === ${JSON.stringify(label)}
      })
      if (!el) return false
      el.click()
      return true
    })()`)
    if (!ok) throw new Error(`Visible aria-label not found: ${sel} "${label}"`)
    await sleep(160)
  }
  const realClickAria = async (sel, label) => {
    const pt = await ev(`(() => {
      const el = [...document.querySelectorAll(${JSON.stringify(sel)})].find((e) => {
        const s = getComputedStyle(e)
        if (s.display === 'none' || s.visibility === 'hidden') return false
        const r = e.getBoundingClientRect()
        if (r.width === 0 || r.height === 0) return false
        return (e.getAttribute('aria-label') || '').trim() === ${JSON.stringify(label)}
      })
      if (!el) return null
      el.scrollIntoView({ block: 'center', inline: 'center' })
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)
    if (!pt) throw new Error(`Visible aria-label not found for pointer click: ${sel} "${label}"`)
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
    await sleep(200)
  }
  const openSidebarMoreItem = async (label) => {
    const visible = await ev(`[...document.querySelectorAll('.sidebar button')].some((b) => {
      const s = getComputedStyle(b); const r = b.getBoundingClientRect()
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && (b.textContent || '').trim().startsWith(${JSON.stringify(label)})
    })`)
    if (!visible) {
      await clickText('.sidebar button[aria-expanded]', 'More')
      await sleep(140)
    }
    await clickText('.sidebar button', label)
  }

  await send('Page.enable')
  await send('Runtime.enable')
  await send('Page.navigate', { url: BASE })
  await waitFor(`!!document.querySelector('#auth-email')`, 'login page')
  await shot('01-login')

  // Register owner via real form
  await clickText('button[role="tab"]', 'Create account')
  await waitFor(`!!document.querySelector('#auth-name')`, 'register form')
  await setInput('#auth-name', 'Alex Admin')
  await setInput('#auth-email', 'alex@acme.example')
  await setInput('#auth-password', DEMO_PASSWORD)
  await clickText('button[type="submit"]', 'Create account')
  await waitFor(
    `(() => {
      const dlg = document.querySelector('[role="dialog"]')
      if (!dlg) return false
      const text = dlg.textContent || ''
      return text.includes('Review & accept MoreHelm Terms of Use') &&
        !text.includes('Loading legal documents') &&
        !text.includes('Loading document')
    })()`,
    'legal gate loaded',
  )
  await shot('02-legal-gate')

  // Accept legal terms (Radix ui/Dialog)
  await ev(`document.querySelector('[role="dialog"] input[type="checkbox"]').click()`)
  await waitFor(
    `(() => {
      const btn = [...document.querySelectorAll('[role="dialog"] button')].find((b) =>
        (b.textContent || '').includes('Accept & continue'),
      )
      return !!btn && !btn.disabled
    })()`,
    'accept button enabled',
  )
  await clickText('[role="dialog"] button', 'Accept & continue')
  // With no computer yet, the setup wizard opens by itself next.
  await waitFor(`!!document.querySelector('[aria-label="First-run setup wizard"]')`, 'first-run wizard')
  await clickAria('[role="dialog"] button', 'Close dialog')
  await waitFor(`!document.querySelector('[role="dialog"]')`, 'legal gate and wizard dismissed')

  // Dedicated Devices view -> Pair wizard -> manual Open Terminal pointing to clean local stub
  await clickText('.sidebar button', 'Devices')
  await waitFor(`!!document.querySelector('section[aria-label="Devices"]')`, 'devices pane')
  await clickText('.devices-body button', 'Add device')
  await waitFor(
    `[...document.querySelectorAll('button')].some((b) => (b.textContent || '').includes('Add manually instead'))`,
    'pair wizard',
  )
  await shot('03-add-device')
  await clickText('button', 'Add manually instead')
  await waitFor(`!!document.querySelector('#device-name') && !!document.querySelector('#device-base-url')`, 'device form')
  await setInput('#device-name', 'Workstation Mac')
  await setInput('#device-base-url', `http://127.0.0.1:${mockOt.port}`)
  await setInput('#device-token', 'demo-open-terminal-token')
  await waitFor(
    `(() => {
      const btn = document.querySelector('form.device-form button[type="submit"]')
      return !!btn && !btn.disabled
    })()`,
    'add device submit enabled',
  )
  await clickText('form.device-form button[type="submit"]', 'Add Open Terminal device')
  await waitFor(`document.body.textContent.includes('Workstation Mac')`, 'device added')

  // Return to centered Chat-First New Conversation canvas with floating in-composer controls
  await clickText('.sidebar button', 'New conversation')
  await waitFor(`!!document.querySelector('.composer textarea') && document.body.textContent.includes('What are we working on?')`, 'chat composer')
  await sleep(250)
  await shot('04-chat-workspace')

  // Folder picker modal opened from the message box's Computer menu
  await clickAria('.composer button', 'Computer: Workstation Mac')
  await waitFor(`!!document.querySelector('.composer-folder-row')`, 'computer menu')
  await clickText('.composer-folder-row button', 'Change')
  await waitFor(
    `(() => {
      const dlg = document.querySelector('[role="dialog"]')
      if (!dlg) return false
      const text = dlg.textContent || ''
      return text.includes('Choose working directory') && !text.includes('Loading folders')
    })()`,
    'folder picker loaded',
  )
  await shot('05-folder-picker')
  await clickAria('[role="dialog"] button', 'Close dialog')
  await waitFor(`!document.querySelector('[role="dialog"]')`, 'folder picker dismissed')

  // Temporary chat (compact Temp trigger next to New conversation)
  await clickAria('.sidebar button', 'Temporary chat')
  await waitFor(`document.body.textContent.includes('Close & discard')`, 'temporary chat')
  await shot('06-temporary-chat')
  await clickText('button', 'Close & discard')
  await waitFor(`!document.body.textContent.includes('Close & discard')`, 'temporary chat closed')

  // Research mode drawer (Sidebar -> More -> Research)
  await openSidebarMoreItem('Research')
  await waitFor(`!!document.querySelector('section[aria-label="Research mode"]')`, 'research panel')
  await shot('07-research-mode')

  // Artifact library (Sidebar -> Artifacts)
  await clickText('.sidebar button', 'Artifacts')
  await waitFor(`!!document.querySelector('section[aria-label="Artifacts library"]')`, 'artifact library')
  await shot('08-artifact-library')

  // Settings -> People (Sidebar footer -> Settings)
  await clickAria('.sidebar button', 'Settings')
  await waitFor(
    `(() => {
      const s = document.querySelector('section[aria-label="Settings"]')
      return !!s && (s.textContent || '').includes('Alex Admin')
    })()`,
    'settings people loaded',
  )
  await shot('09-settings-people')

  // Settings -> Apps & tools -> Skills (Radix ui/Tabs)
  await clickText('section[aria-label="Settings"] [role="tab"]', 'Apps & tools')
  await clickText('section[aria-label="Settings"] [role="tab"]', 'Skills')
  await clickText('section[aria-label="Settings"] button', 'New skill')
  await waitFor(`!!document.querySelector('input[aria-label="Skill slug"]')`, 'skill form')
  await setInput('input[aria-label="Skill slug"]', 'security-review')
  await setInput('input[aria-label="Skill display name"]', 'Security Review')
  await setInput(
    'section[aria-label="Settings"] textarea',
    '# Security Review\nCheck RBAC, org scoping, and secret hygiene before approving any PR.',
  )
  await clickText('section[aria-label="Settings"] button[type="submit"]', 'Save skill')
  await waitFor(`document.body.textContent.includes('Saved Security Review')`, 'skill saved')
  await shot('10-settings-skills-plugins')

  // Settings -> Workspace -> Governance (Radix nested ui/Tabs)
  await clickText('section[aria-label="Settings"] [role="tab"]', 'Workspace')
  await waitFor(
    `[...document.querySelectorAll('section[aria-label="Settings"] [role="tab"]')].some((t) => (t.textContent || '').includes('Governance'))`,
    'workspace subtabs',
  )
  await clickText('section[aria-label="Settings"] [role="tab"]', 'Governance')
  await waitFor(`!!document.querySelector('#governance-mandatory-instructions')`, 'governance panel')
  await setInput(
    '#governance-mandatory-instructions',
    'Never include customer PII, API keys, or internal credentials in responses or external requests.',
  )
  await clickText('section[aria-label="Settings"] button[type="submit"]', 'Save governance policy')
  await waitFor(`document.body.textContent.includes('Saved workspace governance policy')`, 'governance saved')
  await shot('11-settings-governance')

  // Settings -> Workspace -> SCIM 2.0 (includes ReauthFields password confirmation)
  await clickText('section[aria-label="Settings"] [role="tab"]', 'SCIM 2.0')
  await waitFor(
    `!!document.querySelector('#scim-token-name') && !!document.querySelector('#scim-token-reauth-password')`,
    'scim panel',
  )
  await setInput('#scim-token-name', 'Okta Production')
  await setInput('#scim-token-reauth-password', DEMO_PASSWORD)
  await clickText('section[aria-label="Settings"] button[type="submit"]', 'Create bearer token')
  await waitFor(
    `!!document.querySelector('input[aria-label="New SCIM bearer token"]')`,
    'scim token created',
  )
  await shot('12-settings-scim')

  // Account -> TOTP 2FA & Sessions (Sidebar footer profile row)
  await clickAria('.sidebar button', 'Account')
  await waitFor(
    `!!document.querySelector('section[aria-label="Account"]') && document.body.textContent.includes('Set up two-factor authentication')`,
    'account totp form',
  )
  await ev(`(() => {
    const btn = [...document.querySelectorAll('button')].find((b) =>
      (b.textContent || '').includes('Set up two-factor authentication'),
    )
    const inp = btn?.closest('form')?.querySelector('input[type="password"]')
    if (!inp) throw new Error('TOTP setup password input not found')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(
      inp,
      ${JSON.stringify(DEMO_PASSWORD)},
    )
    inp.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await waitFor(
    `(() => {
      const btn = [...document.querySelectorAll('button')].find((b) =>
        (b.textContent || '').includes('Set up two-factor authentication'),
      )
      return !!btn && !btn.disabled
    })()`,
    'totp setup button enabled',
  )
  await clickText('button', 'Set up two-factor authentication')
  await waitFor(`document.body.textContent.includes('otpauth://totp/')`, 'totp setup')
  await ev(`(() => {
    const cards = [...document.querySelectorAll('section[aria-label="Account"] .ui-card')]
    const totpCard = cards.find((c) => (c.textContent || '').includes('Two-factor authentication (TOTP)'))
    totpCard?.scrollIntoView({ behavior: 'instant', block: 'start' })
  })()`)
  await shot('13-account-totp-security')

  // Setup & Help -> Searchable Guides & AI Environment Advisor (Help & legal menu -> Setup & help)
  await realClickAria('.sidebar button', 'Help and legal')
  await waitFor(`!!document.querySelector('[role="menu"]')`, 'help and legal menu')
  await clickText('[role="menuitem"]', 'Setup & help')
  await waitFor(
    `document.body.textContent.includes('Searchable how-to guides') && document.body.textContent.includes('Copy secret-free AI audit prompt')`,
    'guides & ai advisor loaded',
  )
  await shot('14-help-guides-ai-advisor')

  // Scroll to AI Advisor section and capture dedicated screenshot
  await ev(`document.querySelector('#help-ai-advisor')?.scrollIntoView({ behavior: 'instant', block: 'start' })`)
  await shot('15-ai-security-advisor')

  // Appearance popover in sidebar footer in OLED True Black mode + dynamic HCT Teal accent
  await clickAria('.sidebar button', 'MoreHelm — back to chat')
  await waitFor(`!!document.querySelector('.composer textarea')`, 'chat restored for appearance shot')
  await clickAria('.sidebar button', 'Appearance')
  await waitFor(`!!document.querySelector('.ui-popover-content[aria-label="Appearance"]')`, 'appearance popover open')
  await clickText('.ui-popover-content[aria-label="Appearance"] [role="radio"]', 'OLED')
  await waitFor(`document.documentElement.dataset.theme === 'oled'`, 'oled surface active')
  await clickAria('.ui-popover-content[aria-label="Appearance"] button', 'Teal accent')
  await waitFor(
    `document.querySelector('.ui-popover-content[aria-label="Appearance"] button[aria-label="Teal accent"]')?.getAttribute('aria-pressed') === 'true'`,
    'teal accent active',
  )
  await shot('16-appearance-oled')

  console.log('All 16 guide screenshots captured cleanly!')
} finally {
  try {
    ws?.close()
  } catch {}
  try {
    chrome?.kill('SIGTERM')
  } catch {}
  try {
    server.kill('SIGTERM')
  } catch {}
  try {
    mockOt?.server?.closeAllConnections?.()
  } catch {}
  try {
    mockOt?.server?.close()
  } catch {}
  await rm(userDataDir, { recursive: true, force: true }).catch(() => {})
}
