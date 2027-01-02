#!/usr/bin/env node
/**
 * Real headless-Chrome layout, geometry, and visual regression audit for MoreHelm.
 *
 * Boots an isolated in-memory MoreHelm hub serving `apps/web/dist`, seeds realistic
 * multi-entity stress data (long device/conversation/project names, assistants, OAuth apps),
 * drives headless Chrome over CDP across Desktop (1440x900), Laptop (1280x720), and
 * Mobile (390x844) viewports in both dark and light themes, and fails on:
 *   - Document horizontal overflow
 *   - Overlapping visible interactive controls
 *   - Controls or dialogs/popovers clipping outside the viewport
 *   - Occluded visible header/toolbar controls (elementFromPoint hit-test failure)
 *   - Collapsed main/drawer pane bodies
 *   - Console errors or uncaught page exceptions
 *
 * Usage:
 *   node tests/ui-layout-audit.mjs
 *   node tests/ui-layout-audit.mjs --screenshots /path/to/output-dir
 *   node tests/ui-layout-audit.mjs --report-only   # exit 0 while listing all findings
 */
import { spawn } from 'node:child_process'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SERVER_ENTRY = join(REPO_ROOT, 'apps/server/src/index.ts')
const TSX_BIN = join(REPO_ROOT, 'node_modules/.bin/tsx')

const args = process.argv.slice(2)
let screenshotDir = process.env.UI_AUDIT_SCREENSHOTS || ''
let reportOnly = false
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--screenshots' && args[i + 1]) {
    screenshotDir = resolve(args[++i])
  } else if (args[i] === '--report-only') {
    reportOnly = true
  }
}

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

// Valid 1x1 dark-slate PNG for the mock open-terminal desktop screenshot endpoint
const MOCK_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

/**
 * Tiny in-process mock Open Terminal stub bound to an unused ephemeral loopback port.
 * Lets the layout audit render FilesPanel, FolderPickerModal, and DesktopPanel with
 * realistic responses and zero console/network errors, without touching any real device.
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
      // Seed 65 entries (like a real home/repo directory) to catch flex-shrink row collapse!
      const extraEntries = Array.from({ length: 60 }, (_, idx) => ({
        name: idx < 15 ? `workspace-dir-${String(idx + 1).padStart(2, '0')}` : `module-${String(idx + 1).padStart(2, '0')}.ts`,
        type: idx < 15 ? 'directory' : 'file',
        ...(idx >= 15 ? { size: 512 + idx * 97 } : {}),
      }))
      res.end(
        JSON.stringify({
          dir: '/Users/dev/morehelm-demo',
          writable: true,
          entries: [
            { name: 'src', type: 'directory' },
            { name: 'docs', type: 'directory' },
            { name: 'deploy', type: 'directory' },
            { name: 'README.md', type: 'file', size: 2480 },
            { name: 'package.json', type: 'file', size: 1120 },
            ...extraEntries,
          ],
        }),
      )
      return
    }
    if (pathname === '/files/read') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(
        '# MoreHelm Demo Project\n\nThis file is served by the isolated audit mock open-terminal stub.\n\n- Zero external network calls\n- Safe read-only fixture\n',
      )
      return
    }
    if (pathname === '/desktop') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ width: 1280, height: 800, platform: 'linux', transport: 'screenshot' }))
      return
    }
    if (pathname === '/desktop/screenshot') {
      res.writeHead(200, { 'content-type': 'image/png' })
      res.end(MOCK_PNG_BYTES)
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

const consoleErrors = []
const pageErrors = []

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
      await new Promise((r) => setTimeout(r, 100))
    }
    throw new Error(`Timed out waiting for: ${label}`)
  }
  async setViewport(width, height, mobile = false) {
    this.expectedVw = width
    this.expectedVh = height
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: mobile ? 2 : 1,
      mobile,
    })
    await this.sleep(160)
  }
  /** What a phone's camera, system controls and home bar cover, in px per edge. */
  async setSafeArea({ top = 0, right = 0, bottom = 0, left = 0 }) {
    await this.send('Emulation.setSafeAreaInsetsOverride', {
      insets: { top, topMax: top, right, rightMax: right, bottom, bottomMax: bottom, left, leftMax: left },
    })
    await this.sleep(160)
  }
  async sleep(ms) {
    await new Promise((r) => setTimeout(r, ms))
  }
  async clickText(selector, text) {
    const clicked = await this.eval(`(() => {
      const els = [...document.querySelectorAll(${JSON.stringify(selector)})]
      const el = els.find(e => {
        const s = getComputedStyle(e)
        if (s.display === 'none' || s.visibility === 'hidden') return false
        const r = e.getBoundingClientRect()
        if (r.width === 0 || r.height === 0) return false
        return (e.textContent || '').trim().includes(${JSON.stringify(text)})
      })
      if (!el) return false
      el.click()
      return true
    })()`)
    if (!clicked) throw new Error(`Could not find visible ${selector} containing "${text}"`)
    await this.sleep(220)
  }
  async clickExactAriaOrTitle(label) {
    const clicked = await this.eval(`(() => {
      const els = [...document.querySelectorAll('button, [role="tab"]')]
      const target = ${JSON.stringify(label)}
      const el = els.find(e => {
        const s = getComputedStyle(e)
        if (s.display === 'none' || s.visibility === 'hidden') return false
        const r = e.getBoundingClientRect()
        if (r.width === 0 || r.height === 0) return false
        const aria = (e.getAttribute('aria-label') || '').trim()
        const text = (e.textContent || '').trim()
        const title = (e.getAttribute('title') || '').trim()
        return aria === target || text === target || title === target
      })
      if (!el) return false
      el.click()
      return true
    })()`)
    if (!clicked) throw new Error(`Could not find visible button/tab "${label}"`)
    await this.sleep(240)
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
    await this.sleep(180)
  }
  async ensureSidebarVisible() {
    const needsOpen = await this.eval(`(() => {
      const sb = document.querySelector('#workspace-sidebar')
      if (!sb) return false
      const s = getComputedStyle(sb)
      if (s.display === 'none' || s.visibility === 'hidden') return true
      const r = sb.getBoundingClientRect()
      return r.right <= 10 || r.width < 40
    })()`)
    if (!needsOpen) return false
    await this.clickExactAriaOrTitle('Open workspace menu')
    await this.sleep(260)
    return true
  }
  async realClickAriaOrSelector(target, isSelector = false) {
    const pt = await this.eval(`(() => {
      let el = null
      if (${JSON.stringify(isSelector)}) {
        el = document.querySelector(${JSON.stringify(target)})
      } else {
        const els = [...document.querySelectorAll('button, [role="tab"]')]
        el = els.find(e => {
          const s = getComputedStyle(e)
          if (s.display === 'none' || s.visibility === 'hidden') return false
          const r = e.getBoundingClientRect()
          if (r.width === 0 || r.height === 0) return false
          const aria = (e.getAttribute('aria-label') || '').trim()
          const text = (e.textContent || '').trim()
          const title = (e.getAttribute('title') || '').trim()
          return aria === ${JSON.stringify(target)} || text === ${JSON.stringify(target)} || title === ${JSON.stringify(target)}
        })
      }
      if (!el) return null
      el.scrollIntoView({ block: 'center', inline: 'center' })
      const r = el.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)
    if (!pt) throw new Error(`Could not find visible target "${target}" for pointer click`)
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
    await this.sleep(220)
  }
  async openHelpMenuItem(text) {
    await this.ensureSidebarVisible()
    await this.realClickAriaOrSelector('Help and legal')
    await this.waitFor(`!!document.querySelector('[role="menu"]')`, 'Help and legal menu')
    await this.clickText('[role="menuitem"]', text)
    await this.sleep(200)
  }
  async openNavPane(label) {
    await this.ensureSidebarVisible()
    const inMore = ['Research', 'Mission Control', 'Linked apps', 'Usage & quotas'].includes(label)
    if (inMore) {
      const visible = await this.eval(`[...document.querySelectorAll('.sidebar button')].some(b => {
        const s = getComputedStyle(b); const r = b.getBoundingClientRect()
        return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && (b.textContent || '').trim().startsWith(${JSON.stringify(label)})
      })`)
      if (!visible) {
        await this.clickText('.sidebar button[aria-expanded]', 'More')
        await this.sleep(160)
      }
    }
    if (label === 'Account' || label === 'Settings' || label === 'Search') {
      await this.clickExactAriaOrTitle(label)
    } else if (label === 'Chat') {
      await this.clickExactAriaOrTitle('MoreHelm — back to chat')
    } else {
      await this.clickText('.sidebar button', label)
    }
    await this.sleep(220)
  }
  /** Show a project's chats in the sidebar; does nothing when they already show. */
  async showProjectChats(name) {
    await this.ensureSidebarVisible()
    const open = `[...document.querySelectorAll('section[aria-label="Projects"] button[aria-expanded="false"]')]
      .filter((b) => b.classList.contains('sidebar-section-toggle') || b.textContent.includes(${JSON.stringify(name)}))
      .forEach((b) => b.click())`
    await this.eval(open)
    await this.sleep(120)
    await this.eval(open)
    await this.sleep(120)
  }
  async openAppearancePopover() {
    await this.ensureSidebarVisible()
    await this.clickExactAriaOrTitle('Appearance')
    await this.waitFor(
      `!!document.querySelector('.ui-popover-content[aria-label="Appearance"]')`,
      'Appearance popover open',
    )
    await this.sleep(160)
  }
  async closeAppearancePopover() {
    const isOpen = await this.eval(`!!document.querySelector('.ui-popover-content[aria-label="Appearance"]')`)
    if (!isOpen) return
    await this.pressEscape()
    const stillOpen = await this.eval(`!!document.querySelector('.ui-popover-content[aria-label="Appearance"]')`)
    if (stillOpen) {
      await this.clickExactAriaOrTitle('Appearance')
    }
    await this.waitFor(
      `!document.querySelector('.ui-popover-content[aria-label="Appearance"]')`,
      'Appearance popover closed',
    )
  }
  async setAppearance({ modeLabel, accentLabel } = {}) {
    await this.openAppearancePopover()
    if (modeLabel) {
      await this.clickText('.ui-popover-content[aria-label="Appearance"] [role="radio"]', modeLabel)
      await this.sleep(140)
    }
    if (accentLabel) {
      const targetAria = `${accentLabel} accent`
      const clicked = await this.eval(`(() => {
        const pop = document.querySelector('.ui-popover-content[aria-label="Appearance"]')
        if (!pop) return false
        const btn = [...pop.querySelectorAll('button')].find(
          (b) => (b.getAttribute('aria-label') || '') === ${JSON.stringify(targetAria)},
        )
        if (!btn) return false
        btn.click()
        return true
      })()`)
      if (!clicked) throw new Error('Could not find accent swatch "' + accentLabel + '"')
      await this.sleep(140)
    }
    await this.closeAppearancePopover()
  }
  async screenshot(name) {
    if (!screenshotDir) return
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' })
    await writeFile(join(screenshotDir, `${name}.png`), Buffer.from(data, 'base64'))
  }
}

/**
 * In-page geometric layout audit executed inside Chromium for every view/viewport.
 */
const GEOMETRY_AUDIT_EXPR = `(() => {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const issues = []

  function describeEl(el) {
    const tag = el.tagName.toLowerCase()
    const cls = typeof el.className === 'string'
      ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 3).join('.')
      : ''
    const aria = el.getAttribute('aria-label') || ''
    const txt = (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 40)
    const label = aria || txt || el.getAttribute('placeholder') || ''
    return tag + (cls ? '.' + cls : '') + (label ? '["' + label + '"]' : '')
  }

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false
    // Content of a closed <details> keeps its box but is not drawn.
    if (!el.checkVisibility()) return false
    let cur = el
    while (cur && cur.nodeType === 1) {
      const st = getComputedStyle(cur)
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false
      if (cur.classList.contains('sr-only')) return false
      cur = cur.parentElement
    }
    const r = el.getBoundingClientRect()
    return r.width > 1 && r.height > 1
  }

  function isInsideScrollableClippedAncestor(el, rect) {
    let cur = el.parentElement
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const st = getComputedStyle(cur)
      const ox = st.overflowX
      const oy = st.overflowY
      if (ox === 'auto' || ox === 'scroll' || ox === 'hidden' || ox === 'clip' ||
          oy === 'auto' || oy === 'scroll' || oy === 'hidden' || oy === 'clip') {
        const cr = cur.getBoundingClientRect()
        if (rect.bottom <= cr.top + 1 || rect.top >= cr.bottom - 1 ||
            rect.right <= cr.left + 1 || rect.left >= cr.right - 1) {
          return true
        }
      }
      cur = cur.parentElement
    }
    return false
  }

  function hasHorizScrollAncestor(el) {
    let cur = el.parentElement
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const st = getComputedStyle(cur)
      if ((st.overflowX === 'auto' || st.overflowX === 'scroll') && cur.scrollWidth > cur.clientWidth + 2) {
        return true
      }
      cur = cur.parentElement
    }
    return false
  }

  function effectiveRect(el) {
    let r = el.getBoundingClientRect()
    let left = r.left, top = r.top, right = r.right, bottom = r.bottom
    let cur = el.parentElement
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const st = getComputedStyle(cur)
      if (st.overflowX !== 'visible' || st.overflowY !== 'visible') {
        const cr = cur.getBoundingClientRect()
        if (st.overflowX !== 'visible') {
          left = Math.max(left, cr.left)
          right = Math.min(right, cr.right)
        }
        if (st.overflowY !== 'visible') {
          top = Math.max(top, cr.top)
          bottom = Math.min(bottom, cr.bottom)
        }
      }
      cur = cur.parentElement
    }
    return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) }
  }

  // 1. Document horizontal overflow & mobile zoom-out overflow
  const expectedVw = window.__UI_AUDIT_EXPECTED_VW || 0
  if (expectedVw && vw > expectedVw + 2) {
    issues.push({
      kind: 'mobile-zoom-overflow',
      detail: 'viewport expanded to ' + vw + 'px (expected ' + expectedVw + 'px) due to wide overflowing element',
    })
  }
  const docOverflow = document.documentElement.scrollWidth - vw
  if (docOverflow > 1) {
    // Identify offending widest elements
    const offenders = []
    for (const el of document.querySelectorAll('*')) {
      if (!isVisible(el)) continue
      const r = el.getBoundingClientRect()
      if (r.right > vw + 2 && !hasHorizScrollAncestor(el)) {
        offenders.push(describeEl(el) + '(right=' + Math.round(r.right) + ')')
        if (offenders.length >= 4) break
      }
    }
    issues.push({
      kind: 'doc-overflow',
      detail: 'document.scrollWidth=' + document.documentElement.scrollWidth + ' > viewport=' + vw + (offenders.length ? ' offenders: ' + offenders.join(', ') : ''),
    })
  }

  // 1b. App shell must stay locked to the viewport vertically (no document-level scroll leak)
  if (document.querySelector('.app')) {
    const docVertOverflow = document.documentElement.scrollHeight - vh
    if (docVertOverflow > 2) {
      const vOffenders = []
      for (const sel of ['html', 'body', '#root', '.app', '.shell', '.rail', '.layout', '.sidebar', '.main-col', '.chat', '.chat-scroll', '.drawer', '.settings-body', '.help-body']) {
        const el = document.querySelector(sel)
        if (!el) continue
        const st = getComputedStyle(el)
        vOffenders.push(sel + '(ch=' + el.clientHeight + ',sh=' + el.scrollHeight + ',ov=' + st.overflowY + ')')
      }
      issues.push({
        kind: 'doc-vertical-overflow',
        detail: 'document.scrollHeight=' + document.documentElement.scrollHeight + ' > viewport=' + vh + ' (scrollY=' + Math.round(window.scrollY) + ')' + (vOffenders.length ? ' offenders: ' + vOffenders.join(' -> ') : ''),
      })
    } else if (window.scrollY > 1) {
      issues.push({
        kind: 'doc-scroll-leak',
        detail: 'window.scrollY=' + Math.round(window.scrollY) + ' while .app shell is mounted',
      })
    }
  }

  // 1c. A full sidebar must scroll, not squash its sections, even to 0px, which isVisible would skip
  for (const el of document.querySelectorAll('.sidebar-section')) {
    if (el.scrollHeight > el.clientHeight + 1) {
      issues.push({
        kind: 'sidebar-section-clipped',
        detail: el.getAttribute('aria-label') + ' shows ' + el.clientHeight + ' of ' + el.scrollHeight + 'px',
      })
    }
  }

  // 2. Visible interactive elements: check overlaps, viewport clipping, and occlusion
  const activeDialog = [...document.querySelectorAll('[role="dialog"], .modal, .palette-backdrop, .shortcuts-backdrop')]
    .filter(isVisible)
    .pop() || null

  const scopeRoot = activeDialog || document.body
  const rawControls = [...scopeRoot.querySelectorAll('button, a[href], input:not([type="hidden"]), select, textarea, [role="tab"], [role="menuitem"]')]
  const controls = []

  for (const el of rawControls) {
    if (!isVisible(el)) continue
    const raw = el.getBoundingClientRect()
    if (isInsideScrollableClippedAncestor(el, raw)) {
      // Distinguish intentional scroll containers (overflow: auto/scroll) from accidental overflow: hidden clipping
      let clippedByHidden = false
      let cur = el.parentElement
      while (cur && cur !== document.body && cur !== document.documentElement) {
        const st = getComputedStyle(cur)
        const cr = cur.getBoundingClientRect()
        if ((st.overflowX === 'hidden' || st.overflowX === 'clip') && (raw.right > cr.right + 2 || raw.left < cr.left - 2)) {
          // Ignore the closed off-canvas mobile sidebar translated off-screen
          if (!cur.classList.contains('sidebar') && !el.closest('.sidebar:not(.open)')) {
            clippedByHidden = true
          }
          break
        }
        if (st.overflowX === 'auto' || st.overflowX === 'scroll') break
        cur = cur.parentElement
      }
      if (clippedByHidden && raw.bottom > 0 && raw.top < vh) {
        issues.push({
          kind: 'clipped-by-overflow-hidden',
          detail: describeEl(el) + ' horizontally clipped by an overflow:hidden ancestor',
        })
      }
      continue
    }
    const eff = effectiveRect(el)
    if (eff.width < 2 || eff.height < 2) continue
    // Only check elements currently intersecting the visible viewport vertically
    if (eff.bottom < 0 || eff.top > vh) continue
    controls.push({ el, raw, eff, desc: describeEl(el) })
  }

  // 2a. Check interactive control horizontal clipping outside viewport
  for (const c of controls) {
    if (hasHorizScrollAncestor(c.el)) continue
    if (c.raw.left < -2 || c.raw.right > vw + 2) {
      issues.push({
        kind: 'viewport-clip',
        detail: c.desc + ' rect=[' + Math.round(c.raw.left) + '..' + Math.round(c.raw.right) + '] outside [0..' + vw + ']',
      })
    }
  }

  // 2a'. Nothing to tap or read may sit under a camera, system controls or the home bar
  const probe = document.createElement('div')
  probe.style.cssText = 'position:fixed;visibility:hidden;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)'
  document.body.append(probe)
  const edge = getComputedStyle(probe)
  const safe = {
    left: parseFloat(edge.paddingLeft),
    top: parseFloat(edge.paddingTop),
    right: vw - parseFloat(edge.paddingRight),
    bottom: vh - parseFloat(edge.paddingBottom),
  }
  probe.remove()
  const readable = [...document.querySelectorAll('.ui-dialog-content, .ui-popover-content, .ui-menu-content, h1, h2, h3')].filter(isVisible)
  for (const { eff, desc } of [
    ...controls.filter((c) => !c.el.classList.contains('sidebar-backdrop')),
    ...readable.map((el) => ({ eff: effectiveRect(el), desc: describeEl(el) })).filter(({ eff }) => eff.width > 1 && eff.height > 1),
  ]) {
    if (eff.left < safe.left - 1 || eff.top < safe.top - 1 || eff.right > safe.right + 1 || eff.bottom > safe.bottom + 1) {
      issues.push({
        kind: 'under-system-controls',
        detail: desc + ' rect=[' + [eff.left, eff.top, eff.right, eff.bottom].map(Math.round).join(' ') + '] outside the safe area [' + [safe.left, safe.top, safe.right, safe.bottom].map(Math.round).join(' ') + ']',
      })
    }
  }

  // 2b. Check buttons/tabs with raw un-ellipsized text overflow inside their own box
  for (const c of controls) {
    const tag = c.el.tagName
    if (tag !== 'BUTTON' && c.el.getAttribute('role') !== 'tab') continue
    if (c.el.classList.contains('icon-button') || c.el.classList.contains('rail-button')) continue
    const st = getComputedStyle(c.el)
    if (st.overflowX === 'hidden' && st.textOverflow !== 'ellipsis' && c.el.scrollWidth > c.el.clientWidth + 4) {
      issues.push({
        kind: 'clipped-button-text',
        detail: c.desc + ' scrollW=' + c.el.scrollWidth + ' > clientW=' + c.el.clientWidth,
      })
    }
  }

  // 2c. Pairwise overlap between visible interactive controls (excluding ancestor/descendant)
  const reportedPairs = new Set()
  for (let i = 0; i < controls.length; i++) {
    const a = controls[i]
    for (let j = i + 1; j < controls.length; j++) {
      const b = controls[j]
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue
      // Skip mobile sidebar backdrop button intentionally covering background
      if (a.el.classList.contains('sidebar-backdrop') || b.el.classList.contains('sidebar-backdrop')) continue
      // Skip items hidden behind an open mobile sidebar or popover layer
      const ix = Math.min(a.eff.right, b.eff.right) - Math.max(a.eff.left, b.eff.left)
      const iy = Math.min(a.eff.bottom, b.eff.bottom) - Math.max(a.eff.top, b.eff.top)
      if (ix > 3 && iy > 3) {
        // Verify neither is behind a modal/sidebar overlay on purpose
        const aInSidebar = !!a.el.closest('.sidebar.open')
        const bInSidebar = !!b.el.closest('.sidebar.open')
        if (aInSidebar !== bInSidebar) continue
        const aInPopover = !!a.el.closest('[role="dialog"], .ui-popover-content, .ui-menu-content, .popover, .notif-popover, .assistant-popover, .prompt-popover, .slash-menu, .tool-search-popover, .hint-popover')
        const bInPopover = !!b.el.closest('[role="dialog"], .ui-popover-content, .ui-menu-content, .popover, .notif-popover, .assistant-popover, .prompt-popover, .slash-menu, .tool-search-popover, .hint-popover')
        if (aInPopover !== bInPopover) continue
        const key = a.desc + '|' + b.desc
        if (!reportedPairs.has(key)) {
          reportedPairs.add(key)
          issues.push({
            kind: 'control-overlap',
            detail: a.desc + ' overlaps ' + b.desc + ' by ' + Math.round(ix) + 'x' + Math.round(iy) + 'px',
          })
        }
      }
    }
  }

  // 2d. Header / tabbar / toolbar hit-test occlusion check
  const headerControls = controls.filter(c =>
    c.el.closest('.view-header, .drawer-header, .chat-header, .tabs, .rail, .composer-actions, .composer-toolbar')
  )
  for (const c of headerControls) {
    if (c.eff.width < 8 || c.eff.height < 8) continue
    // Skip if mobile sidebar is currently open over the main column
    if (document.querySelector('.sidebar.open') && !c.el.closest('.sidebar.open') && !c.el.closest('.rail')) continue
    if (document.querySelector('[role="dialog"]') && !c.el.closest('[role="dialog"]')) continue
    const cx = Math.min(vw - 2, Math.max(2, (c.eff.left + c.eff.right) / 2))
    const cy = Math.min(vh - 2, Math.max(2, (c.eff.top + c.eff.bottom) / 2))
    const hit = document.elementFromPoint(cx, cy)
    if (hit && hit !== c.el && !c.el.contains(hit) && !hit.contains(c.el)) {
      issues.push({
        kind: 'occluded-control',
        detail: c.desc + ' occluded at center by ' + describeEl(hit),
      })
    }
  }

  // 3. Open dialogs / popovers must stay inside the viewport, and modal dialogs must be fixed overlays
  const overlays = [...document.querySelectorAll('[role="dialog"], .ui-dialog-content, .ui-popover-content, .ui-menu-content, .modal, .popover, .notif-popover, .assistant-popover, .prompt-popover, .hint-popover')]
  for (const ov of overlays) {
    if (!isVisible(ov)) continue
    if (ov.getAttribute('aria-modal') === 'true') {
      const ovStyle = getComputedStyle(ov)
      if (ovStyle.position !== 'fixed') {
        issues.push({
          kind: 'unpositioned-modal',
          detail: describeEl(ov) + ' has position=' + ovStyle.position + ' (expected fixed overlay)',
        })
      }
    }
    // If it's a full-screen backdrop, inspect its inner card instead
    const target = (ov.classList.contains('modal-backdrop') || ov.classList.contains('palette-backdrop'))
      ? (ov.firstElementChild || ov)
      : ov
    if (!isVisible(target)) continue
    const r = target.getBoundingClientRect()
    if (r.left < -2 || r.right > vw + 2 || r.top < -2 || r.bottom > vh + 2) {
      issues.push({
        kind: 'overlay-clip',
        detail: describeEl(target) + ' rect=[' + Math.round(r.left) + ',' + Math.round(r.top) + '..' + Math.round(r.right) + ',' + Math.round(r.bottom) + '] outside ' + vw + 'x' + vh,
      })
    }
  }

  // 4. Primary visible pane body must not collapse to zero height
  for (const sel of ['.drawer', '.settings-body', '.workspace-body', '.chat-panel', '.search-body', '.scheduled-body', '.activity-body', '.audit-body']) {
    const el = document.querySelector(sel)
    if (el && isVisible(el)) {
      const r = el.getBoundingClientRect()
      if (r.height < 80) {
        issues.push({
          kind: 'collapsed-pane',
          detail: sel + ' height=' + Math.round(r.height) + 'px',
        })
      }
    }
  }

  // 4b. File list rows must never collapse to ~1px tall under flex shrinking
  for (const row of document.querySelectorAll('.file-list .file-entry')) {
    if (!isVisible(row)) continue
    const r = row.getBoundingClientRect()
    if (r.height < 16) {
      issues.push({
        kind: 'collapsed-list-row',
        detail: describeEl(row) + ' height=' + Math.round(r.height) + 'px (expected >=16px)',
      })
      break
    }
  }

  // 4c. Mission Control runs stay compact rows: one line of controls on desktop, at most a few wrapped lines on a phone
  const maxRunRow = vw >= 1024 ? 90 : 170
  for (const row of document.querySelectorAll('.activity-row')) {
    if (!isVisible(row)) continue
    const r = row.getBoundingClientRect()
    if (r.height > maxRunRow) {
      issues.push({
        kind: 'bloated-list-row',
        detail: describeEl(row) + ' height=' + Math.round(r.height) + 'px (expected <=' + maxRunRow + 'px)',
      })
      break
    }
    const tag = row.children[1].getBoundingClientRect()
    const open = row.querySelector('button').getBoundingClientRect()
    if (open.top >= tag.bottom) {
      issues.push({ kind: 'split-run-controls', detail: describeEl(row) + ' Open wraps below the run status' })
      break
    }
  }

  // 5. Dense single-row headers wrapping into > 2 rows or overflowing their header box
  for (const hdr of document.querySelectorAll('.view-header, .drawer-header, .chat-header')) {
    if (!isVisible(hdr)) continue
    const r = hdr.getBoundingClientRect()
    if (hdr.scrollWidth > hdr.clientWidth + 4 && getComputedStyle(hdr).overflowX !== 'auto') {
      issues.push({
        kind: 'header-overflow',
        detail: describeEl(hdr) + ' scrollW=' + hdr.scrollWidth + ' > clientW=' + hdr.clientWidth,
      })
    }
    // Flag headers that blow up past 140px tall on desktop (>900px wide)
    if (vw >= 1024 && r.height > 140) {
      issues.push({
        kind: 'bloated-header',
        detail: describeEl(hdr) + ' height=' + Math.round(r.height) + 'px at ' + vw + 'px width',
      })
    }
  }

  // 6. Contrast readability check (catches dark text on dark modal/card in light theme or invisible chips)
  function parseRgba(str) {
    const m = /rgba?\\(\\s*([\\d.]+)\\s*,\\s*([\\d.]+)\\s*,\\s*([\\d.]+)(?:\\s*,\\s*([\\d.]+))?\\s*\\)/.exec(str || '')
    if (!m) return null
    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) }
  }
  function blendOver(fg, bg) {
    const a = fg.a
    return {
      r: fg.r * a + bg.r * (1 - a),
      g: fg.g * a + bg.g * (1 - a),
      b: fg.b * a + bg.b * (1 - a),
      a: 1,
    }
  }
  function effectiveBg(el) {
    const chain = []
    let cur = el
    while (cur && cur.nodeType === 1) {
      const c = parseRgba(getComputedStyle(cur).backgroundColor)
      if (c && c.a > 0) chain.push(c)
      if (c && c.a >= 0.999) break
      cur = cur.parentElement
    }
    // Base fallback from root theme
    const theme = document.documentElement.dataset.theme
    let acc =
      theme === 'light'
        ? { r: 255, g: 255, b: 255, a: 1 }
        : theme === 'oled'
          ? { r: 0, g: 0, b: 0, a: 1 }
          : { r: 22, g: 22, b: 22, a: 1 }
    for (let i = chain.length - 1; i >= 0; i--) {
      acc = blendOver(chain[i], acc)
    }
    return acc
  }
  function relLum(c) {
    const ch = [c.r, c.g, c.b].map((v) => {
      const s = v / 255
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
    })
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
  }
  function contrastRatio(c1, c2) {
    const l1 = relLum(c1)
    const l2 = relLum(c2)
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
  }

  const contrastCandidates = scopeRoot.querySelectorAll(
    'h1, h2, h3, h4, strong, button, a, pre, p, td, th, label, span, small, code, li, .muted, .badge, .ui-tag, .ui-banner, .error, .notice, .notice-banner, .error-banner'
  )
  let contrastIssues = 0
  for (const el of contrastCandidates) {
    if (contrastIssues >= 8) break
    if (!isVisible(el)) continue
    if (el.disabled || el.closest(':disabled, [aria-disabled="true"], [data-disabled]')) continue
    // Only evaluate leaf/direct-text elements so container text isn't double-counted
    const directText = [...el.childNodes]
      .filter((n) => n.nodeType === 3)
      .map((n) => n.textContent || '')
      .join('')
      .trim()
    if (directText.length < 2) continue
    const r = el.getBoundingClientRect()
    if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue
    if (isInsideScrollableClippedAncestor(el, r)) continue
    // Skip elements visually behind an open sidebar/dialog
    if (document.querySelector('.sidebar.open') && !el.closest('.sidebar.open') && !el.closest('.rail')) continue
    if (document.querySelector('[role="dialog"]') && !el.closest('[role="dialog"]')) continue

    const st = getComputedStyle(el)
    const fg = parseRgba(st.color)
    if (!fg || fg.a < 0.2) continue
    const bg = effectiveBg(el)
    let accOpacity = 1
    let opCur = el
    while (opCur && opCur.nodeType === 1) {
      accOpacity *= Number(getComputedStyle(opCur).opacity)
      opCur = opCur.parentElement
    }
    const fgWithOpacity = { r: fg.r, g: fg.g, b: fg.b, a: fg.a * accOpacity }
    const effectiveFg = fgWithOpacity.a < 0.999 ? blendOver(fgWithOpacity, bg) : fgWithOpacity
    const ratio = contrastRatio(effectiveFg, bg)
    const fontSize = parseFloat(st.fontSize) || 14
    const fontWeight = parseInt(st.fontWeight, 10) || 400
    const isLargeText = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700)
    const minRatio = isLargeText ? 3.0 : 4.5
    if (ratio < minRatio) {
      contrastIssues++
      issues.push({
        kind: 'low-contrast',
        detail:
          describeEl(el) +
          ' contrast=' +
          ratio.toFixed(2) +
          ':1 (min ' +
          minRatio +
          ':1, fg=' +
          st.color +
          ', bg=rgb(' +
          Math.round(bg.r) +
          ',' +
          Math.round(bg.g) +
          ',' +
          Math.round(bg.b) +
          '))',
      })
    }
  }

  return {
    vw,
    vh,
    controlCount: controls.length,
    issues,
  }
})()`

async function auditView(page, name, results) {
  await page.sleep(200)
  await page.eval(`window.__UI_AUDIT_EXPECTED_VW = ${page.expectedVw || 0}`)
  const report = await page.eval(GEOMETRY_AUDIT_EXPR)
  await page.screenshot(name)
  results.push({ name, ...report })
  const status = report.issues.length === 0 ? '✓' : '✗'
  console.log(`  ${status} ${name} (${report.vw}x${report.vh}, ${report.controlCount} controls, ${report.issues.length} issues)`)
  for (const iss of report.issues) {
    console.log(`      [${iss.kind}] ${iss.detail}`)
  }
}

async function main() {
  if (!existsSync(CHROME_BIN)) {
    throw new Error(`Chrome not found at ${CHROME_BIN}`)
  }
  if (screenshotDir) {
    await mkdir(screenshotDir, { recursive: true })
  }

  const hubPort = await freePort()
  const cdpPort = await freePort()
  const mockOt = await startMockOpenTerminalStub()
  const dummyPort1 = mockOt.port
  const dummyPort2 = await freePort()
  const baseUrl = `http://127.0.0.1:${hubPort}`
  const userDataDir = await mkdtemp(join(tmpdir(), 'morehelm-ui-audit-'))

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
      MOREHELM_ALLOW_MOCK_HARNESS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  let chromeProc
  let ws
  let extHeartbeatTimer = null
  const results = []
  try {
    await waitForHttp(`${baseUrl}/health`)
    console.log(`Audit hub booted at ${baseUrl}`)

    chromeProc = spawn(
      CHROME_BIN,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--window-size=1440,900',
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

    // --- Pre-login surfaces (Desktop 1440x900) ---
    await page.setViewport(1440, 900)
    await page.send('Page.navigate', { url: baseUrl })
    await page.waitFor(`document.body?.textContent.includes('MoreHelm')`, 'login screen')
    await auditView(page, '01-login-desktop', results)

    await page.clickText('button', 'License, Terms of Use')
    await page.waitFor(`!!document.querySelector('[role="dialog"]')`, 'legal modal')
    await auditView(page, '02-legal-modal-desktop', results)
    await page.clickText('[role="dialog"] button', 'Close')

    // Mobile login check
    await page.setViewport(390, 844, true)
    await auditView(page, '03-login-mobile', results)
    await page.setViewport(1440, 900, false)

    // --- Register owner + seed realistic stress data ---
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'alex.engineering-lead@acmecorp.example.com',
        password: 'audit-owner-password-1234',
        name: 'Alexandra Richardson-Kowalski',
      }),
    })
    if (!regRes.ok) throw new Error(`Register failed: ${regRes.status}`)
    const setCookies = typeof regRes.headers.getSetCookie === 'function'
      ? regRes.headers.getSetCookie()
      : [regRes.headers.get('set-cookie') || '']
    const joinedCookies = setCookies.join('; ')
    const sessMatch = /wb_session=([^;]+)/.exec(joinedCookies)
    const csrfMatch = /wb_csrf=([^;]+)/.exec(joinedCookies)
    if (!sessMatch) throw new Error('Missing wb_session cookie')
    // Fetch CSRF token via GET /api/auth/csrf (morehelm_csrf cookie + x-csrf-token header)
    const csrfRes = await fetch(`${baseUrl}/api/auth/csrf`, {
      headers: { cookie: `wb_session=${sessMatch[1]}` },
    })
    const csrfJson = csrfRes.ok ? await csrfRes.json() : {}
    const csrfToken = csrfJson.csrfToken || ''
    const cookieHeader = csrfToken
      ? `wb_session=${sessMatch[1]}; morehelm_csrf=${csrfToken}`
      : `wb_session=${sessMatch[1]}`
    const apiHeaders = {
      'content-type': 'application/json',
      cookie: cookieHeader,
      origin: baseUrl,
      ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
    }

    // Accept legal terms via API so we enter the main workspace directly
    const legalAcceptRes = await fetch(`${baseUrl}/api/account/legal-acceptance`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({ accepted: true, termsVersion: '2026-12-16' }),
    })
    if (!legalAcceptRes.ok) {
      console.log('legal-acceptance seed status:', legalAcceptRes.status, await legalAcceptRes.text())
    }

    // Seed 2 devices (using unused ephemeral ports, never touching real devices), 2 projects, 2 conversations, 2 assistants, 1 OAuth app
    const dev1Res = await fetch(`${baseUrl}/api/devices`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({
        name: 'Primary Engineering Workstation (Tailscale)',
        kind: 'open-terminal',
        baseUrl: `http://127.0.0.1:${dummyPort1}`,
        token: 'dummy-test-key',
      }),
    })
    const dev1 = dev1Res.ok ? await dev1Res.json() : null
    if (!dev1Res.ok) console.log('dev1 seed status:', dev1Res.status, await dev1Res.text())
    await fetch(`${baseUrl}/api/devices`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({
        name: 'Linux Build Node 02 — Staging Cluster',
        kind: 'open-terminal',
        baseUrl: `http://127.0.0.1:${dummyPort2}`,
        token: 'dummy-test-key-2',
      }),
    })
    const proj1Res = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({
        name: 'Q4 Security & Infrastructure Rollout',
        description: 'Cross-team rollout checklist, runbooks, and release verification.',
        instructions: 'Always verify rollback steps and call out breaking config changes.',
      }),
    })
    const proj1 = proj1Res.ok ? await proj1Res.json() : null
    if (!proj1Res.ok) console.log('proj1 seed status:', proj1Res.status, await proj1Res.text())
    if (proj1?.id) {
      await fetch(`${baseUrl}/api/projects/${proj1.id}/attachments`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          filename: 'q4-rollback-runbook.md',
          mimeType: 'text/markdown',
          dataBase64: Buffer.from(
            '# Rollback Procedure\nVerify replica lag is under 50ms before failing over.\n\n## Failover Verification\nProduction clusters guarantee 99.99% uptime SLA with 15-minute incident response.',
            'utf8',
          ).toString('base64'),
        }),
      })
      await fetch(`${baseUrl}/api/projects/${proj1.id}/attachments`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          filename: 'q4-sla-targets.csv',
          mimeType: 'text/csv',
          dataBase64: Buffer.from(
            'Region,UptimeSLA,RollbackWindow\nUS-East,99.99%,15m\nEU-West,99.99%,15m\n',
            'utf8',
          ).toString('base64'),
        }),
      })
    }
    await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({
        name: 'Customer Onboarding & Support Playbooks',
        description: 'Standard operating procedures and customer troubleshooting templates.',
      }),
    })
    if (dev1?.id) {
      const c1 = await fetch(`${baseUrl}/api/conversations`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          title: 'Quarterly Security & Infrastructure Architecture Review — Q4 Rollout Plan',
          deviceId: dev1.id,
          harness: 'mock',
          projectId: proj1?.id ?? undefined,
        }),
      })
      if (!c1.ok) console.log('conv1 seed status:', c1.status, await c1.text())
      await fetch(`${baseUrl}/api/conversations`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          title: 'Investigate elevated P99 latency on EU-West ingestion pipeline',
          deviceId: dev1.id,
          harness: 'opencode',
          browserBridge: true,
        }),
      })
    }
    // Seed a paired Chrome extension token + live heartbeat with approved tabs so
    // the Account pairing card and "My Chrome" composer controls are audited live.
    const extMintRes = await fetch(`${baseUrl}/api/browser-bridge/tokens`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({ label: 'Primary Chrome (Workstation)' }),
    })
    const extMinted = extMintRes.ok ? await extMintRes.json() : null
    if (extMinted?.bearerToken) {
      const sendAuditHeartbeat = () =>
        fetch(`${baseUrl}/api/browser-bridge/extension/heartbeat`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${extMinted.bearerToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            approvedTabs: [
              {
                tabId: 101,
                title: 'Q4 Security Dashboard — Grafana',
                origin: 'https://metrics.internal.acmecorp.example.com',
                url: 'https://metrics.internal.acmecorp.example.com/d/q4-sec',
                active: true,
              },
              {
                tabId: 102,
                title: 'Release Checklist · Pull Request #418',
                origin: 'https://git.internal.acmecorp.example.com',
                url: 'https://git.internal.acmecorp.example.com/org/hub/pulls/418',
                active: false,
              },
            ],
          }),
        }).catch(() => {})
      await sendAuditHeartbeat()
      extHeartbeatTimer = setInterval(() => {
        void sendAuditHeartbeat()
      }, 20000)
      extHeartbeatTimer.unref?.()
    }
    await fetch(`${baseUrl}/api/assistants`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({
        name: 'Security Architecture Reviewer',
        description: 'Audits PRs for tenancy, auth, and SSRF regressions.',
        instructions: 'Review code carefully for authorization, AAD binding, and SSRF edge cases.',
        isOrgShared: true,
      }),
    })
    await fetch(`${baseUrl}/api/assistants`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({
        name: 'Release Notes Drafter',
        description: 'Summarizes commits into crisp changelog entries.',
        instructions: 'Group changes into Features, Fixes, and Security.',
        isOrgShared: false,
      }),
    })
    await fetch(`${baseUrl}/api/oauth-connectors/apps`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({
        slug: 'microsoft-365',
        name: 'Microsoft 365 (Entra ID)',
        provider: 'entra',
        authorizationUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
        tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
        clientId: 'example-client-id-1234',
        scopes: ['openid', 'profile', 'Mail.Read'],
        mcpUrl: 'https://graph.microsoft.com/mcp',
        enabled: true,
      }),
    })

    // Phase 2 rich fixtures: teammate, pending invite, workspace card, scheduled task,
    // saved prompt, custom instructions, memory items, and 4 rich artifacts (doc/sheet/slides/app).
    await fetch(`${baseUrl}/api/members`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({
        email: 'jordan.ops@acmecorp.example.com',
        name: 'Jordan Patel-Martinez',
        role: 'member',
        password: 'member-temp-password-9876',
      }),
    })
    await fetch(`${baseUrl}/api/members/invites`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({
        email: 'sam.security@acmecorp.example.com',
        role: 'admin',
      }),
    })
    await fetch(`${baseUrl}/api/workspaces`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({
        name: 'OpenChamber Primary Engineering',
        url: 'https://openchamber.internal.example.com',
        kind: 'openchamber',
        description: 'Shared team workspace for architecture review and release automation.',
      }),
    })
    if (dev1?.id) {
      await fetch(`${baseUrl}/api/scheduled-tasks`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          name: 'Morning Security & Latency Digest',
          deviceId: dev1.id,
          harness: 'mock',
          prompt: 'Summarize open incidents, P99 latency trends, and failed audit checks.',
          schedule: '0 9 * * 1-5',
          enabled: true,
        }),
      })
    }
    await fetch(`${baseUrl}/api/prompts`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({
        name: 'Security PR Audit Checklist',
        description: 'Check auth boundaries, SSRF guards, and schema migrations.',
        body: 'Review the diff for authorization bypasses, SSRF, and missing tests.',
      }),
    })
    await fetch(`${baseUrl}/api/account/instructions`, {
      method: 'PUT',
      headers: apiHeaders,
      body: JSON.stringify({
        instructions: 'Prefer concise diffs with explicit verification numbers and zero unverified claims.',
      }),
    })
    await fetch(`${baseUrl}/api/memories`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({
        content: 'Primary deployment target is macOS ARM64 with Tailscale Serve TLS termination.',
        category: 'environment',
      }),
    })
    // Seed an approved .mcpb extension with user_config metadata, a zero-config MCP extension,
    // and a native Google Workspace OAuth app so the Apps & tools page is audited with real entries.
    await fetch(`${baseUrl}/api/mcp/servers/acme-crm`, {
      method: 'PUT',
      headers: apiHeaders,
      body: JSON.stringify({
        type: 'local',
        command: ['node', 'dist/index.js'],
        enabled: true,
        displayName: 'Acme CRM (.mcpb)',
        description: 'Search accounts and log customer notes using your personal CRM API key.',
        userConfig: [
          {
            key: 'api_key',
            targetKey: 'ACME_API_KEY',
            label: 'Acme API Key',
            description: 'Generate a personal read/write key in Acme Settings.',
            sensitive: true,
            required: true,
          },
          {
            key: 'region',
            targetKey: 'ACME_REGION',
            label: 'Workspace Region',
            description: 'Optional region code (us or eu).',
            sensitive: false,
            required: false,
          },
        ],
      }),
    })
    await fetch(`${baseUrl}/api/mcp/servers/local-notes`, {
      method: 'PUT',
      headers: apiHeaders,
      body: JSON.stringify({
        type: 'local',
        command: ['npx', '-y', '@modelcontextprotocol/server-memory'],
        enabled: true,
        displayName: 'Local Notes',
        description: 'Zero-config local knowledge graph extension on your paired desktop.',
      }),
    })
    await fetch(`${baseUrl}/api/oauth-connectors/apps`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({
        slug: 'google-workspace',
        name: 'Google Workspace',
        provider: 'google',
        authorizationUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        clientId: 'demo-google-client-id',
        scopes: [
          'https://www.googleapis.com/auth/gmail.readonly',
          'https://www.googleapis.com/auth/drive.readonly',
          'https://www.googleapis.com/auth/calendar.events',
        ],
        enabled: true,
      }),
    })
    const seededDocRes = await fetch(`${baseUrl}/api/artifacts`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({
        kind: 'document',
        title: 'Q4 Security & Infrastructure Rollout Runbook',
        content: [
          '# Q4 Security & Infrastructure Rollout Runbook',
          '',
          'Summary of regional checks, rollback triggers, and verification commands.',
          '',
          '| Region | Service | P99 Latency (ms) | Error Budget | Owner | Status |',
          '| --- | --- | ---: | ---: | --- | --- |',
          '| us-east-1 | Ingestion API Gateway | 42.5 | 99.98% | Platform Core | Healthy |',
          '| eu-west-1 | Telemetry Collector | 118.2 | 99.41% | Observability | Degraded |',
          '| ap-northeast-1 | Artifact Sync Worker | 31.0 | 100.00% | Storage Team | Healthy |',
          '',
          '```chart',
          JSON.stringify({
            type: 'bar',
            title: 'Regional P99 Latency (ms)',
            labels: ['us-east-1', 'eu-west-1', 'ap-northeast-1'],
            series: [
              { name: 'Before', values: [142, 198, 115] },
              { name: 'After', values: [42.5, 118.2, 31.0] },
            ],
          }),
          '```',
          '',
          '```mermaid',
          'flowchart LR',
          '  A[Build Release] --> B{Canary OK?}',
          '  B -->|Yes| C[Rollout 100%]',
          '  B -->|No| D[Auto Rollback]',
          '```',
          '',
          '```bash',
          'npm run doctor -- --url https://morehelm-hub.example.ts.net/api/health/very-long-diagnostic-path-without-spaces-0123456789abcdef',
          '```',
          '',
          'Reference: https://status.internal.acmecorp.example.com/incidents/2026-12-20/very-long-unbroken-reference-token-0123456789abcdef0123456789abcdef',
        ].join('\n'),
      }),
    })
    const seededDoc = seededDocRes.ok ? await seededDocRes.json() : null
    if (seededDoc?.id) {
      await fetch(`${baseUrl}/api/artifacts/${seededDoc.id}`, {
        method: 'PATCH',
        headers: apiHeaders,
        body: JSON.stringify({ orgEditable: true }),
      })
      const docCommentRes = await fetch(`${baseUrl}/api/artifacts/${seededDoc.id}/comments`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          anchorKind: 'document_lines',
          anchorRef: 'L3-L3',
          anchorQuote: 'Summary of regional checks, rollback triggers, and verification commands.',
          body: '@ai tighten rollback trigger guidance to automated failover under 150ms',
        }),
      })
      const docComment = docCommentRes.ok ? await docCommentRes.json() : null
      if (docComment?.id) {
        await fetch(`${baseUrl}/api/artifacts/${seededDoc.id}/comments/${docComment.id}/ask-ai`, {
          method: 'POST',
          headers: apiHeaders,
          body: JSON.stringify({ harness: 'mock' }),
        })
      }
    }
    const seededSheetRes = await fetch(`${baseUrl}/api/artifacts`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({
        kind: 'sheet',
        title: 'Quarterly Token Usage & Service Latency Breakdown',
        content: [
          'Service,Region,Requests,Input Tokens,Output Tokens,P50 ms,P99 ms,Availability',
          'Chat Hub,us-east-1,"142,880","18,450,000","4,120,000",18.4,74.2,99.99%',
          'Open Terminal Proxy,eu-west-1,"64,210","6,120,000","1,980,000",24.1,118.9,99.92%',
          'Artifact Renderer,ap-northeast-1,"29,405","2,340,000","890,000",11.2,45.6,100.00%',
          'SCIM Sync,us-west-2,"8,120","410,000","95,000",9.8,31.4,99.97%',
        ].join('\n'),
      }),
    })
    const seededSheet = seededSheetRes.ok ? await seededSheetRes.json() : null
    if (seededSheet?.id) {
      await fetch(`${baseUrl}/api/artifacts/${seededSheet.id}`, {
        method: 'PATCH',
        headers: apiHeaders,
        body: JSON.stringify({ orgEditable: true }),
      })
      const sheetCommentRes = await fetch(`${baseUrl}/api/artifacts/${seededSheet.id}/comments`, {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify({
          anchorKind: 'sheet_range',
          anchorRef: 'F2:G3',
          anchorQuote: '18.4,74.2\n24.1,118.9',
          body: '@ai verify P99 latency targets after caching rollout',
        }),
      })
      const sheetComment = sheetCommentRes.ok ? await sheetCommentRes.json() : null
      if (sheetComment?.id) {
        await fetch(`${baseUrl}/api/artifacts/${seededSheet.id}/comments/${sheetComment.id}/ask-ai`, {
          method: 'POST',
          headers: apiHeaders,
          body: JSON.stringify({ harness: 'mock' }),
        })
      }
    }
    await fetch(`${baseUrl}/api/artifacts`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({
        kind: 'slides',
        title: 'MoreHelm Architecture & Zero-Trust Review Deck',
        content: [
          '# Zero-Trust Device Isolation',
          '',
          '- Every device belongs strictly to the user who registered it',
          '- Org admins can sever compromised devices, never impersonate',
          '---',
          '# Sandboxed Interactive Artifacts',
          '',
          '- Isolated opaque-origin iframe (`allow-scripts` only)',
          '- Click-to-run preview gate + CSP blocking external network loads',
          '---',
          '# Rollout Next Steps',
          '',
          '1. Enable OIDC SSO + SCIM 2.0 group mapping',
          '2. Run `npm run test:ui:layout` on every frontend change',
        ].join('\n'),
      }),
    })
    await fetch(`${baseUrl}/api/artifacts`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({
        kind: 'app',
        title: 'Latency Budget Interactive Calculator',
        content:
          '<!doctype html><html><head><title>Budget</title><style>body{font-family:system-ui;padding:16px;background:#111;color:#eee}</style></head><body><h2>Latency Budget</h2><p>Target SLO: 99.95% (21.6m / month)</p></body></html>',
      }),
    })

    // Inject cookies into Chrome and navigate to authenticated app
    await page.send('Network.setCookie', {
      name: 'wb_session',
      value: sessMatch[1],
      url: baseUrl,
      path: '/',
      httpOnly: true,
    })
    if (csrfToken) {
      await page.send('Network.setCookie', {
        name: 'morehelm_csrf',
        value: csrfToken,
        url: baseUrl,
        path: '/',
      })
    }

    await page.send('Page.navigate', { url: baseUrl })
    await page.waitFor(
      `document.body.textContent.includes('New chat') || document.body.textContent.includes('Accept & continue')`,
      'authenticated workspace or legal gate',
    )
    const needsLegalGate = await page.eval(`document.body.textContent.includes('Accept & continue')`)
    if (needsLegalGate) {
      await page.eval(`document.querySelector('[role="dialog"] input[type="checkbox"]')?.click()`)
      await page.clickText('[role="dialog"] button', 'Accept & continue')
      await page.waitFor(`!document.querySelector('[role="dialog"]') && document.body.textContent.includes('New chat')`, 'legal gate dismissed')
    }

    // --- Desktop (1440x900) full sweep ---
    console.log('\n=== Desktop 1440x900 ===')
    await page.waitFor(`document.body?.textContent.includes('What are we working on?')`, 'New Chat landing canvas')
    await auditView(page, '03b-new-chat-desktop', results)

    // Toggle "My Chrome" on NewChatCanvas to audit active toggle + active context chip
    await page.clickText('.composer-bar button', 'Tools')
    await page.waitFor(`!!document.querySelector('.composer-controls-popover')`, 'New Chat tools menu')
    await page.clickText('.composer-controls-popover label', 'My Chrome')
    await page.waitFor(`document.body?.textContent.includes('My Chrome · 2 tabs')`, 'My Chrome active chip on New Chat canvas')
    await auditView(page, '03b2-new-chat-my-chrome-desktop', results)
    await page.pressEscape()
    await page.eval(`document.querySelector('[aria-label="Turn off My Chrome"]')?.click()`)
    await page.sleep(150)

    // Open in-composer Computer selector popover on New Chat canvas
    await page.eval(`document.querySelector('button[aria-label^="Computer:"]')?.click()`)
    await page.waitFor(`!!document.querySelector('.ui-popover-content[aria-label="Choose computer"]')`, 'New Chat computer popover')
    await auditView(page, '03c-new-chat-computer-popover-desktop', results)
    await page.pressEscape()
    await page.sleep(150)

    // Mode menu, with the extra step Auto takes on a computer without a sandbox
    await page.eval(`document.querySelector('button[aria-label^="Mode:"]')?.click()`)
    await page.waitFor(`!!document.querySelector('.ui-popover-content[aria-label="Choose mode"]')`, 'New Chat mode menu')
    await page.eval(`[...document.querySelectorAll('.ui-popover-content button')].find((b) => b.textContent.startsWith('Auto'))?.click()`)
    await auditView(page, '03d-new-chat-mode-menu-desktop', results)
    await page.pressEscape()
    await page.sleep(150)

    // Open the first seeded conversation so Chat topbar, stream, and floating composer render live
    await page.waitFor(`document.body?.textContent.includes('Q4 Security & Infrastructure Rollout')`, 'seeded project visible')
    await page.showProjectChats('Q4 Security & Infrastructure Rollout')
    await page.clickText('.sidebar button', 'Quarterly Security')
    await page.sleep(250)
    await auditView(page, '04-chat-desktop', results)

    // Trigger a live MockHarness chat turn with rich markdown (wide table + code + long URL)
    // so we audit live permission approval card, notifications bell, and rendered rich reply.
    const richPrompt = [
      'Audit this release summary:',
      '',
      '| Service | Region | P99 (ms) | Error Rate | Owner | Notes |',
      '| --- | --- | ---: | ---: | --- | --- |',
      '| Gateway | us-east-1 | 44.2 | 0.02% | Core Infra | Healthy after rollout |',
      '| Collector | eu-west-1 | 129.8 | 0.41% | Observability | Investigating queue spikes |',
      '',
      'Link: https://logs.internal.acmecorp.example.com/traces/2026-12-20/super-long-unbroken-trace-id-0123456789abcdef0123456789abcdef',
    ].join('\n')
    await page.eval(`(() => {
      const ta = document.querySelector('.composer textarea')
      if (!ta) throw new Error('Composer textarea not found')
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(ta, ${JSON.stringify(richPrompt)})
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await page.sleep(120)
    await page.clickExactAriaOrTitle('Send')
    await page.waitFor(`document.body?.textContent.includes('Allow once') && document.body.textContent.includes('Allow for this chat')`, 'live permission request card with Allow for this chat')
    await auditView(page, '04b-chat-live-permission-desktop', results)

    // Open NotificationsBell while permission notification is live
    await page.eval(`(() => {
      const bell = document.querySelector('.bell-button')
      if (bell) bell.click()
    })()`)
    await page.waitFor(`!!document.querySelector('.bell-dropdown')`, 'notifications dropdown')
    await auditView(page, '04c-notifications-bell-desktop', results)
    await page.pressEscape()
    await page.sleep(150)

    // Approve the mock tool call and wait for assistant reply to complete
    await page.clickText('button', 'Allow once')
    await page.waitFor(`document.body?.textContent.includes('(mock harness)')`, 'mock harness assistant reply')
    await auditView(page, '04d-chat-rich-messages-desktop', results)

    // Open inline non-destructive branch editor on the latest user message, submit a branch,
    // approve with "Allow for this chat", audit the 2 / 2 branch switcher, then switch back to 1 / 2.
    await page.eval(`(() => {
      const edits = Array.from(document.querySelectorAll('.message.user button')).filter((b) => b.textContent?.trim() === 'Edit')
      const lastEdit = edits[edits.length - 1]
      if (!lastEdit) throw new Error('User message Edit button not found')
      lastEdit.click()
    })()`)
    await page.waitFor(`!!document.querySelector('.msg-branch-editor') && document.body.textContent.includes('Save & branch')`, 'inline branch editor')
    await auditView(page, '04d2-chat-inline-branch-edit-desktop', results)

    await page.eval(`(() => {
      const ta = document.querySelector('.msg-branch-textarea')
      if (!ta) throw new Error('Branch editor textarea not found')
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(ta, 'Audit this release summary focusing on eu-west-1 queue latency.')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await page.sleep(100)
    await page.clickText('.msg-branch-editor button', 'Save & branch')
    await page.waitFor(`document.body?.textContent.includes('Allow for this chat')`, 'branched run permission card')
    await page.clickText('.permission button', 'Allow for this chat')
    await page.waitFor(`!!document.querySelector('.msg-branch-bar') && document.querySelector('.msg-branch-counter')?.textContent?.trim() === '2 / 2'`, 'branched switcher bar 2 / 2')
    await page.eval(`document.querySelector('.msg-branch-bar')?.scrollIntoView({ block: 'center' })`)
    await page.sleep(100)
    await auditView(page, '04d3-chat-branched-switcher-desktop', results)

    // Switch back to branch 1 / 2 so rich table + branch switcher both remain visible across responsive/theme sweeps
    await page.clickExactAriaOrTitle('Previous branch')
    await page.waitFor(`document.querySelector('.msg-branch-counter')?.textContent?.trim() === '1 / 2'`, 'switched back to branch 1 / 2')
    await page.sleep(150)

    // Open Appearance Popover on desktop (verifies Radix portal positioning & contrast)
    await page.openAppearancePopover()
    await auditView(page, '04e-appearance-popover-desktop', results)
    await page.closeAppearancePopover()

    // Dedicated Usage & quotas view (moved out of chat sidebar)
    await page.openNavPane('Usage & quotas')
    await auditView(page, '04f-usage-view-desktop', results)

    // Return to active chat and open Saved Assistants dialog via in-composer `+` menu
    await page.clickText('.sidebar button', 'Quarterly Security')
    await page.sleep(200)
    await page.realClickAriaOrSelector('Add attachment or option')
    await page.waitFor(`!!document.querySelector('.composer-controls-popover')`, 'composer plus menu')
    await auditView(page, '04g-chat-plus-menu-desktop', results)
    await page.clickText('.composer-popover-item', 'Use saved assistant')
    await page.waitFor(`!!document.querySelector('[aria-label="Use saved assistant"]')`, 'saved assistants dialog')
    await auditView(page, '05-chat-assistants-dialog-desktop', results)
    await page.pressEscape()
    await page.sleep(150)

    // Switch to the opencode conversation so the full production Chat topbar + Right Workspace Panel render
    await page.clickText('.sidebar button', 'Investigate elevated P99 latency')
    await page.sleep(250)
    await auditView(page, '05a-chat-opencode-desktop', results)

    // Open Right-Side Workspace Panel (Overview tab)
    await page.clickExactAriaOrTitle('Toggle workspace panel')
    await page.waitFor(`!!document.querySelector('aside[aria-label="Workspace panel"]')`, 'workspace side panel open')
    await page.sleep(200)
    await auditView(page, '05a2-workspace-overview-desktop', results)

    // Open Context Inspector modal + Preview next prompt from Overview
    await page.clickText('.workspace-sidepanel button', 'Inspect context')
    await page.waitFor(`!!document.querySelector('[aria-label="Context inspector"]')`, 'context inspector modal')
    await page.clickText('[aria-label="Context inspector"] button', 'Preview next prompt')
    await page.sleep(250)
    await auditView(page, '05b-context-inspector-desktop', results)
    await page.clickText('[aria-label="Context inspector"] button', 'Close')
    await page.sleep(150)

    // Open Folder Picker Modal (Browse…) from Overview
    await page.clickText('.workspace-overview button', 'Browse')
    await page.waitFor(`!!document.querySelector('[aria-label="Choose working directory"]')`, 'folder picker modal')
    await page.sleep(250)
    await auditView(page, '05c-folder-picker-desktop', results)
    await page.clickText('[aria-label="Choose working directory"] button', 'Cancel')
    await page.sleep(150)

    // Right Workspace Panel tabs: primary (Changes, Terminal, Files, Browser) + More menu (Overview, Side chat, Desktop, Artifacts)
    await page.clickText('.workspace-sidepanel [role="tab"]', 'Files')
    await page.sleep(250)
    await auditView(page, '05c2-workspace-files-desktop', results)

    await page.clickText('.workspace-sidepanel [role="tab"]', 'Changes')
    await page.sleep(200)
    await auditView(page, '05c2b-workspace-diff-desktop', results)

    await page.clickText('.workspace-sidepanel [role="tab"]', 'Browser')
    await page.sleep(200)
    await auditView(page, '05l-workspace-browser-desktop', results)

    await page.realClickAriaOrSelector('.workspace-more-trigger', true)
    await page.waitFor(`!!document.querySelector('[role="menu"][aria-label="More workspace views"]')`, 'workspace more menu open for desktop')
    await page.clickText('[role="menuitem"]', 'Desktop')
    await page.sleep(300)
    await auditView(page, '05m-workspace-desktop-desktop', results)

    await page.realClickAriaOrSelector('.workspace-more-trigger', true)
    await page.waitFor(`!!document.querySelector('[role="menu"][aria-label="More workspace views"]')`, 'workspace more menu open for artifacts')
    await page.clickText('[role="menuitem"]', 'Artifacts')
    await page.sleep(200)
    await auditView(page, '05c3-workspace-artifacts-desktop', results)

    // Close Workspace Panel
    await page.clickExactAriaOrTitle('Close workspace panel')
    await page.sleep(150)

    // Dedicated Devices view: list, First-Run Setup Wizard, Pair Wizard, Manual Form, Device Edit, Device Sharing
    await page.openNavPane('Devices')
    await auditView(page, '05d0-devices-view-desktop', results)
    await page.clickText('.devices-body button', 'Add several computers with one key')
    await page.waitFor(`!!document.querySelector('#enrollment-name')`, 'enrollment key form desktop')
    await page.eval(`document.querySelector('#enrollment-name').scrollIntoView()`)
    await page.sleep(200)
    await auditView(page, '05d0a-enrollment-keys-desktop', results)
    // Create a real key so the shown-once banner and the key row are audited too.
    await page.eval(`(() => {
      const set = (id, value) => {
        const input = document.querySelector(id)
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
        input.dispatchEvent(new Event('input', { bubbles: true }))
      }
      set('#enrollment-name', 'Design studio PCs')
      set('#enrollment-reauth-password', 'audit-owner-password-1234')
    })()`)
    await page.clickText('.devices-body button', 'Create key')
    await page.waitFor(`[...document.querySelectorAll('.devices-body button')].some(b => b.textContent.includes('Download join file'))`, 'created enrollment key')
    await page.eval(`document.querySelector('.enrollment-keys').scrollIntoView()`)
    await page.sleep(300)
    await auditView(page, '05d0a2-enrollment-key-created-desktop', results)
    await page.eval(`document.querySelector('.enrollment-keys .ui-settings-item').scrollIntoView({ block: 'end' })`)
    await page.sleep(200)
    await auditView(page, '05d0a3-enrollment-key-list-desktop', results)
    await page.clickText('.devices-body button', 'Add several computers with one key')
    await page.clickText('.devices-body button', 'Set up this computer')
    await page.waitFor(`!!document.querySelector('[aria-label="First-run setup wizard"]')`, 'first-run setup wizard desktop')
    await page.sleep(200)
    await auditView(page, '05d0b-first-run-wizard-step1-desktop', results)
    await page.clickText('[aria-label="First-run setup wizard"] button', 'Next: Find models')
    await page.sleep(350)
    await auditView(page, '05d0c-first-run-wizard-step2-desktop', results)
    await page.clickText('[aria-label="First-run setup wizard"] button', 'Continue')
    await page.sleep(200)
    await auditView(page, '05d0d-first-run-wizard-step3-desktop', results)
    await page.pressEscape()
    await page.waitFor(`!document.querySelector('[aria-label="First-run setup wizard"]')`, 'first-run setup wizard closed desktop')
    await page.clickText('.devices-body button', 'Add device')
    await page.sleep(200)
    await auditView(page, '05d-device-pair-wizard-desktop', results)
    await page.eval(`document.querySelectorAll('.devices-body .disclosure').forEach((d) => { d.open = true })`)
    await page.eval(`document.querySelector('.pair-wizard').scrollIntoView()`)
    await auditView(page, '05d1-device-details-and-advanced-desktop', results)
    const hasManualBtn = await page.eval(`[...document.querySelectorAll('.devices-body button')].some(b => (b.textContent || '').includes('Add manually'))`)
    if (hasManualBtn) {
      await page.clickText('.devices-body button', 'Add manually')
      await auditView(page, '05e-device-manual-form-desktop', results)
    }
    const hasCloseAdd = await page.eval(`[...document.querySelectorAll('.devices-body button')].some(b => (b.textContent || '').trim() === 'Cancel')`)
    if (hasCloseAdd) await page.clickText('.devices-body button', 'Cancel')
    await page.sleep(150)

    await page.realClickAriaOrSelector('.devices-body .device-card-actions button[aria-haspopup="menu"]', true)
    await page.waitFor(`!!document.querySelector('[role="menu"]')`, 'device actions menu')
    await page.clickText('[role="menuitem"]', 'Edit')
    await auditView(page, '05f-device-edit-desktop', results)
    await page.clickText('.devices-body button', 'Cancel')
    await page.sleep(150)

    await page.clickText('.devices-body .device-card-actions button', 'Sharing')
    await page.waitFor(`!!document.querySelector('.device-sharing-panel')`, 'device sharing panel')
    await auditView(page, '05g-device-sharing-desktop', results)
    await page.clickText('.device-sharing-panel button', 'Close')
    await page.sleep(150)

    // Return to Chat with the project's chats showing, and test Conversation Share Dialog
    await page.clickText('.sidebar button', 'Quarterly Security')
    await page.sleep(200)
    await page.showProjectChats('Q4 Security & Infrastructure Rollout')
    await auditView(page, '05h-project-expanded-desktop', results)
    // Open Project Workspace, verify indexed chunk badges and live Project RAG search citations
    await page.clickExactAriaOrTitle('Open project Q4 Security & Infrastructure Rollout')
    await page.waitFor(`!!document.querySelector('.project-search-input')`, 'project workspace search input')
    await page.eval(`(() => {
      const inp = document.querySelector('.project-search-input')
      if (!inp) return
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(inp, 'rollback uptime SLA')
      inp.dispatchEvent(new Event('input', { bubbles: true }))
      setTimeout(() => inp.form?.requestSubmit?.(), 60)
    })()`)
    await page.waitFor(`document.querySelectorAll('.project-search-hit').length > 0`, 'project knowledge search hits')
    await page.sleep(200)
    await auditView(page, '05h2-project-workspace-desktop', results)
    await page.clickText('.project-workspace button', 'Close')
    await page.sleep(200)
    await page.realClickAriaOrSelector('.sidebar-conv-more', true)
    await page.waitFor(`!!document.querySelector('[role="menu"]')`, 'conversation row menu')
    await page.clickText('[role="menuitem"]', 'Share')
    await page.waitFor(`!!document.querySelector('[aria-label="Share conversation"]')`, 'conversation share dialog')
    await page.sleep(200)
    await auditView(page, '05i-conversation-share-desktop', results)
    await page.clickText('[aria-label="Share conversation"] button', 'Done')
    await page.sleep(150)

    // Temporary chat banner & controls
    await page.clickExactAriaOrTitle('Temporary chat')
    await page.waitFor(`document.body?.textContent.includes('Close & discard')`, 'temporary chat')
    await auditView(page, '05j-temporary-chat-desktop', results)
    await page.clickText('button', 'Close & discard')
    await page.sleep(200)
    await page.clickText('.sidebar button', 'Quarterly Security')
    await page.sleep(200)

    // Open Command Palette (Meta+K / Ctrl+K) and verify Escape closes it cleanly
    await page.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))`)
    await page.waitFor(`!!document.querySelector('[aria-label="Command palette"]')`, 'Command palette open')
    await page.sleep(150)
    await auditView(page, '06-command-palette-desktop', results)
    await page.pressEscape()
    await page.waitFor(`!document.querySelector('[aria-label="Command palette"]')`, 'Command palette closed via Escape')

    // Open Keyboard Shortcuts modal (?)
    await page.eval(`document.body.focus(); window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true }))`)
    await page.waitFor(`!!document.querySelector('[aria-label="Keyboard shortcuts"]')`, 'Keyboard shortcuts open')
    await page.sleep(150)
    await auditView(page, '07-shortcuts-modal-desktop', results)
    await page.pressEscape()
    await page.waitFor(`!document.querySelector('[aria-label="Keyboard shortcuts"]')`, 'Keyboard shortcuts closed via Escape')

    // Secondary & primary navigation panes
    for (const [slug, label] of [
      ['08-workspaces-desktop', 'Linked apps'],
      ['09-mission-control-desktop', 'Mission Control'],
      ['10-scheduled-desktop', 'Automations'],
      ['11-research-desktop', 'Research'],
    ]) {
      await page.openNavPane(label)
      if (label === 'Mission Control') await page.waitFor(`!!document.querySelector('.activity-row')`, 'finished runs')
      await auditView(page, slug, results)
    }

    // Artifact Library: list + Document + Sheet + Slides + Interactive App (paused & running) + New form
    await page.openNavPane('Artifacts')
    await page.waitFor(`document.body?.textContent.includes('Q4 Security & Infrastructure Rollout Runbook')`, 'seeded artifacts')
    await auditView(page, '12-artifacts-desktop', results)

    await page.clickText('.library-list button', 'Q4 Security & Infrastructure Rollout Runbook')
    await page.sleep(300)
    await auditView(page, '12b-artifact-document-desktop', results)
    await page.clickText('.artifact-collab-bar button', 'Comments')
    await page.waitFor(`!!document.querySelector('.artifact-comments-panel')`, 'artifact comments panel')
    await page.sleep(250)
    await auditView(page, '12b2-artifact-document-comments-desktop', results)

    await page.clickText('.library-list button', 'Quarterly Token Usage')
    await page.sleep(300)
    await auditView(page, '12c-artifact-sheet-desktop', results)
    await page.clickText('.artifact-collab-bar button', 'Comments')
    await page.waitFor(`!!document.querySelector('.artifact-comments-panel')`, 'sheet comments panel')
    await page.sleep(250)
    await auditView(page, '12c2-artifact-sheet-comments-desktop', results)

    await page.clickText('.library-list button', 'Zero-Trust Review Deck')
    await page.sleep(250)
    await auditView(page, '12d-artifact-slides-desktop', results)

    await page.clickText('.library-list button', 'Latency Budget Interactive Calculator')
    await page.sleep(250)
    await auditView(page, '12e-artifact-app-paused-desktop', results)
    await page.clickText('.interactive-app-toolbar button', 'Install as app')
    await page.waitFor(`!!document.querySelector('[role="dialog"] .install-app-dialog')`, 'install as app dialog')
    await page.sleep(200)
    await auditView(page, '12e2-artifact-app-install-dialog-desktop', results)
    await page.clickText('[role="dialog"] button', 'Close')
    await page.sleep(150)
    await page.clickText('.library-detail button', 'Run interactive preview')
    await page.sleep(250)
    await auditView(page, '12f-artifact-app-running-desktop', results)

    await page.clickText('.library-drawer button', 'New artifact')
    await page.sleep(150)
    await auditView(page, '12g-artifact-create-desktop', results)

    // Search with a real query matching our mock chat exchange
    await page.openNavPane('Search')
    await auditView(page, '13-search-desktop', results)
    await page.eval(`(() => {
      const inp = document.querySelector('.search-drawer input[type="search"], .search-drawer input[type="text"], .drawer input[type="search"]')
      if (inp) {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        setter.call(inp, 'Collector')
        inp.dispatchEvent(new Event('input', { bubbles: true }))
        inp.form?.requestSubmit?.()
      }
    })()`)
    await page.sleep(450)
    await auditView(page, '13b-search-results-desktop', results)

    // Account: top + middle + bottom
    await page.openNavPane('Account')
    await auditView(page, '14-account-desktop', results)
    await page.eval(`(() => { const b = document.querySelector('.settings-body'); if (b) b.scrollTop = Math.round(b.scrollHeight * 0.45); })()`)
    await auditView(page, '14b-account-mid-desktop', results)
    await page.eval(`(() => { const b = document.querySelector('.settings-body'); if (b) b.scrollTop = b.scrollHeight; })()`)
    await auditView(page, '14c-account-bottom-desktop', results)
    await page.eval(`(() => { const b = document.querySelector('.settings-body'); if (b) b.scrollTop = 0; })()`)

    // Settings + all tabs & subtabs
    await page.openNavPane('Settings')
    await page.waitFor(`!!document.querySelector('section[aria-label="Settings"]')`, 'Settings drawer')
    await auditView(page, '15-settings-people-desktop', results)

    await page.clickText('[role="tab"]', 'Providers & models')
    await auditView(page, '16-settings-providers-desktop', results)
    await page.eval(`(() => { const b = document.querySelector('.settings-body'); if (b) b.scrollTop = b.scrollHeight; })()`)
    await auditView(page, '16b-settings-providers-bottom-desktop', results)
    await page.eval(`(() => { const b = document.querySelector('.settings-body'); if (b) b.scrollTop = 0; })()`)
    await page.clickText('.settings-body button', 'Add models')
    await page.waitFor(`!!document.querySelector('[role="dialog"]')`, 'add models dialog')
    await auditView(page, '16b2-providers-add-models-desktop', results)
    await page.clickText('[role="dialog"] button', 'A model server on a computer')
    await auditView(page, '16b3-providers-model-server-desktop', results)
    await page.pressEscape()
    await page.waitFor(`!document.querySelector('[role="dialog"]')`, 'add models dialog closed')

    // Apps & tools: each tab, plus adding and turning on an MCP server
    await page.clickText('[role="tab"]', 'Apps & tools')
    await auditView(page, '16c-tools-apps-desktop', results)
    await page.clickText('.settings-body button', 'Add an app')
    await auditView(page, '16c2-tools-add-app-desktop', results)
    await page.clickText('[role="tab"]', 'MCP servers')
    await page.waitFor(`document.querySelector('.settings-body')?.textContent.includes('Acme CRM')`, 'MCP server list')
    await auditView(page, '16d-tools-mcp-desktop', results)
    await page.clickText('.settings-body button', 'Turn on')
    await page.waitFor(`!!document.querySelector('[role="dialog"]')`, 'turn on dialog')
    await page.sleep(150)
    await auditView(page, '16e-tools-mcp-turn-on-desktop', results)
    await page.pressEscape()
    await page.waitFor(`!document.querySelector('[role="dialog"]')`, 'turn on dialog closed')
    await page.clickText('.settings-body button', 'Your key')
    await page.waitFor(`!!document.querySelector('[role="dialog"]')`, 'key dialog')
    await page.sleep(150)
    await auditView(page, '16f-tools-mcp-key-desktop', results)
    await page.pressEscape()
    await page.waitFor(`!document.querySelector('[role="dialog"]')`, 'key dialog closed')
    await page.clickText('.settings-body button', 'Add MCP servers')
    await page.waitFor(`!!document.querySelector('[role="dialog"]')`, 'add MCP servers dialog')
    await page.sleep(150)
    await auditView(page, '16g-tools-mcp-add-desktop', results)
    await page.clickText('[role="dialog"] button', 'Enter a command or address')
    await page.waitFor(`!!document.querySelector('[role="dialog"]')`, 'add server dialog')
    await page.sleep(150)
    await auditView(page, '16h-tools-mcp-form-desktop', results)
    await page.pressEscape()
    await page.waitFor(`!document.querySelector('[role="dialog"]')`, 'add server dialog closed')
    await page.clickText('[role="tab"]', 'Skills')
    await auditView(page, '17-tools-skills-desktop', results)
    await page.clickText('.settings-body button', 'New skill')
    await auditView(page, '17a-tools-new-skill-desktop', results)
    await page.clickText('[role="tab"]', 'Plugins')
    await page.clickText('.settings-body button', 'New plugin')
    await auditView(page, '17b-tools-plugins-desktop', results)

    await page.clickText('[role="tab"]', 'Workspace')
    await auditView(page, '18-settings-workspace-quota-desktop', results)

    for (const [slug, subtab] of [
      ['19-settings-workspace-governance-desktop', 'Governance'],
      ['20-settings-workspace-sso-desktop', 'Single sign-on'],
      ['21-settings-workspace-scim-desktop', 'SCIM 2.0'],
      ['22-settings-workspace-audit-desktop', 'Audit log'],
    ]) {
      await page.clickText('[role="tab"]', subtab)
      await auditView(page, slug, results)
    }

    await page.clickText('[role="tab"]', 'Instance')
    await auditView(page, '23-settings-instance-desktop', results)

    // Setup & help: top + expanded guide accordion + AI Security Advisor
    await page.openHelpMenuItem('Setup & help')
    await auditView(page, '24-help-desktop', results)
    await page.eval(`document.querySelector('#help-guides details summary')?.click()`)
    await page.sleep(150)
    await auditView(page, '24b-help-guide-expanded-desktop', results)
    await page.eval(`document.getElementById('help-ai-advisor')?.scrollIntoView({ block: 'start' })`)
    await page.sleep(200)
    await auditView(page, '24c-help-advisor-desktop', results)

    // --- Cramped Laptop 1280x720 ---
    console.log('\n=== Laptop 1280x720 ===')
    await page.setViewport(1280, 720, false)
    await page.openNavPane('Chat')
    await auditView(page, '25-chat-laptop', results)

    // Short window with every project open: the sidebar must scroll
    await page.setViewport(1280, 560, false)
    await page.showProjectChats('Q4 Security & Infrastructure Rollout')
    await page.showProjectChats('Customer Onboarding & Support Playbooks')
    await auditView(page, '25b-sidebar-full-short', results)
    await page.setViewport(1280, 720, false)

    await page.openNavPane('Settings')
    await auditView(page, '26-settings-people-laptop', results)
    await page.clickText('[role="tab"]', 'Providers & models')
    await auditView(page, '27-settings-providers-laptop', results)
    await page.clickText('[role="tab"]', 'Workspace')
    await page.clickText('[role="tab"]', 'Governance')
    await auditView(page, '28-settings-governance-laptop', results)
    await page.clickText('[role="tab"]', 'Instance')
    await auditView(page, '29-settings-instance-laptop', results)

    await page.openNavPane('Account')
    await auditView(page, '30-account-laptop', results)

    // --- Narrow Desktop / Tablet 1024x768 ---
    console.log('\n=== Tablet / Narrow Desktop 1024x768 ===')
    await page.setViewport(1024, 768, false)
    await page.openNavPane('Chat')
    await auditView(page, '31-chat-1024', results)
    await page.openNavPane('Settings')
    await auditView(page, '32-settings-1024', results)

    // --- Mid-width Tablet 820x1180 (right above 760px mobile breakpoint) ---
    console.log('\n=== Mid-width Tablet 820x1180 ===')
    await page.setViewport(820, 1180, false)
    await page.openNavPane('Chat')
    await auditView(page, '32b-chat-820', results)
    await page.openNavPane('Settings')
    await auditView(page, '32c-settings-820', results)
    await page.openNavPane('Devices')
    await page.clickText('.devices-body button', 'Add several computers with one key')
    await page.waitFor(`!!document.querySelector('#enrollment-name')`, 'enrollment key form 32c2-enrollment-keys-820')
    await page.eval(`document.querySelector('#enrollment-name').scrollIntoView()`)
    await page.sleep(200)
    await auditView(page, '32c2-enrollment-keys-820', results)
    await page.clickText('.devices-body button', 'Add several computers with one key')
    await page.openNavPane('Artifacts')
    await auditView(page, '32d-artifacts-820', results)

    // The seeded hub has no live runs, so show one that waits on approval.
    await page.eval(`(() => {
      const realFetch = window.__realFetch = window.fetch
      const run = {
        conversationId: 'waiting', conversationTitle: 'Fix the login page', deviceId: 'd', deviceName: 'Studio', orgId: 'o',
        orgName: 'Example workspace', harness: 'opencode', userId: 'u', userName: 'Alice', status: 'waiting_approval',
        startedAt: new Date(Date.now() - 41 * 60_000).toISOString(), elapsedMs: 41 * 60_000, pendingApprovals: 12,
      }
      window.fetch = (input, init) => String(input.url ?? input).includes('/api/activity')
        ? Promise.resolve(Response.json({ live: [run], recent: [] }))
        : realFetch(input, init)
    })()`)
    await page.openNavPane('Mission Control')
    await page.waitFor(`!!document.querySelector('.activity-row.waiting')`, 'run waiting on approval')
    await auditView(page, '32e-mission-control-820', results)
    await page.eval(`window.fetch = window.__realFetch`)

    // --- Mobile 390x844 ---
    console.log('\n=== Mobile 390x844 ===')
    await page.setViewport(390, 844, true)
    await page.openNavPane('Chat')
    await auditView(page, '33-chat-mobile', results)

    // Scroll up in the idle mobile chat and verify the "Jump to latest" button appears,
    // passes contrast/overlap checks, and returns to the bottom when tapped.
    await page.eval(`(() => {
      const pane = document.querySelector('.chat-scroll')
      if (!pane) throw new Error('.chat-scroll not found on mobile')
      pane.scrollTop = pane.scrollHeight
      pane.dispatchEvent(new Event('scroll'))
    })()`)
    await page.sleep(80)
    await page.eval(`(() => {
      const pane = document.querySelector('.chat-scroll')
      if (!pane || pane.scrollHeight <= pane.clientHeight + 80) {
        throw new Error('Mobile chat transcript did not overflow enough to test Jump to latest')
      }
      pane.scrollTop = 0
      pane.dispatchEvent(new Event('scroll'))
    })()`)
    await page.waitFor(`!!document.querySelector('.chat-jump button')`, 'mobile Jump to latest button')
    await auditView(page, '33-chat-jump-to-latest-mobile', results)
    await page.eval(`document.querySelector('.chat-jump button')?.click()`)
    await page.waitFor(`(() => {
      const pane = document.querySelector('.chat-scroll')
      return !document.querySelector('.chat-jump button') && !!pane && (pane.scrollHeight - pane.clientHeight - pane.scrollTop <= 64)
    })()`, 'mobile Jump to latest scrolled back to bottom')
    await page.sleep(100)

    // Switch to the opencode conversation on mobile 390x844 to audit "My Chrome" toggle + chip
    await page.ensureSidebarVisible()
    await page.clickText('.sidebar button', 'Investigate elevated P99 latency')
    await page.sleep(260)
    await auditView(page, '33a-chat-opencode-mobile', results)
    await page.eval(`document.querySelector('button[aria-label^="Setup:"]')?.click()`)
    await page.waitFor(`!!document.querySelector('.ui-popover-content[aria-label="Computer, model and mode"]')`, 'mobile setup panel')
    await auditView(page, '33a2-chat-setup-panel-mobile', results)
    await page.pressEscape()
    await page.sleep(150)
    // Switch back to Quarterly Security so subsequent checks match expected state
    await page.ensureSidebarVisible()
    await page.clickText('.sidebar button', 'Quarterly Security')
    await page.sleep(240)

    // Open mobile sidebar drawer
    await page.clickExactAriaOrTitle('Open workspace menu')
    await page.sleep(280)
    await auditView(page, '34-sidebar-mobile', results)

    // Open Appearance Popover inside mobile sidebar (verifies collision positioning)
    await page.openAppearancePopover()
    await auditView(page, '33b-appearance-popover-mobile', results)
    await page.closeAppearancePopover()
    await page.clickExactAriaOrTitle('Close workspace menu')
    await page.sleep(240)

    await page.openNavPane('Settings')
    await auditView(page, '35-settings-mobile', results)
    await page.clickText('[role="tab"]', 'Instance')
    await page.waitFor(`(() => {
      const row = document.querySelector('.settings-tabs-list').getBoundingClientRect()
      const tab = document.querySelector('.settings-tabs-list [data-state="active"]').getBoundingClientRect()
      const header = document.querySelector('.settings-drawer .drawer-header').getBoundingClientRect()
      return tab.left >= row.left - 1 && tab.right <= row.right + 1 && tab.height >= 44 && header.height <= 100 &&
        !!document.querySelector('.settings-tabs-root [data-more-start]')
    })()`, 'last Settings tab scrolled into view in a compact phone header')
    await page.clickText('[role="tab"]', 'Providers & models')
    await page.waitFor(`document.querySelector('.settings-body')?.textContent.includes('1 model:')`, 'models on mobile')
    await auditView(page, '35a-settings-providers-mobile', results)
    await page.clickText('.settings-body button', 'Add models')
    await page.clickText('[role="dialog"] button', 'A model for the whole workspace')
    await auditView(page, '35a2-providers-share-mobile', results)
    await page.pressEscape()
    await page.waitFor(`!document.querySelector('[role="dialog"]')`, 'share dialog closed')
    await page.clickText('[role="tab"]', 'Apps & tools')
    await auditView(page, '35b-tools-apps-mobile', results)
    await page.clickText('[role="tab"]', 'MCP servers')
    await page.waitFor(`document.querySelector('.settings-body')?.textContent.includes('Acme CRM')`, 'MCP server list on mobile')
    await auditView(page, '35c-tools-mcp-mobile', results)

    await page.openNavPane('Account')
    await auditView(page, '36-account-mobile', results)

    await page.openNavPane('Devices')
    await auditView(page, '37-devices-mobile', results)
    await page.clickText('.devices-body button', 'Add several computers with one key')
    await page.waitFor(`!!document.querySelector('#enrollment-name')`, 'enrollment key form 37-enrollment-keys-mobile')
    await page.eval(`document.querySelector('#enrollment-name').scrollIntoView()`)
    await page.sleep(200)
    await auditView(page, '37-enrollment-keys-mobile', results)
    await page.clickText('.devices-body button', 'Add several computers with one key')
    await page.clickText('.devices-body button', 'Set up this computer')
    await page.waitFor(`!!document.querySelector('[aria-label="First-run setup wizard"]')`, 'first-run setup wizard mobile')
    await page.sleep(200)
    await page.clickText('.first-run-advanced summary', 'Advanced')
    await auditView(page, '37a-first-run-wizard-mobile', results)
    await page.pressEscape()
    await page.waitFor(`!document.querySelector('[aria-label="First-run setup wizard"]')`, 'first-run setup wizard closed mobile')

    await page.openNavPane('Mission Control')
    await page.waitFor(`!!document.querySelector('.activity-row')`, 'finished runs on mobile')
    await auditView(page, '37a2-mission-control-mobile', results)

    await page.openNavPane('Artifacts')
    await auditView(page, '37b-artifacts-mobile', results)
    await page.clickText('.library-list button', 'Q4 Security & Infrastructure Rollout Runbook')
    await page.sleep(250)
    await page.clickText('.artifact-collab-bar button', 'Comments')
    await page.waitFor(`!!document.querySelector('.artifact-comments-panel')`, 'mobile artifact comments panel')
    await page.sleep(200)
    await auditView(page, '37b2-artifact-collab-mobile', results)

    // Open Project Workspace on Mobile 390x844
    await page.clickExactAriaOrTitle('Open workspace menu')
    await page.sleep(240)
    await page.showProjectChats('Q4 Security & Infrastructure Rollout')
    await page.clickExactAriaOrTitle('Open project Q4 Security & Infrastructure Rollout')
    await page.waitFor(`!!document.querySelector('.project-search-input')`, 'project workspace mobile')
    await page.sleep(220)
    await auditView(page, '37b2-project-workspace-mobile', results)
    await page.clickText('.project-workspace button', 'Close')
    await page.sleep(180)

    // --- Small Mobile 375x667 (iPhone SE tight height & width) ---
    console.log('\n=== Small Mobile 375x667 ===')
    await page.setViewport(375, 667, true)
    await page.openNavPane('Chat')
    await auditView(page, '37c-chat-375', results)
    await page.openHelpMenuItem('License & terms')
    await page.waitFor(`!!document.querySelector('[role="dialog"]')`, 'legal modal on 375px')
    await auditView(page, '37d-legal-modal-375', results)
    await page.clickText('[role="dialog"] button', 'Close')
    await page.sleep(150)

    // Open Appearance Popover on Small Mobile 375x667
    await page.openAppearancePopover()
    await auditView(page, '37e-appearance-popover-375', results)
    await page.closeAppearancePopover()
    await page.clickExactAriaOrTitle('Close workspace menu')
    await page.sleep(220)

    // --- Foldable Cover (Folded 320x720 & 344x882) ---
    console.log('\n=== Foldable Cover (Folded 320x720 & 344x882) ===')
    await page.setViewport(320, 720, true)
    await page.openNavPane('Chat')
    await auditView(page, '37f0-fold-cover-320-messages', results)
    // Switch to the opencode conversation so Tools, Setup, ContextCircle, Mic, and Send are all present.
    await page.ensureSidebarVisible()
    await page.clickText('.sidebar button', 'Investigate elevated P99 latency')
    await page.sleep(240)
    await auditView(page, '37f-fold-cover-320-chat', results)
    await page.eval(`document.querySelector('button[aria-label^="Setup:"]')?.click()`)
    await page.waitFor(`!!document.querySelector('.ui-popover-content[aria-label="Computer, model and mode"]')`, 'folded 320 setup popover')
    await auditView(page, '37f2-fold-cover-320-setup', results)
    await page.pressEscape()
    await page.sleep(120)
    await page.eval(`document.querySelector('.composer-context-btn')?.click()`)
    await page.waitFor(`!!document.querySelector('.ui-popover-content[aria-label="Context used"]')`, 'folded 320 context popover')
    await auditView(page, '37f3-fold-cover-320-context', results)
    await page.pressEscape()
    await page.sleep(120)
    await page.eval(`document.querySelector('.composer-tools-btn')?.click()`)
    await page.waitFor(`!!document.querySelector('.ui-popover-content[aria-label="Tools for this chat"]')`, 'folded 320 tools popover')
    await auditView(page, '37f4-fold-cover-320-tools', results)
    await page.pressEscape()
    await page.sleep(120)

    await page.setViewport(344, 882, true)
    await page.sleep(140)
    await auditView(page, '37g-fold-cover-344-chat', results)

    // --- Foldable Unfolded Square (672x660 & 768x756) ---
    console.log('\n=== Foldable Unfolded Square (672x660 & 768x756) ===')
    await page.setViewport(672, 660, true)
    await page.sleep(160)
    await auditView(page, '37h-fold-unfolded-672-chat', results)
    await page.eval(`document.querySelector('.composer-context-btn')?.click()`)
    await page.waitFor(`!!document.querySelector('.ui-popover-content[aria-label="Context used"]')`, 'unfolded 672 context popover')
    await auditView(page, '37h2-fold-unfolded-672-context', results)
    await page.pressEscape()
    await page.sleep(120)

    await page.setViewport(768, 756, true)
    await page.sleep(180)
    await auditView(page, '37i-fold-unfolded-768-chat', results)
    await page.eval(`document.querySelector('.composer-context-btn')?.click()`)
    await page.waitFor(`!!document.querySelector('.ui-popover-content[aria-label="Context used"]')`, 'unfolded 768 context popover')
    await auditView(page, '37i2-fold-unfolded-768-context', results)
    await page.pressEscape()
    await page.sleep(120)
    await page.eval(`document.querySelector('.composer-tools-btn')?.click()`)
    await page.waitFor(`!!document.querySelector('.ui-popover-content[aria-label="Tools for this chat"]')`, 'unfolded 768 tools popover')
    await auditView(page, '37i3-fold-unfolded-768-tools', results)
    await page.pressEscape()
    await page.sleep(120)
    // --- iPhone Duo and notched phones: every edge partly covered, each by a different amount ---
    console.log('\n=== Covered screen edges (iPhone Duo closed 466x678, open 951x669) ===')
    for (const [name, width, height] of [['closed', 466, 678], ['open', 951, 669], ['open-tall', 669, 951]]) {
      await page.setViewport(width, height, true)
      await page.setSafeArea({ top: 47, right: 62, bottom: 34, left: 21 })
      const view = (label) => auditView(page, `37j-duo-${name}-${label}`, results)
      await view('chat')
      await page.eval(`document.querySelector('.composer-tools-btn')?.click()`)
      await page.waitFor(`!!document.querySelector('.ui-popover-content[aria-label="Tools for this chat"]')`, `duo ${name} tools popover`)
      await view('tools')
      await page.pressEscape()
      await page.sleep(120)
      await page.realClickAriaOrSelector('Conversation options')
      await page.waitFor(`!!document.querySelector('[role="menu"]')`, `duo ${name} conversation menu`)
      await view('menu')
      await page.pressEscape()
      await page.sleep(120)
      await page.ensureSidebarVisible()
      await view('sidebar')
      await page.openHelpMenuItem('License & terms')
      await page.waitFor(`!!document.querySelector('[role="dialog"]')`, `duo ${name} dialog`)
      await view('dialog')
      await page.clickText('[role="dialog"] button', 'Close')
      await page.sleep(150)
      await page.openNavPane('Settings')
      await view('settings')
      await page.openNavPane('Devices')
      await page.clickText('.devices-body button', 'Add several computers with one key')
      await page.waitFor(`!!document.querySelector('#enrollment-name')`, `duo ${name} enrollment keys`)
      await page.eval(`document.querySelector('.enrollment-keys').scrollIntoView()`)
      await page.sleep(200)
      await view('enrollment-keys')
      await page.clickText('.devices-body button', 'Add several computers with one key')
      await page.openNavPane('Chat')
    }
    await page.setSafeArea({})
    await page.setViewport(768, 756, true)
    await page.ensureSidebarVisible()
    // Switch back to Quarterly Security so the Light Theme sweep starts in the expected state
    await page.clickText('.sidebar button', 'Quarterly Security')
    await page.sleep(200)

    // --- Light Theme Deep Sweep 1440x900 ---
    console.log('\n=== Light Theme 1440x900 ===')
    await page.setViewport(1440, 900, false)
    await page.setAppearance({ modeLabel: 'Light' })
    await page.openNavPane('Chat')
    await auditView(page, '38-chat-light', results)

    // Light Theme Legal Modal Viewer
    await page.openHelpMenuItem('License & terms')
    await page.waitFor(`!!document.querySelector('[role="dialog"]')`, 'legal modal in light theme')
    await auditView(page, '38b-legal-modal-light', results)
    await page.clickText('[role="dialog"] button', 'Close')
    await page.sleep(150)

    // Light Theme Context Inspector (select opencode conversation with My Chrome active)
    await page.clickText('.sidebar button', 'Investigate elevated P99 latency')
    await page.sleep(220)
    await auditView(page, '38a-chat-opencode-light', results)
    await page.realClickAriaOrSelector('Conversation options')
    await page.waitFor(`!!document.querySelector('[role="menu"]')`, 'conversation options menu')
    await page.clickText('[role="menuitem"]', 'Inspect context')
    await page.waitFor(`!!document.querySelector('[aria-label="Context inspector"]')`, 'context inspector in light theme')
    await auditView(page, '38c-context-inspector-light', results)
    await page.clickText('[aria-label="Context inspector"] button', 'Close')
    await page.sleep(150)

    // Light Theme Keyboard Shortcuts
    await page.eval(`document.body.focus(); window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true }))`)
    await page.waitFor(`!!document.querySelector('[aria-label="Keyboard shortcuts"]')`, 'Keyboard shortcuts in light theme')
    await page.sleep(150)
    await auditView(page, '38d-shortcuts-light', results)
    await page.pressEscape()
    await page.waitFor(`!document.querySelector('[aria-label="Keyboard shortcuts"]')`, 'Keyboard shortcuts closed in light theme')

    // Light Theme Settings (Providers, Apps & tools, Governance, SCIM)
    await page.openNavPane('Settings')
    await page.clickText('[role="tab"]', 'Providers & models')
    await auditView(page, '39-settings-providers-light', results)
    await page.clickText('[role="tab"]', 'Apps & tools')
    await page.clickText('[role="tab"]', 'MCP servers')
    await page.waitFor(`document.querySelector('.settings-body')?.textContent.includes('Acme CRM')`, 'MCP server list in light theme')
    await auditView(page, '39a-tools-mcp-light', results)
    await page.clickText('[role="tab"]', 'Workspace')
    await page.clickText('[role="tab"]', 'Governance')
    await auditView(page, '39b-settings-governance-light', results)
    await page.clickText('[role="tab"]', 'SCIM 2.0')
    await auditView(page, '39c-settings-scim-light', results)

    // Light Theme Account + Setup & Help + Artifacts
    await page.openNavPane('Account')
    await auditView(page, '39d-account-light', results)
    await page.openHelpMenuItem('Setup & help')
    await auditView(page, '39e-help-light', results)
    await page.openNavPane('Artifacts')
    await auditView(page, '39f-artifacts-light', results)
    await page.clickText('.library-list button', 'Q4 Security & Infrastructure Rollout Runbook')
    await page.sleep(250)
    await page.clickText('.artifact-collab-bar button', 'Comments')
    await page.waitFor(`!!document.querySelector('.artifact-comments-panel')`, 'light artifact comments panel')
    await page.sleep(250)
    await auditView(page, '39f2-artifact-collab-light', results)

    await page.openNavPane('Devices')
    await page.clickText('.devices-body button', 'Set up this computer')
    await page.waitFor(`!!document.querySelector('[aria-label="First-run setup wizard"]')`, 'first-run setup wizard light')
    await page.sleep(200)
    await page.clickText('.first-run-advanced summary', 'Advanced')
    await auditView(page, '39f2-first-run-wizard-light', results)
    await page.pressEscape()
    await page.waitFor(`!document.querySelector('[aria-label="First-run setup wizard"]')`, 'first-run setup wizard closed light')

    // Light Theme Project Workspace with indexed chunk badges + live RAG citations
    await page.showProjectChats('Q4 Security & Infrastructure Rollout')
    await page.clickExactAriaOrTitle('Open project Q4 Security & Infrastructure Rollout')
    await page.waitFor(`!!document.querySelector('.project-search-input')`, 'project workspace light')
    await page.eval(`(() => {
      const inp = document.querySelector('.project-search-input')
      if (!inp) return
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
      setter.call(inp, 'rollback uptime SLA')
      inp.dispatchEvent(new Event('input', { bubbles: true }))
      setTimeout(() => inp.form?.requestSubmit?.(), 60)
    })()`)
    await page.waitFor(`document.querySelectorAll('.project-search-hit').length > 0`, 'project knowledge search hits light')
    await page.sleep(200)
    await auditView(page, '39f2-project-workspace-light', results)
    await page.clickText('.project-workspace button', 'Close')
    await page.sleep(180)

    // --- Alternate Dynamic Accent Seeds in Light Mode (Blue #2563eb & Amber #c87d28) ---
    console.log('\n=== Alternate Dynamic Accents (Light) 1440x900 ===')
    await page.setAppearance({ modeLabel: 'Light', accentLabel: 'Blue' })
    await page.openNavPane('Chat')
    await auditView(page, '39g-chat-light-blue', results)
    await page.openNavPane('Settings')
    await auditView(page, '39h-settings-light-blue', results)

    await page.setAppearance({ modeLabel: 'Light', accentLabel: 'Amber' })
    await page.openNavPane('Chat')
    await auditView(page, '39i-chat-light-amber', results)
    await page.openNavPane('Settings')
    await auditView(page, '39j-settings-light-amber', results)

    // --- Alternate Dynamic Accent Seeds in Dark Mode (Blue #2563eb & Amber #c87d28) ---
    console.log('\n=== Alternate Dynamic Accents (Dark) 1440x900 ===')
    await page.setAppearance({ modeLabel: 'Dark', accentLabel: 'Blue' })
    await page.openNavPane('Chat')
    await auditView(page, '39k-chat-dark-blue', results)
    await page.openNavPane('Settings')
    await auditView(page, '39l-settings-dark-blue', results)

    await page.setAppearance({ modeLabel: 'Dark', accentLabel: 'Amber' })
    await page.openNavPane('Chat')
    await auditView(page, '39m-chat-dark-amber', results)
    await page.openNavPane('Settings')
    await auditView(page, '39n-settings-dark-amber', results)

    // --- OLED True-Black Dark Mode Sweep (Violet default accent) ---
    console.log('\n=== OLED Dark Mode 1440x900 ===')
    await page.setAppearance({ modeLabel: 'OLED', accentLabel: 'Violet' })
    await page.openNavPane('Chat')
    await auditView(page, '40a-chat-oled-desktop', results)

    await page.eval(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true }))`)
    await page.waitFor(`!!document.querySelector('[aria-label="Command palette"]')`, 'Command palette open in OLED')
    await page.sleep(150)
    await auditView(page, '40b-command-palette-oled-desktop', results)
    await page.pressEscape()
    await page.waitFor(`!document.querySelector('[aria-label="Command palette"]')`, 'Command palette closed in OLED')

    await page.openNavPane('Settings')
    await auditView(page, '40c-settings-oled-desktop', results)

    // Switch back to Light for Quick Entry check
    await page.setAppearance({ modeLabel: 'Light', accentLabel: 'Violet' })

    // Desktop Quick Entry window (?quick=1 at 640x360)
    console.log('\n=== Quick Entry 640x360 ===')
    await page.setViewport(640, 360, false)
    await page.send('Page.navigate', { url: `${baseUrl}/?quick=1` })
    await page.waitFor(`!!document.querySelector('textarea')`, 'quick entry window')
    await auditView(page, '40-quick-entry-light', results)

    // Desktop sign-in confirm, in the signed-in browser (#162)
    const signinChallenge = 'Ab3-_'.repeat(9).slice(0, 43)
    for (const [label, width, height] of [['desktop', 1440, 900], ['mobile', 390, 844], ['duo', 466, 678]]) {
      await page.setViewport(width, height, label !== 'desktop')
      await page.send('Page.navigate', { url: `${baseUrl}/?desktop_signin=${signinChallenge}` })
      await page.waitFor(`document.body?.textContent.includes('Sign in the Desktop app?')`, `desktop sign-in confirm ${label}`)
      await page.sleep(300)
      await auditView(page, `42-desktop-signin-confirm-${label}`, results)
      await page.clickText('[role="dialog"] button', 'Cancel')
    }

    // OLED Login screen (unauthenticated)
    console.log('\n=== OLED Login & Closed-Registration Login 1440x900 ===')
    await page.setViewport(1440, 900, false)
    await page.send('Network.clearBrowserCookies')
    await page.eval(`try { localStorage.setItem('morehelm-theme', 'oled'); localStorage.removeItem('morehelm-accent-cache') } catch {}`)
    await page.send('Page.navigate', { url: baseUrl })
    await page.waitFor(`document.body?.textContent.includes('Registration is closed')`, 'OLED login screen')
    await auditView(page, '40d-login-oled-desktop', results)

    // Closed-registration Sign-in screen (default dark): must show only ONE "Sign in" button
    await page.eval(`try { localStorage.removeItem('morehelm-theme'); localStorage.removeItem('morehelm-accent'); localStorage.removeItem('morehelm-accent-cache') } catch {}`)
    await page.send('Page.navigate', { url: baseUrl })
    await page.waitFor(`document.body?.textContent.includes('Registration is closed')`, 'closed-registration login screen')
    const signInBtnCount = await page.eval(
      `[...document.querySelectorAll('button')].filter((b) => (b.textContent || '').trim() === 'Sign in').length`,
    )
    if (signInBtnCount !== 1) {
      throw new Error(`Expected exactly 1 "Sign in" button when registration is closed, found ${signInBtnCount}`)
    }
    await auditView(page, '41-login-closed-registration-desktop', results)

    // The same screen inside the desktop shell offers browser sign-in.
    await page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.__TAURI_INTERNALS__ = { invoke: async (cmd) => (cmd === 'start_browser_signin' ? '${'Ab3-_'.repeat(9).slice(0, 43)}' : null) }`,
    })
    for (const [label, width, height] of [['desktop', 1440, 900], ['mobile', 390, 844]]) {
      await page.setViewport(width, height, label !== 'desktop')
      await page.send('Page.navigate', { url: baseUrl })
      await page.waitFor(`document.body?.textContent.includes('Sign in with your browser')`, `desktop shell login ${label}`)
      await page.clickText('button', 'Sign in with your browser')
      await page.waitFor(`document.body?.textContent.includes('Check that it shows the code')`, `desktop shell match code ${label}`)
      await auditView(page, `43-login-desktop-shell-${label}`, results)
    }

    // Summary
    const totalIssues = results.reduce((sum, r) => sum + r.issues.length, 0)
    const failingViews = results.filter((r) => r.issues.length > 0).length
    console.log('\n=== UI Layout Audit Summary ===')
    console.log(`Views audited: ${results.length}`)
    console.log(`Views clean:   ${results.length - failingViews}/${results.length}`)
    console.log(`Layout issues: ${totalIssues}`)
    console.log(`Console errs:  ${consoleErrors.length}`)
    console.log(`Page errs:     ${pageErrors.length}`)
    if (consoleErrors.length) console.log('Console errors:', consoleErrors)
    if (pageErrors.length) console.log('Page errors:', pageErrors)

    if (!reportOnly && (totalIssues > 0 || consoleErrors.length > 0 || pageErrors.length > 0)) {
      process.exitCode = 1
    }
  } finally {
    if (extHeartbeatTimer) clearInterval(extHeartbeatTimer)
    try { ws?.close() } catch {}
    try { chromeProc?.kill('SIGTERM') } catch {}
    try { serverProc?.kill('SIGTERM') } catch {}
    try { mockOt?.server?.closeAllConnections?.() } catch {}
    try { mockOt?.server?.close() } catch {}
    await rm(userDataDir, { recursive: true, force: true }).catch(() => {})
  }
  process.exit(process.exitCode ?? 0)
}

main().catch((err) => {
  console.error('UI LAYOUT AUDIT FAILED:', err)
  process.exit(1)
})
