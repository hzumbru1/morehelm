#!/usr/bin/env node
/**
 * Captures crisp, up-to-date 1440x900 UI screenshots (23 images: 01-15 dark
 * mode, 16 OLED True Black with open sidebar Appearance popover, and 17-23
 * covering Subscriptions, 1-Click Remote MCP Apps, Built-In Agent Browser,
 * Chat Artifacts Live Collab, Rich Sheets, Rich Slides, and 3D Design Studio)
 * for `docs/guides/images/` against a throwaway local MoreHelm hub (in-memory
 * PGlite, in-process mock Open Terminal stub, strictly synthetic `alice` /
 * `example.com` fixtures, zero real secrets or host paths).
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

/** Build a minimal valid renderable glTF 2.0 binary (.glb) 40x30x20 mm box mesh for 3D Studio. */
function buildDemoBoxGlbBase64() {
  // 8 box corners (metres; server converts glTF metres -> mm for CAD display)
  const hx = 0.02
  const hy = 0.015
  const hz = 0.01
  const positions = new Float32Array([
    -hx, -hy, hz, hx, -hy, hz, hx, hy, hz, -hx, hy, hz, // front
    -hx, -hy, -hz, -hx, hy, -hz, hx, hy, -hz, hx, -hy, -hz, // back
  ])
  const indices = new Uint16Array([
    0, 1, 2, 0, 2, 3, // front
    4, 5, 6, 4, 6, 7, // back
    3, 2, 6, 3, 6, 5, // top
    0, 4, 7, 0, 7, 1, // bottom
    1, 7, 6, 1, 6, 2, // right
    0, 3, 5, 0, 5, 4, // left
  ])
  const posBuf = Buffer.from(positions.buffer)
  const idxBuf = Buffer.from(indices.buffer)
  const binRaw = Buffer.concat([posBuf, idxBuf])
  const binPad = (4 - (binRaw.length % 4)) % 4
  const binChunk = Buffer.concat([binRaw, Buffer.alloc(binPad)])

  const gltf = {
    asset: { version: '2.0', generator: 'morehelm-demo-fixture' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Enclosure', mesh: 0 }],
    materials: [
      {
        name: 'Anodized',
        pbrMetallicRoughness: {
          baseColorFactor: [0.32, 0.56, 0.84, 1],
          metallicFactor: 0.25,
          roughnessFactor: 0.55,
        },
      },
    ],
    meshes: [
      {
        name: 'EnclosureMesh',
        primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }],
      },
    ],
    buffers: [{ byteLength: binChunk.length }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: posBuf.length, target: 34962 },
      { buffer: 0, byteOffset: posBuf.length, byteLength: idxBuf.length, target: 34963 },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 8,
        type: 'VEC3',
        min: [-hx, -hy, -hz],
        max: [hx, hy, hz],
      },
      {
        bufferView: 1,
        componentType: 5123,
        count: indices.length,
        type: 'SCALAR',
      },
    ],
  }

  const jsonRaw = Buffer.from(JSON.stringify(gltf), 'utf8')
  const jsonPad = (4 - (jsonRaw.length % 4)) % 4
  const jsonChunk = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)])

  const totalLength = 12 + 8 + jsonChunk.length + 8 + binChunk.length
  const out = Buffer.alloc(totalLength)
  out.write('glTF', 0, 'ascii')
  out.writeUInt32LE(2, 4)
  out.writeUInt32LE(totalLength, 8)
  out.writeUInt32LE(jsonChunk.length, 12)
  out.writeUInt32LE(0x4e4f534a, 16) // JSON
  jsonChunk.copy(out, 20)
  const binHeaderOffset = 20 + jsonChunk.length
  out.writeUInt32LE(binChunk.length, binHeaderOffset)
  out.writeUInt32LE(0x004e4942, binHeaderOffset + 4) // BIN
  binChunk.copy(out, binHeaderOffset + 8)
  return out.toString('base64')
}

/**
 * Tiny in-process mock Open Terminal stub bound to an ephemeral loopback port.
 * Lets Folder Picker, Subscriptions, and Chat workspace render clean
 * `/Users/alice/workspace` fixtures without exposing host paths or enabling
 * local hub execution.
 */
function startMockOpenTerminalStub() {
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = url.pathname
    if (pathname === '/agents') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          protocol_version: 1,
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
            {
              id: 'acp-claude',
              name: 'Claude',
              available: true,
              models: [
                { id: 'sonnet', name: 'Sonnet' },
                { id: 'opus', name: 'Opus' },
              ],
            },
            {
              id: 'acp-codex',
              name: 'Codex',
              available: true,
              models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex' }],
            },
            {
              id: 'acp-gemini',
              name: 'Gemini',
              available: true,
              models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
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
          dir: '/Users/alice/workspace',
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
    if (pathname === '/files/write') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, created: true }))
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
const DEMO_PASSWORD = 'alice-demo-password-1234'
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
    MOREHELM_ALLOW_MOCK_HARNESS: '1',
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
      '--enable-webgl',
      '--ignore-gpu-blocklist',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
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
    await sleep(160)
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
    await sleep(180)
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
      await sleep(160)
    }
    await clickText('.sidebar button', label)
  }
  const apiPost = async (path, payload) => {
    return await ev(`(async () => {
      const csrfRes = await fetch('/api/auth/csrf')
      const csrfData = await csrfRes.json().catch(() => ({}))
      const token = csrfData.token || csrfData.csrfToken || ''
      const res = await fetch(${JSON.stringify(path)}, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': token },
        body: JSON.stringify(${JSON.stringify(payload)}),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(${JSON.stringify(path)} + ' -> ' + res.status + ' ' + JSON.stringify(body))
      return body
    })()`)
  }

  await send('Page.enable')
  await send('Runtime.enable')
  await send('Page.navigate', { url: BASE })
  await waitFor(`!!document.querySelector('#auth-email')`, 'login page')
  await shot('01-login')

  // Register owner via real form (strictly public placeholder alice@example.com)
  await clickText('button[role="tab"]', 'Create account')
  await waitFor(`!!document.querySelector('#auth-name')`, 'register form')
  await setInput('#auth-name', 'Alice Admin')
  await setInput('#auth-email', 'alice@example.com')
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

  // Accept legal terms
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
  await waitFor(`!!document.querySelector('[aria-label="First-run setup wizard"]')`, 'first-run wizard')
  await clickAria('[role="dialog"] button', 'Close dialog')
  await waitFor(`!document.querySelector('[role="dialog"]')`, 'legal gate and wizard dismissed')

  // Dedicated Devices view -> Add device pairing wizard -> manual Open Terminal pointing to clean local stub
  await clickText('.sidebar button', 'Devices')
  await waitFor(`!!document.querySelector('section[aria-label="Devices"]')`, 'devices pane')
  await clickText('.devices-body button', 'Add device')
  await waitFor(
    `[...document.querySelectorAll('button')].some((b) => (b.textContent || '').includes('Add manually'))`,
    'pair wizard',
  )
  await shot('03-add-device')
  await clickText('button', 'Add manually')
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

  // Seed clean demo conversation + rich artifacts (Doc, Sheet, Slides, 3D Model) via authenticated API
  const devicesRes = await ev(`(async () => (await fetch('/api/devices')).json())()`)
  const devicesList = Array.isArray(devicesRes) ? devicesRes : (devicesRes.devices || [])
  const deviceId = devicesList[0]?.id

  const demoConv = await apiPost('/api/conversations', {
    title: 'Q4 Security & Launch Workspace',
    deviceId,
    harness: 'mock',
    cwd: '/Users/alice/workspace',
  })

  const runbookMarkdown = [
    '# Q4 Security & Infrastructure Rollout Runbook',
    '',
    'Prepared for the engineering rollout across regional hubs.',
    '',
    '## Key Milestones',
    '- [x] Enable OIDC SSO + SCIM 2.0 deprovisioning across all hubs',
    '- [x] Configure **One-click Remote MCP** connectors for Notion, Linear, and Sentry',
    '- [ ] Verify live Team + AI co-editing checkpoints and native `.docx` export',
    '',
    '> Keep `MOREHELM_ALLOW_LOCAL_TERMINAL=0` on shared servers and pair individual workstations.',
  ].join('\n')

  await apiPost('/api/artifacts', {
    kind: 'document',
    title: 'Q4 Security & Infrastructure Rollout Runbook',
    conversationId: demoConv.id,
    content: runbookMarkdown,
  })

  // Seed one mock assistant reply containing the fenced markdown runbook so Chat's
  // right-panel Artifacts pane renders it with live Team + AI co-editing & Share.
  await apiPost(`/api/conversations/${demoConv.id}/prompt`, {
    text: `Draft the Q4 rollout runbook:\n\n\`\`\`markdown\n${runbookMarkdown}\n\`\`\`\n\nPlease review.`,
  })

  await apiPost('/api/artifacts', {
    kind: 'sheet',
    title: 'Quarterly Token & Cost Budget',
    content: [
      '--- sheet: Summary ---',
      'Team,Q1 Tokens,Q2 Tokens,Q3 Tokens,Total,Budget Status',
      'Platform,120000,145000,162000,=SUM(B2:D2),On track',
      'Security,88000,94000,101000,=SUM(B3:D3),On track',
      'Product,154000,168000,189000,=SUM(B4:D4),Watch',
      'Total,=SUM(B2:B4),=SUM(C2:C4),=SUM(D2:D4),=SUM(E2:E4),Healthy',
      '--- sheet: Assumptions ---',
      'Metric,Value,Notes',
      'Alert Threshold,85%,Monthly quota alert',
      'Retention Mode,Cold Archive,Lossless gzip compression',
    ].join('\n'),
  })

  await apiPost('/api/artifacts', {
    kind: 'slides',
    title: 'Zero-Trust Architecture Review',
    content: [
      '# Zero-Trust Agent Architecture',
      'Private-first AI workspaces for modern engineering teams',
      '',
      '---',
      '',
      '## Core Security Pillars',
      '- Ephemeral Built-In Agent Browser with human **Take over**',
      '- AES-256-GCM sealed per-user credentials & OAuth 2.1 DCR',
      '- Owner-only personal Claude, Codex, and Gemini CLI subscriptions',
      '',
      '---',
      '',
      '## Collaborative Rich Office Suite',
      '- Live Team + AI co-editing with 1-click Undo checkpoints',
      '- Native Word (`.docx`), Excel (`.xlsx`), and PowerPoint (`.pptx`) export',
    ].join('\n'),
  })

  await apiPost('/api/artifacts/import-3d', {
    filename: 'sensor-enclosure.glb',
    title: 'Sensor Enclosure Prototype',
    conversationId: demoConv.id,
    dataBase64: buildDemoBoxGlbBase64(),
  })

  // Reload once so the sidebar conversation list & artifacts reflect the seeded fixtures cleanly,
  // then approve the pending mock tool permission so the assistant reply finishes cleanly.
  await send('Page.navigate', { url: BASE })
  await waitFor(
    `!!document.querySelector('.composer textarea') && document.body.textContent.includes('Q4 Security & Launch Workspace')`,
    'reloaded with seeded workspace',
  )
  await clickText('.sidebar button', 'Q4 Security & Launch Workspace')
  await waitFor(`document.body.textContent.includes('Allow once')`, 'mock permission card')
  await clickText('button', 'Allow once')
  await waitFor(
    `document.body.textContent.includes('(mock harness)')`,
    'mock assistant reply completed',
  )
  await sleep(400)

  // Return to centered Chat-First New Chat canvas
  await clickText('.sidebar button', 'New chat')
  await waitFor(
    `!!document.querySelector('.composer textarea') && document.body.textContent.includes('What are we working on?')`,
    'new chat canvas',
  )
  await sleep(250)
  await shot('04-chat-workspace')

  // Folder picker modal opened from the composer's Computer menu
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

  // Private (temporary) chat
  await clickAria('.sidebar button', 'Temporary chat')
  await waitFor(`document.body.textContent.includes('Close & discard')`, 'temporary chat')
  await shot('06-temporary-chat')
  await clickText('button', 'Close & discard')
  await waitFor(`!document.body.textContent.includes('Close & discard')`, 'temporary chat closed')

  // Open seeded conversation -> capture Right Workspace Panel: Built-In Agent Browser (19) & Chat Artifacts Live Collab (20)
  await clickText('.sidebar button', 'Q4 Security & Launch Workspace')
  await waitFor(`!!document.querySelector('.composer textarea')`, 'demo conversation opened')
  // Open Right Workspace Panel if collapsed
  const panelOpen = await ev(`!!document.querySelector('.workspace-sidepanel')`)
  if (!panelOpen) {
    await clickAria('button', 'Toggle workspace panel')
    await waitFor(`!!document.querySelector('.workspace-sidepanel')`, 'right workspace panel opened')
  }
  await clickText('.workspace-sidepanel [role="tab"]', 'Browser')
  await waitFor(`document.body.textContent.includes('Agent browser')`, 'agent browser pane')
  await shot('19-agent-browser')

  // Switch Right Workspace Panel -> More workspace views -> Artifacts (Live Collab + Share + Rich Document in Chat)
  await realClickAria('.workspace-sidepanel button', 'More workspace views')
  await waitFor(`!!document.querySelector('[role="menuitem"]')`, 'workspace panel more menu')
  await clickText('[role="menuitem"]', 'Artifacts')
  await waitFor(
    `!!document.querySelector('aside[aria-label="Artifacts"]') && document.body.textContent.includes('Key Milestones')`,
    'chat artifacts pane',
  )
  await shot('20-chat-artifacts-collab')

  // Research mode (Sidebar -> More -> Research)
  await openSidebarMoreItem('Research')
  await waitFor(`!!document.querySelector('section[aria-label="Research mode"]')`, 'research panel')
  await shot('07-research-mode')

  // Artifact Library -> Document (08), Sheet (21), Slides (22), 3D Studio (23)
  await clickText('.sidebar button', 'Artifacts')
  await waitFor(
    `!!document.querySelector('section[aria-label="Artifacts library"]') && document.querySelectorAll('.library-list button').length >= 3`,
    'artifact library loaded',
  )
  await clickText('.library-list button', 'Q4 Security & Infrastructure Rollout Runbook')
  await waitFor(`document.body.textContent.includes('Key Milestones')`, 'rich document loaded')
  await shot('08-artifact-library')

  await clickText('.library-list button', 'Quarterly Token & Cost Budget')
  await waitFor(`document.body.textContent.includes('Platform')`, 'rich sheet loaded')
  await shot('21-rich-sheet-editor')

  await clickText('.library-list button', 'Zero-Trust Architecture Review')
  await waitFor(`document.body.textContent.includes('Zero-Trust Agent Architecture')`, 'rich slides loaded')
  await shot('22-rich-slides-editor')

  const has3d = await ev(
    `[...document.querySelectorAll('.library-list button')].some((b) => (b.textContent || '').includes('Sensor Enclosure Prototype'))`,
  )
  if (has3d) {
    await clickText('.library-list button', 'Sensor Enclosure Prototype')
    await sleep(800)
    // Open full-screen 3D Design Studio when available so the screenshot showcases
    // the interactive 3D viewport, Cutaway/Bounds controls, and resizable Chat rail.
    const hasOpenFull = await ev(
      `[...document.querySelectorAll('button')].some((b) => (b.textContent || '').trim() === 'Open full screen')`,
    )
    if (hasOpenFull) {
      await clickText('button', 'Open full screen')
      await sleep(900)
    }
    await shot('23-model3d-studio')
    if (hasOpenFull) {
      await ev(`(() => {
        const btn = [...document.querySelectorAll('button')].find((b) =>
          (b.textContent || '').trim() === 'Back to library' || (b.textContent || '').trim() === 'Close',
        )
        btn?.click()
      })()`)
      await sleep(300)
    }
  }

  // Settings -> People (09)
  await clickAria('.sidebar button', 'Settings')
  await waitFor(
    `(() => {
      const s = document.querySelector('section[aria-label="Settings"]')
      return !!s && (s.textContent || '').includes('Alice Admin')
    })()`,
    'settings people loaded',
  )
  await shot('09-settings-people')

  // Settings -> Providers & models -> Your subscriptions (17)
  await clickText('section[aria-label="Settings"] [role="tab"]', 'Providers & models')
  await waitFor(`document.body.textContent.includes('Your subscriptions')`, 'subscriptions panel')
  await shot('17-subscriptions-providers')

  // Settings -> Apps & tools -> Apps (One-click Remote MCP DCR) (18)
  await clickText('section[aria-label="Settings"] [role="tab"]', 'Apps & tools')
  await waitFor(`document.body.textContent.includes('Notion')`, 'apps tab loaded')
  await shot('18-one-click-mcp-apps')

  // Settings -> Apps & tools -> Skills (10)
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

  // Settings -> Workspace -> Governance (11)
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

  // Settings -> Workspace -> SCIM 2.0 (12)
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

  // Settings -> Account -> Security & sessions -> TOTP 2FA (13)
  await clickAria('.sidebar button', 'Account')
  await waitFor(
    `!!document.querySelector('[aria-label="Account"]')`,
    'account tab inside settings',
  )
  await clickText('[aria-label="Account sections"] [role="tab"]', 'Security & sessions')
  await waitFor(
    `document.body.textContent.includes('Set up two-factor authentication')`,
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
    const cards = [...document.querySelectorAll('[aria-label="Account"] .ui-card')]
    const totpCard = cards.find((c) => (c.textContent || '').includes('Two-factor authentication (TOTP)'))
    totpCard?.scrollIntoView({ behavior: 'instant', block: 'start' })
  })()`)
  await shot('13-account-totp-security')

  // Setup & Help -> Searchable Guides (14) & AI Environment Advisor (15)
  // Scrub any host-specific Tailscale MagicDNS name from /api/org/diagnostics so
  // screenshots never leak a developer's real machine name or tailnet ID.
  await ev(`(() => {
    if (window.__origFetchForGuideShots) return
    window.__origFetchForGuideShots = window.fetch.bind(window)
    window.fetch = async (...args) => {
      const res = await window.__origFetchForGuideShots(...args)
      const url = typeof args[0] === 'string' ? args[0] : (args[0]?.url || '')
      if (url.includes('/api/org/diagnostics') && res.ok) {
        const data = await res.clone().json().catch(() => null)
        if (data && Array.isArray(data.checks)) {
          const scrubbed = JSON.stringify(data).replace(
            /[a-z0-9-]{1,63}\\.tail[0-9a-f]{4,16}\\.ts\\.net/gi,
            'alice-hub.example.ts.net',
          )
          return new Response(scrubbed, {
            status: res.status,
            statusText: res.statusText,
            headers: { 'content-type': 'application/json' },
          })
        }
      }
      return res
    }
  })()`)
  await realClickAria('.sidebar button', 'Help and legal')
  await waitFor(`!!document.querySelector('[role="menu"]')`, 'help and legal menu')
  await clickText('[role="menuitem"]', 'Setup & help')
  await waitFor(
    `document.body.textContent.includes('Searchable how-to guides') && document.body.textContent.includes('Copy secret-free AI audit prompt')`,
    'guides & ai advisor loaded',
  )
  await shot('14-help-guides-ai-advisor')

  await ev(`document.querySelector('#help-ai-advisor')?.scrollIntoView({ behavior: 'instant', block: 'start' })`)
  await shot('15-ai-security-advisor')
  await ev(`(() => {
    if (window.__origFetchForGuideShots) {
      window.fetch = window.__origFetchForGuideShots
      delete window.__origFetchForGuideShots
    }
  })()`)

  // Appearance popover in OLED True Black mode + dynamic HCT Teal accent (16)
  await clickText('.sidebar button', 'New chat')
  await waitFor(
    `!!document.querySelector('.composer textarea') && document.body.textContent.includes('What are we working on?')`,
    'new chat restored for appearance shot',
  )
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

  console.log('All 23 guide screenshots captured cleanly!')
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
