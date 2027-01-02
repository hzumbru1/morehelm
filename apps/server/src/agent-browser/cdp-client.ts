/**
 * Lightweight zero-Playwright Chrome DevTools Protocol (CDP) controller over
 * local `127.0.0.1` WebSocket (`ws`).
 *
 * Security & privacy invariants:
 * - Launches local Chrome/Chromium/Edge/Brave with `--remote-debugging-port=0`
 *   and an isolated ephemeral `--user-data-dir` under `os.tmpdir()` that is
 *   recursively deleted on close.
 * - Screencast frames, DOM snapshots, console entries, and screenshots live
 *   strictly in memory — never written to disk, database tables, or audit logs.
 * - Agent-side `readPage` redacts password input values; agent-side `type`
 *   refuses password fields so credentials are entered directly by the human
 *   during takeover mode.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import type { DnsLookupFn } from '../ssrf.js'
import {
  startAgentBrowserEgressProxy,
  type AgentBrowserEgressProxy,
} from './egress-proxy.js'
import {
  detectHumanBlocker,
  validateAgentBrowserUrl,
  type HumanBlockerSignal,
} from './url-guard.js'

export interface BrowserViewport {
  width: number
  height: number
}

export interface BrowserFrameEvent {
  dataBase64: string
  width: number
  height: number
  timestamp: number
}

export interface BrowserConsoleEntry {
  level: 'log' | 'info' | 'warn' | 'error'
  text: string
  timestamp: number
}

export interface BrowserPageElement {
  id: string
  role: string
  tag: string
  type?: string
  label: string
  value?: string
  disabled?: boolean
  options?: string[]
  x: number
  y: number
}

export interface BrowserPageSnapshot {
  url: string
  title: string
  text: string
  elements: BrowserPageElement[]
  formatted: string
  blocker: HumanBlockerSignal
}

export interface BrowserClickInput {
  elementId?: string
  x?: number
  y?: number
  button?: 'left' | 'right' | 'middle'
  clickCount?: number
}

export interface BrowserTypeInput {
  text: string
  elementId?: string
  submit?: boolean
  clear?: boolean
}

export interface BrowserScrollInput {
  direction: 'up' | 'down' | 'left' | 'right'
  amount?: number
  x?: number
  y?: number
}

export type HumanBrowserInput =
  | {
      kind: 'mouse'
      action: 'move' | 'down' | 'up' | 'click' | 'dblclick'
      x: number
      y: number
      button?: 'left' | 'right' | 'middle'
    }
  | {
      kind: 'wheel'
      x: number
      y: number
      deltaX: number
      deltaY: number
    }
  | {
      kind: 'key'
      action: 'down' | 'up' | 'press'
      key: string
      code?: string
      text?: string
      modifiers?: number
    }
  | {
      kind: 'text'
      text: string
    }

export interface BrowserNavigationState {
  url: string
  title: string
  canGoBack: boolean
  canGoForward: boolean
}

export interface AgentBrowserDriverCallbacks {
  onFrame: (frame: BrowserFrameEvent) => void
  onNavigation: (nav: BrowserNavigationState) => void
  onClosed: (reason: string) => void
  onBlockedNavigation?: (url: string) => void
}

export interface CdpBrowserDriverOptions {
  /** Allow explicit `http(s)://localhost`, `127.0.0.1`, or `[::1]` dev previews. Default: false. */
  allowLocalhostPreview?: boolean
  /** Optional custom DNS resolver (primarily for deterministic SSRF tests). */
  lookup?: DnsLookupFn
}

const CDP_CHILD_FETCH_TARGET_TYPES = new Set([
  '',
  'page',
  'iframe',
  'worker',
  'service_worker',
  'shared_worker',
  'webview',
])

/**
 * Validate a browser network request intercepted via CDP `Fetch.requestPaused`
 * (or child-frame navigation) BEFORE Chromium connects to the target host.
 *
 * Security invariants:
 * - Every `http:`, `https:`, `ws:`, and `wss:` request is validated through
 *   `validateAgentBrowserUrl` (blocking IMDS, private LANs, CGNAT, loopback
 *   unless explicitly enabled for literal localhost preview, and DNS rebinding).
 * - `about:blank` and `about:srcdoc` are allowed.
 * - `data:` and `blob:` are blocked for `Document` navigations (and unknown
 *   resource types); non-document `blob:` URLs validate any embedded http(s)
 *   origin.
 * - All other schemes (`file:`, `chrome:`, `chrome-extension:`, `devtools:`,
 *   `ftp:`, `javascript:`, etc.) are blocked.
 */
export async function evaluateBrowserFetchRequest(
  rawUrl: string,
  resourceType = '',
  options: CdpBrowserDriverOptions = {},
): Promise<{ allowed: boolean; reason?: string }> {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (!trimmed) {
    return { allowed: false, reason: 'Missing request URL.' }
  }
  const lowered = trimmed.toLowerCase()
  if (lowered === 'about:blank' || lowered === 'about:srcdoc') {
    return { allowed: true }
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { allowed: false, reason: 'Invalid request URL.' }
  }

  const rt = resourceType.trim().toLowerCase()
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    try {
      await validateAgentBrowserUrl(trimmed, {
        allowLocalhostPreview: Boolean(options.allowLocalhostPreview),
        ...(options.lookup ? { lookup: options.lookup } : {}),
      })
      return { allowed: true }
    } catch (err) {
      return {
        allowed: false,
        reason: err instanceof Error ? err.message : 'Blocked URL.',
      }
    }
  }

  if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
    const asHttp = `${parsed.protocol === 'wss:' ? 'https:' : 'http:'}${trimmed.slice(parsed.protocol.length)}`
    try {
      await validateAgentBrowserUrl(asHttp, {
        allowLocalhostPreview: Boolean(options.allowLocalhostPreview),
        ...(options.lookup ? { lookup: options.lookup } : {}),
      })
      return { allowed: true }
    } catch (err) {
      return {
        allowed: false,
        reason: err instanceof Error ? err.message : 'Blocked WebSocket URL.',
      }
    }
  }

  if (parsed.protocol === 'data:') {
    if (!rt || rt === 'document') {
      return { allowed: false, reason: 'Blocked data: document navigation.' }
    }
    return { allowed: true }
  }

  if (parsed.protocol === 'blob:') {
    if (!rt || rt === 'document') {
      return { allowed: false, reason: 'Blocked blob: document navigation.' }
    }
    const inner = parsed.pathname.trim()
    if (inner.startsWith('http://') || inner.startsWith('https://')) {
      try {
        await validateAgentBrowserUrl(inner, {
          allowLocalhostPreview: Boolean(options.allowLocalhostPreview),
          ...(options.lookup ? { lookup: options.lookup } : {}),
        })
        return { allowed: true }
      } catch (err) {
        return {
          allowed: false,
          reason: err instanceof Error ? err.message : 'Blocked blob: origin.',
        }
      }
    }
    if (inner.startsWith('null/')) {
      return { allowed: true }
    }
    return { allowed: false, reason: 'Blocked blob: URL.' }
  }

  return {
    allowed: false,
    reason: `Blocked URL scheme "${parsed.protocol}".`,
  }
}

/**
 * Abstract driver implemented by `CdpBrowserDriver` in production and by a
 * deterministic fake in unit/integration tests.
 */
export interface AgentBrowserDriver {
  readonly viewport: BrowserViewport
  navigate(url: string): Promise<BrowserNavigationState>
  goBack(): Promise<BrowserNavigationState>
  goForward(): Promise<BrowserNavigationState>
  reload(): Promise<BrowserNavigationState>
  readPage(): Promise<BrowserPageSnapshot>
  click(input: BrowserClickInput): Promise<{ x: number; y: number; label?: string }>
  type(input: BrowserTypeInput, options?: { fromAgent?: boolean }): Promise<{ x?: number; y?: number }>
  scroll(input: BrowserScrollInput): Promise<{ x: number; y: number }>
  select(elementId: string, value: string): Promise<{ selected: string }>
  getConsoleLogs(): BrowserConsoleEntry[]
  captureScreenshot(): Promise<{ dataBase64: string; mimeType: 'image/jpeg'; width: number; height: number }>
  dispatchHumanInput(input: HumanBrowserInput): Promise<void>
  close(): Promise<void>
}

export const DEFAULT_BROWSER_VIEWPORT: BrowserViewport = { width: 1280, height: 800 }
const MAX_CONSOLE_ENTRIES = 100
const MAX_CONSOLE_TEXT_CHARS = 500
const MAX_SNAPSHOT_TEXT_CHARS = 10_000
const MAX_SNAPSHOT_ELEMENTS = 150
const CDP_COMMAND_TIMEOUT_MS = 20_000
const CHROME_LAUNCH_TIMEOUT_MS = 15_000

interface PendingCdpCommand {
  resolve: (value: Record<string, unknown>) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const READ_PAGE_EVAL_SOURCE = `(() => {
  const MAX_ELEMENTS = ${MAX_SNAPSHOT_ELEMENTS};
  const MAX_TEXT = ${MAX_SNAPSHOT_TEXT_CHARS};
  const refs = new Map();
  const elements = [];
  let idx = 0;

  function clean(s, maxLen = 120) {
    if (!s) return '';
    return String(s).replace(/\\s+/g, ' ').trim().slice(0, maxLen);
  }

  function isVisible(el) {
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    return true;
  }

  function labelFor(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy.split(/\\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' ');
      if (clean(text)) return clean(text);
    }
    if (el.id) {
      const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lbl && clean(lbl.textContent)) return clean(lbl.textContent);
    }
    const parentLabel = el.closest('label');
    if (parentLabel && clean(parentLabel.textContent)) return clean(parentLabel.textContent);
    const placeholder = el.getAttribute('placeholder');
    if (placeholder) return clean(placeholder);
    const title = el.getAttribute('title');
    if (title) return clean(title);
    const alt = el.getAttribute('alt');
    if (alt) return clean(alt);
    return clean(el.innerText || el.textContent || el.getAttribute('name') || '');
  }

  const selector = [
    'a[href]',
    'button',
    'input',
    'textarea',
    'select',
    '[role="button"]',
    '[role="link"]',
    '[role="textbox"]',
    '[role="combobox"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[contenteditable="true"]'
  ].join(',');

  const nodes = document.querySelectorAll(selector);
  let hasOtpInput = false;
  for (const el of nodes) {
    if (elements.length >= MAX_ELEMENTS) break;
    if (!isVisible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const inputType = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : undefined;
    if (inputType === 'hidden') continue;
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    const nameHint = ((el.getAttribute('name') || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('placeholder') || '')).toLowerCase();
    if (ac === 'one-time-code' || /\\b(otp|2fa|totp|verification code|authenticator code)\\b/.test(nameHint)) {
      hasOtpInput = true;
    }

    const rect = el.getBoundingClientRect();
    const cx = Math.round(rect.left + rect.width / 2);
    const cy = Math.round(rect.top + rect.height / 2);
    idx += 1;
    const id = 'e' + idx;
    refs.set(id, el);

    const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag);
    let value;
    if (tag === 'input' || tag === 'textarea' || tag === 'select') {
      if (inputType === 'password') {
        value = el.value ? '[redacted]' : '';
      } else if (inputType === 'checkbox' || inputType === 'radio') {
        value = el.checked ? 'checked' : 'unchecked';
      } else {
        value = clean(el.value, 120);
      }
    }
    let options;
    if (tag === 'select' && el.options) {
      options = Array.from(el.options).slice(0, 20).map((o) => clean(o.textContent || o.value, 60));
    }
    elements.push({
      id,
      role,
      tag,
      type: inputType,
      label: labelFor(el),
      value,
      disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
      options,
      x: cx,
      y: cy,
    });
  }

  let hasCaptchaFrame = false;
  for (const frame of document.querySelectorAll('iframe')) {
    const src = (frame.getAttribute('src') || '').toLowerCase();
    const title = (frame.getAttribute('title') || '').toLowerCase();
    if (
      src.includes('recaptcha') ||
      src.includes('hcaptcha') ||
      src.includes('challenges.cloudflare.com') ||
      src.includes('turnstile') ||
      title.includes('recaptcha') ||
      title.includes('hcaptcha') ||
      title.includes('captcha')
    ) {
      hasCaptchaFrame = true;
      break;
    }
  }

  window.__morehelmAgentRefs = refs;
  const rawText = document.body ? (document.body.innerText || '') : '';
  const text = rawText.replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, MAX_TEXT);

  return {
    url: location.href,
    title: document.title || '',
    text,
    elements,
    hasCaptchaFrame,
    hasOtpInput,
  };
})()`

export function formatPageSnapshot(snapshot: Omit<BrowserPageSnapshot, 'formatted'>): string {
  const lines: string[] = [
    `URL: ${snapshot.url}`,
    `Title: ${snapshot.title || '(untitled)'}`,
  ]
  if (snapshot.blocker.blockerDetected && snapshot.blocker.reason) {
    lines.push(`BLOCKER (${snapshot.blocker.kind}): ${snapshot.blocker.reason}`)
  }
  lines.push('')
  lines.push('Interactive elements:')
  if (snapshot.elements.length === 0) {
    lines.push('(none visible)')
  } else {
    for (const el of snapshot.elements) {
      const roleDesc = el.type ? `${el.role}[${el.type}]` : el.role
      const labelPart = el.label ? ` ${JSON.stringify(el.label)}` : ''
      const valuePart = el.value ? ` value=${JSON.stringify(el.value)}` : ''
      const disabledPart = el.disabled ? ' (disabled)' : ''
      const optPart = el.options?.length ? ` options=[${el.options.slice(0, 8).join(', ')}]` : ''
      lines.push(`[${el.id}] ${roleDesc}${labelPart}${valuePart}${disabledPart}${optPart}`)
    }
  }
  lines.push('')
  lines.push('Visible text:')
  lines.push(snapshot.text || '(empty page)')
  return lines.join('\n')
}

function parseDevToolsWsUrl(stderrChunk: string): string | null {
  const match = stderrChunk.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[^\s]+)/i)
  return match ? match[1] : null
}

function mapKeyDefinition(key: string): { key: string; code: string; keyCode: number; text?: string } {
  switch (key) {
    case 'Enter':
    case 'Return':
      return { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' }
    case 'Backspace':
      return { key: 'Backspace', code: 'Backspace', keyCode: 8 }
    case 'Tab':
      return { key: 'Tab', code: 'Tab', keyCode: 9 }
    case 'Escape':
      return { key: 'Escape', code: 'Escape', keyCode: 27 }
    case 'ArrowUp':
      return { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 }
    case 'ArrowDown':
      return { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 }
    case 'ArrowLeft':
      return { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 }
    case 'ArrowRight':
      return { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 }
    case 'Delete':
      return { key: 'Delete', code: 'Delete', keyCode: 46 }
    case 'Home':
      return { key: 'Home', code: 'Home', keyCode: 36 }
    case 'End':
      return { key: 'End', code: 'End', keyCode: 35 }
    case 'PageUp':
      return { key: 'PageUp', code: 'PageUp', keyCode: 33 }
    case 'PageDown':
      return { key: 'PageDown', code: 'PageDown', keyCode: 34 }
    case ' ':
    case 'Space':
      return { key: ' ', code: 'Space', keyCode: 32, text: ' ' }
    default: {
      const ch = key.length === 1 ? key : ''
      return {
        key,
        code: ch ? `Key${ch.toUpperCase()}` : key,
        keyCode: ch ? ch.toUpperCase().charCodeAt(0) : 0,
        ...(ch ? { text: ch } : {}),
      }
    }
  }
}

/**
 * Build hardened Chromium headless launch arguments routing ALL network
 * traffic (including `localhost` / `127.0.0.1` via `<-loopback>`) through the
 * hub's single-DNS IP-pinning egress proxy and disabling UDP/QUIC bypasses.
 */
export function buildChromiumLaunchArgs(input: {
  userDataDir: string
  viewport: BrowserViewport
  proxyUrl?: string
  platform?: NodeJS.Platform
  uid?: number
}): string[] {
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${input.userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-sync',
    '--disable-extensions',
    '--disable-default-apps',
    '--disable-component-update',
    '--disable-background-networking',
    '--disable-features=Translate,MediaRouter',
    '--disable-quic',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--mute-audio',
    `--window-size=${input.viewport.width},${input.viewport.height}`,
  ]
  if (input.proxyUrl) {
    args.push(
      `--proxy-server=${input.proxyUrl}`,
      '--proxy-bypass-list=<-loopback>',
      '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
    )
  }
  args.push('about:blank')

  const platform = input.platform ?? process.platform
  const uid =
    input.uid ??
    (platform === 'linux' && typeof process.getuid === 'function' ? process.getuid() : undefined)
  if (platform === 'linux' && uid === 0) {
    args.unshift('--no-sandbox', '--disable-setuid-sandbox')
  }
  return args
}

export class CdpBrowserDriver implements AgentBrowserDriver {
  readonly viewport: BrowserViewport
  private readonly child: ChildProcess | null
  private readonly userDataDir: string | null
  private readonly egressProxy: AgentBrowserEgressProxy | null
  private readonly ws: WebSocket
  private readonly callbacks: AgentBrowserDriverCallbacks
  private readonly options: CdpBrowserDriverOptions
  private readonly pending = new Map<number, PendingCdpCommand>()
  private readonly consoleLogs: BrowserConsoleEntry[] = []
  private readonly lastElements = new Map<string, BrowserPageElement>()
  private nextId = 1
  private sessionId = ''
  private closed = false
  private navState: BrowserNavigationState = {
    url: 'about:blank',
    title: '',
    canGoBack: false,
    canGoForward: false,
  }

  private constructor(
    child: ChildProcess | null,
    userDataDir: string | null,
    egressProxy: AgentBrowserEgressProxy | null,
    ws: WebSocket,
    viewport: BrowserViewport,
    callbacks: AgentBrowserDriverCallbacks,
    options: CdpBrowserDriverOptions = {},
  ) {
    this.child = child
    this.userDataDir = userDataDir
    this.egressProxy = egressProxy
    this.ws = ws
    this.viewport = viewport
    this.callbacks = callbacks
    this.options = options
    this.bindSocket()
  }

  /**
   * Connect to an already-running CDP browser WebSocket endpoint, arming
   * `Fetch.enable` and `Target.setAutoAttach` before returning.
   */
  static async connect(
    wsUrl: string,
    viewport: BrowserViewport,
    callbacks: AgentBrowserDriverCallbacks,
    options: CdpBrowserDriverOptions = {},
  ): Promise<CdpBrowserDriver> {
    const ws = await new Promise<WebSocket>((resolveWs, rejectWs) => {
      const socket = new WebSocket(wsUrl)
      const timer = setTimeout(() => {
        socket.terminate()
        rejectWs(new Error('Timed out connecting to Chromium DevTools WebSocket.'))
      }, 10_000)
      socket.once('open', () => {
        clearTimeout(timer)
        resolveWs(socket)
      })
      socket.once('error', (err) => {
        clearTimeout(timer)
        rejectWs(err)
      })
    })

    const driver = new CdpBrowserDriver(null, null, null, ws, viewport, callbacks, options)
    try {
      await driver.initializeTarget()
    } catch (err) {
      await driver.close()
      throw err
    }
    return driver
  }

  static async launch(
    executablePath: string,
    viewport: BrowserViewport,
    callbacks: AgentBrowserDriverCallbacks,
    options: CdpBrowserDriverOptions = {},
  ): Promise<CdpBrowserDriver> {
    const userDataDir = await mkdtemp(join(tmpdir(), 'morehelm-agent-browser-'))
    let egressProxy: AgentBrowserEgressProxy
    try {
      egressProxy = await startAgentBrowserEgressProxy({
        allowLocalhostPreview: options.allowLocalhostPreview,
        lookup: options.lookup,
        onBlocked: (target) => callbacks.onBlockedNavigation?.(target),
      })
    } catch (err) {
      await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined)
      throw err
    }

    const args = buildChromiumLaunchArgs({
      userDataDir,
      viewport,
      proxyUrl: egressProxy.proxyUrl,
    })

    let child: ChildProcess
    try {
      child = spawn(executablePath, args, {
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      })
    } catch (err) {
      await egressProxy.close().catch(() => undefined)
      await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined)
      throw err
    }

    let wsUrl: string
    try {
      wsUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
        let stderrBuf = ''
        const timer = setTimeout(() => {
          rejectUrl(new Error('Timed out waiting for local Chromium DevTools port.'))
        }, CHROME_LAUNCH_TIMEOUT_MS)

        const finish = (err: Error | null, url?: string) => {
          clearTimeout(timer)
          child.stderr?.removeAllListeners('data')
          child.removeListener('exit', onExit)
          child.removeListener('error', onError)
          if (err || !url) rejectUrl(err ?? new Error('Chromium exited before DevTools started.'))
          else resolveUrl(url)
        }

        const onExit = (code: number | null) => {
          finish(new Error(`Browser exited immediately (code ${code ?? 'unknown'}).`))
        }
        const onError = (err: Error) => {
          finish(err)
        }

        child.once('exit', onExit)
        child.once('error', onError)
        child.stderr?.on('data', (chunk: Buffer) => {
          stderrBuf += chunk.toString('utf8')
          if (stderrBuf.length > 32_768) stderrBuf = stderrBuf.slice(-16_384)
          const found = parseDevToolsWsUrl(stderrBuf)
          if (found) finish(null, found)
        })
      })
    } catch (err) {
      try {
        child.kill('SIGTERM')
      } catch {
        /* ignore */
      }
      await egressProxy.close().catch(() => undefined)
      await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined)
      throw err
    }

    let ws: WebSocket
    try {
      ws = await new Promise<WebSocket>((resolveWs, rejectWs) => {
        const socket = new WebSocket(wsUrl)
        const timer = setTimeout(() => {
          socket.terminate()
          rejectWs(new Error('Timed out connecting to Chromium DevTools WebSocket.'))
        }, 10_000)
        socket.once('open', () => {
          clearTimeout(timer)
          resolveWs(socket)
        })
        socket.once('error', (err) => {
          clearTimeout(timer)
          rejectWs(err)
        })
      })
    } catch (err) {
      try {
        child.kill('SIGTERM')
      } catch {
        /* ignore */
      }
      await egressProxy.close().catch(() => undefined)
      await rm(userDataDir, { recursive: true, force: true }).catch(() => undefined)
      throw err
    }

    const driver = new CdpBrowserDriver(
      child,
      userDataDir,
      egressProxy,
      ws,
      viewport,
      callbacks,
      options,
    )
    try {
      await driver.initializeTarget()
    } catch (err) {
      await driver.close()
      throw err
    }
    return driver
  }

  private bindSocket(): void {
    this.ws.on('message', (raw) => {
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
      } catch {
        return
      }
      if (typeof msg.id === 'number') {
        const pending = this.pending.get(msg.id)
        if (!pending) return
        this.pending.delete(msg.id)
        clearTimeout(pending.timer)
        if (msg.error && typeof msg.error === 'object') {
          const message = String((msg.error as { message?: unknown }).message ?? 'CDP error')
          pending.reject(new Error(message))
        } else {
          pending.resolve((msg.result as Record<string, unknown>) ?? {})
        }
        return
      }
      const method = typeof msg.method === 'string' ? msg.method : ''
      const params = (msg.params as Record<string, unknown>) ?? {}
      const eventSessionId = typeof msg.sessionId === 'string' ? msg.sessionId : this.sessionId
      this.handleEvent(method, params, eventSessionId)
    })

    this.ws.on('close', () => {
      this.rejectAllPending('CDP WebSocket closed')
      if (!this.closed) {
        this.closed = true
        this.callbacks.onClosed('browser disconnected')
      }
    })

    this.child?.on('exit', () => {
      if (!this.closed) {
        this.closed = true
        this.callbacks.onClosed('browser process exited')
      }
    })
  }

  private rejectAllPending(reason: string): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(new Error(reason))
    }
    this.pending.clear()
  }

  private sendRaw(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<Record<string, unknown>> {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Browser session is closed.'))
    }
    const id = this.nextId++
    const payload: Record<string, unknown> = { id, method, params }
    if (sessionId) payload.sessionId = sessionId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP command timed out: ${method}`))
      }, CDP_COMMAND_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, timer })
      this.ws.send(JSON.stringify(payload), (err) => {
        if (err) {
          this.pending.delete(id)
          clearTimeout(timer)
          reject(err)
        }
      })
    })
  }

  private send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.sendRaw(method, params, this.sessionId)
  }

  private async initializeTarget(): Promise<void> {
    // Chrome 159 `--headless=new` rejects `width`/`height` on `Target.createTarget`
    // without `newWindow`; viewport dimensions are applied via
    // `Emulation.setDeviceMetricsOverride` below.
    const created = await this.sendRaw('Target.createTarget', {
      url: 'about:blank',
    })
    const targetId = String(created.targetId ?? '')
    if (!targetId) throw new Error('Failed to create browser page target.')
    const attached = await this.sendRaw('Target.attachToTarget', {
      targetId,
      flatten: true,
    })
    this.sessionId = String(attached.sessionId ?? '')
    if (!this.sessionId) throw new Error('Failed to attach to browser page target.')

    await this.send('Page.enable')
    await this.send('Runtime.enable')
    await this.send('Log.enable')
    // Arm pre-dispatch network interception BEFORE any navigation or page code
    // runs so redirects, iframes, XHR/fetch, and subresources cannot reach
    // IMDS, loopback, private LANs, or disallowed schemes.
    await this.send('Fetch.enable', {
      patterns: [{ urlPattern: '*', requestStage: 'Request' }],
    })
    await this.sendRaw('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    })
    await this.send('Target.setAutoAttach', {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    }).catch(() => undefined)
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: this.viewport.width,
      height: this.viewport.height,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await this.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 70,
      maxWidth: this.viewport.width,
      maxHeight: this.viewport.height,
      everyNthFrame: 1,
    })
  }

  private async attachChildTarget(
    childSessionId: string,
    targetType: string,
    waitingForDebugger: boolean,
  ): Promise<void> {
    try {
      if (CDP_CHILD_FETCH_TARGET_TYPES.has(targetType)) {
        await this.sendRaw(
          'Fetch.enable',
          { patterns: [{ urlPattern: '*', requestStage: 'Request' }] },
          childSessionId,
        ).catch(() => undefined)
        if (targetType === 'page' || targetType === 'iframe') {
          await this.sendRaw(
            'Target.setAutoAttach',
            { autoAttach: true, waitForDebuggerOnStart: true, flatten: true },
            childSessionId,
          ).catch(() => undefined)
        }
      }
    } finally {
      if (waitingForDebugger && !this.closed) {
        await this.sendRaw('Runtime.runIfWaitingForDebugger', {}, childSessionId).catch(
          () => undefined,
        )
      }
    }
  }

  private async handlePausedRequest(
    requestId: string,
    url: string,
    resourceType: string,
    targetSessionId: string,
  ): Promise<void> {
    let allowed = false
    try {
      const verdict = await evaluateBrowserFetchRequest(url, resourceType, this.options)
      allowed = verdict.allowed
    } catch {
      allowed = false
    }
    if (this.closed) return
    if (allowed) {
      await this.sendRaw('Fetch.continueRequest', { requestId }, targetSessionId).catch(
        () => undefined,
      )
      return
    }
    try {
      this.callbacks.onBlockedNavigation?.(url)
    } catch {
      /* ignore callback errors */
    }
    await this.sendRaw(
      'Fetch.failRequest',
      { requestId, errorReason: 'BlockedByClient' },
      targetSessionId,
    ).catch(() => undefined)
  }

  private pushConsole(level: BrowserConsoleEntry['level'], text: string): void {
    const cleaned = text.replace(/\s+/g, ' ').trim().slice(0, MAX_CONSOLE_TEXT_CHARS)
    if (!cleaned) return
    this.consoleLogs.push({ level, text: cleaned, timestamp: Date.now() })
    if (this.consoleLogs.length > MAX_CONSOLE_ENTRIES) {
      this.consoleLogs.splice(0, this.consoleLogs.length - MAX_CONSOLE_ENTRIES)
    }
  }

  private handleEvent(
    method: string,
    params: Record<string, unknown>,
    eventSessionId: string,
  ): void {
    if (method === 'Target.attachedToTarget') {
      const childSessionId = typeof params.sessionId === 'string' ? params.sessionId : ''
      const waitingForDebugger = Boolean(params.waitingForDebugger)
      const targetInfo = (params.targetInfo as Record<string, unknown>) ?? {}
      const targetType = typeof targetInfo.type === 'string' ? targetInfo.type : ''
      if (childSessionId && childSessionId !== this.sessionId) {
        void this.attachChildTarget(childSessionId, targetType, waitingForDebugger)
      }
      return
    }

    if (method === 'Fetch.requestPaused') {
      const requestId = typeof params.requestId === 'string' ? params.requestId : ''
      const req = (params.request as Record<string, unknown>) ?? {}
      const url = typeof req.url === 'string' ? req.url : ''
      const resourceType = typeof params.resourceType === 'string' ? params.resourceType : ''
      if (requestId) {
        void this.handlePausedRequest(requestId, url, resourceType, eventSessionId)
      }
      return
    }

    if (method === 'Page.screencastFrame') {
      const data = typeof params.data === 'string' ? params.data : ''
      const sid = typeof params.sessionId === 'number' ? params.sessionId : undefined
      const meta = (params.metadata as Record<string, unknown>) ?? {}
      if (sid !== undefined) {
        void this.send('Page.screencastFrameAck', { sessionId: sid }).catch(() => undefined)
      }
      if (data) {
        this.callbacks.onFrame({
          dataBase64: data,
          width: Number(meta.deviceWidth ?? this.viewport.width) || this.viewport.width,
          height: Number(meta.deviceHeight ?? this.viewport.height) || this.viewport.height,
          timestamp: Date.now(),
        })
      }
      return
    }

    if (method === 'Page.frameNavigated') {
      const frame = (params.frame as Record<string, unknown>) ?? {}
      const frameUrl = typeof frame.url === 'string' ? frame.url : ''
      if (!frame.parentId && frameUrl) {
        void this.refreshNavigationState().catch(() => undefined)
      } else if (frame.parentId && frameUrl) {
        void evaluateBrowserFetchRequest(frameUrl, 'Document', this.options)
          .then((verdict) => {
            if (!verdict.allowed && !this.closed) {
              this.callbacks.onBlockedNavigation?.(frameUrl)
            }
          })
          .catch(() => undefined)
      }
      return
    }

    if (method === 'Runtime.consoleAPICalled') {
      const rawType = String(params.type ?? 'log')
      const level: BrowserConsoleEntry['level'] =
        rawType === 'error'
          ? 'error'
          : rawType === 'warning' || rawType === 'warn'
            ? 'warn'
            : rawType === 'info'
              ? 'info'
              : 'log'
      const args = Array.isArray(params.args) ? params.args : []
      const text = args
        .map((a) => {
          const obj = (a as Record<string, unknown>) ?? {}
          if (typeof obj.value === 'string') return obj.value
          if (obj.value !== undefined) return String(obj.value)
          if (typeof obj.description === 'string') return obj.description
          return ''
        })
        .filter(Boolean)
        .join(' ')
      this.pushConsole(level, text)
      return
    }

    if (method === 'Runtime.exceptionThrown') {
      const details = (params.exceptionDetails as Record<string, unknown>) ?? {}
      const exc = (details.exception as Record<string, unknown>) ?? {}
      const text = String(exc.description ?? details.text ?? 'Uncaught exception')
      this.pushConsole('error', text)
      return
    }

    if (method === 'Log.entryAdded') {
      const entry = (params.entry as Record<string, unknown>) ?? {}
      const rawLevel = String(entry.level ?? 'info')
      const level: BrowserConsoleEntry['level'] =
        rawLevel === 'error' ? 'error' : rawLevel === 'warning' ? 'warn' : 'info'
      this.pushConsole(level, String(entry.text ?? ''))
    }
  }

  private async refreshNavigationState(): Promise<BrowserNavigationState> {
    const history = await this.send('Page.getNavigationHistory')
    const currentIndex = Number(history.currentIndex ?? 0)
    const entries = Array.isArray(history.entries) ? (history.entries as Record<string, unknown>[]) : []
    const current = entries[currentIndex]
    const next: BrowserNavigationState = {
      url: typeof current?.url === 'string' ? current.url : this.navState.url,
      title: typeof current?.title === 'string' ? current.title : this.navState.title,
      canGoBack: currentIndex > 0,
      canGoForward: currentIndex >= 0 && currentIndex < entries.length - 1,
    }
    this.navState = next
    this.callbacks.onNavigation(next)
    return next
  }

  async navigate(url: string): Promise<BrowserNavigationState> {
    await this.send('Page.navigate', { url })
    await new Promise((r) => setTimeout(r, 600))
    return this.refreshNavigationState()
  }

  async goBack(): Promise<BrowserNavigationState> {
    const history = await this.send('Page.getNavigationHistory')
    const currentIndex = Number(history.currentIndex ?? 0)
    const entries = Array.isArray(history.entries) ? (history.entries as Record<string, unknown>[]) : []
    if (currentIndex > 0 && entries[currentIndex - 1]?.id !== undefined) {
      await this.send('Page.navigateToHistoryEntry', { entryId: entries[currentIndex - 1].id })
      await new Promise((r) => setTimeout(r, 400))
    }
    return this.refreshNavigationState()
  }

  async goForward(): Promise<BrowserNavigationState> {
    const history = await this.send('Page.getNavigationHistory')
    const currentIndex = Number(history.currentIndex ?? 0)
    const entries = Array.isArray(history.entries) ? (history.entries as Record<string, unknown>[]) : []
    if (currentIndex < entries.length - 1 && entries[currentIndex + 1]?.id !== undefined) {
      await this.send('Page.navigateToHistoryEntry', { entryId: entries[currentIndex + 1].id })
      await new Promise((r) => setTimeout(r, 400))
    }
    return this.refreshNavigationState()
  }

  async reload(): Promise<BrowserNavigationState> {
    await this.send('Page.reload', { ignoreCache: false })
    await new Promise((r) => setTimeout(r, 500))
    return this.refreshNavigationState()
  }

  async readPage(): Promise<BrowserPageSnapshot> {
    const evalRes = await this.send('Runtime.evaluate', {
      expression: READ_PAGE_EVAL_SOURCE,
      returnByValue: true,
    })
    const value = ((evalRes.result as Record<string, unknown>)?.value ?? {}) as {
      url?: string
      title?: string
      text?: string
      elements?: BrowserPageElement[]
      hasCaptchaFrame?: boolean
      hasOtpInput?: boolean
    }
    const elements = Array.isArray(value.elements) ? value.elements : []
    this.lastElements.clear()
    for (const el of elements) {
      this.lastElements.set(el.id, el)
    }
    const url = typeof value.url === 'string' ? value.url : this.navState.url
    const title = typeof value.title === 'string' ? value.title : this.navState.title
    const text = typeof value.text === 'string' ? value.text : ''
    const blocker = detectHumanBlocker({
      url,
      title,
      text,
      hasCaptchaFrame: Boolean(value.hasCaptchaFrame),
      hasOtpInput: Boolean(value.hasOtpInput),
      hasPasswordInput: elements.some((el) => el.type === 'password'),
    })
    const base = { url, title, text, elements, blocker }
    return {
      ...base,
      formatted: formatPageSnapshot(base),
    }
  }

  private async resolveElementCenter(elementId: string): Promise<{ x: number; y: number; element?: BrowserPageElement }> {
    const cached = this.lastElements.get(elementId)
    const evalRes = await this.send('Runtime.evaluate', {
      expression: `(() => {
        const el = window.__morehelmAgentRefs && window.__morehelmAgentRefs.get(${JSON.stringify(elementId)});
        if (!el || !el.isConnected) return null;
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const rect = el.getBoundingClientRect();
        return {
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          tag: el.tagName.toLowerCase(),
          type: el.tagName.toLowerCase() === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : null
        };
      })()`,
      returnByValue: true,
    })
    const live = (evalRes.result as Record<string, unknown>)?.value as
      | { x: number; y: number; tag: string; type: string | null }
      | null
      | undefined
    if (live && Number.isFinite(live.x) && Number.isFinite(live.y)) {
      const merged: BrowserPageElement = cached
        ? { ...cached, x: live.x, y: live.y, ...(live.type ? { type: live.type } : {}) }
        : {
            id: elementId,
            role: live.tag,
            tag: live.tag,
            ...(live.type ? { type: live.type } : {}),
            label: '',
            x: live.x,
            y: live.y,
          }
      return { x: live.x, y: live.y, element: merged }
    }
    if (cached) {
      return { x: cached.x, y: cached.y, element: cached }
    }
    throw new Error(`Element "${elementId}" not found — call browser_read_page first.`)
  }

  async click(input: BrowserClickInput): Promise<{ x: number; y: number; label?: string }> {
    let x = input.x
    let y = input.y
    let label: string | undefined
    if (input.elementId) {
      const resolved = await this.resolveElementCenter(input.elementId)
      x = resolved.x
      y = resolved.y
      label = resolved.element?.label
    }
    if (x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y)) {
      throw new Error('click requires either elementId or finite (x, y) coordinates.')
    }
    const button = input.button ?? 'left'
    const clickCount = input.clickCount ?? 1
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' })
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount })
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount })
    await new Promise((r) => setTimeout(r, 250))
    void this.refreshNavigationState().catch(() => undefined)
    return { x, y, ...(label ? { label } : {}) }
  }

  async type(
    input: BrowserTypeInput,
    options: { fromAgent?: boolean } = {},
  ): Promise<{ x?: number; y?: number }> {
    let coords: { x?: number; y?: number } = {}
    if (input.elementId) {
      const resolved = await this.resolveElementCenter(input.elementId)
      if (options.fromAgent && resolved.element?.type === 'password') {
        throw new Error(
          'Password fields cannot be typed by the agent — call browser_request_takeover so the user can enter credentials directly.',
        )
      }
      await this.click({ x: resolved.x, y: resolved.y })
      coords = { x: resolved.x, y: resolved.y }
    } else if (options.fromAgent) {
      const activeIsPassword = await this.send('Runtime.evaluate', {
        expression: `Boolean(document.activeElement && document.activeElement.tagName === 'INPUT' && (document.activeElement.getAttribute('type') || '').toLowerCase() === 'password')`,
        returnByValue: true,
      })
      if ((activeIsPassword.result as Record<string, unknown>)?.value === true) {
        throw new Error(
          'Password fields cannot be typed by the agent — call browser_request_takeover so the user can enter credentials directly.',
        )
      }
    }

    if (input.clear) {
      await this.send('Runtime.evaluate', {
        expression: `(() => {
          const el = document.activeElement;
          if (el && ('value' in el)) {
            el.value = '';
            el.dispatchEvent(new Event('input', { bubbles: true }));
          }
        })()`,
      })
    }

    if (input.text.length > 0) {
      await this.send('Input.insertText', { text: input.text })
    }
    if (input.submit) {
      await this.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
        text: '\r',
      })
      await this.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Enter',
        code: 'Enter',
        windowsVirtualKeyCode: 13,
      })
      await new Promise((r) => setTimeout(r, 300))
      void this.refreshNavigationState().catch(() => undefined)
    }
    return coords
  }

  async scroll(input: BrowserScrollInput): Promise<{ x: number; y: number }> {
    const x = input.x ?? Math.round(this.viewport.width / 2)
    const y = input.y ?? Math.round(this.viewport.height / 2)
    const amount = Math.max(50, Math.min(2400, Math.round(input.amount ?? 500)))
    const deltaX = input.direction === 'left' ? -amount : input.direction === 'right' ? amount : 0
    const deltaY = input.direction === 'up' ? -amount : input.direction === 'down' ? amount : 0
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX,
      deltaY,
    })
    await new Promise((r) => setTimeout(r, 150))
    return { x, y }
  }

  async select(elementId: string, value: string): Promise<{ selected: string }> {
    const evalRes = await this.send('Runtime.evaluate', {
      expression: `(() => {
        const el = window.__morehelmAgentRefs && window.__morehelmAgentRefs.get(${JSON.stringify(elementId)});
        if (!el || !el.isConnected) return { error: 'Element not found — call browser_read_page first.' };
        const wanted = ${JSON.stringify(value)};
        const wantedNorm = wanted.trim().toLowerCase();
        if (el.tagName.toLowerCase() === 'select') {
          const opt = Array.from(el.options).find(
            (o) => o.value === wanted || o.value.trim().toLowerCase() === wantedNorm || (o.textContent || '').trim().toLowerCase() === wantedNorm
          );
          if (!opt) return { error: 'Option not found in select element.' };
          el.value = opt.value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { selected: opt.textContent ? opt.textContent.trim() : opt.value };
        }
        return { error: 'Target element is not a <select> control.' };
      })()`,
      returnByValue: true,
    })
    const result = ((evalRes.result as Record<string, unknown>)?.value ?? {}) as {
      selected?: string
      error?: string
    }
    if (result.error) throw new Error(result.error)
    return { selected: result.selected ?? value }
  }

  getConsoleLogs(): BrowserConsoleEntry[] {
    return this.consoleLogs.slice()
  }

  async captureScreenshot(): Promise<{
    dataBase64: string
    mimeType: 'image/jpeg'
    width: number
    height: number
  }> {
    const res = await this.send('Page.captureScreenshot', {
      format: 'jpeg',
      quality: 75,
    })
    const dataBase64 = typeof res.data === 'string' ? res.data : ''
    if (!dataBase64) throw new Error('Failed to capture browser viewport screenshot.')
    return {
      dataBase64,
      mimeType: 'image/jpeg',
      width: this.viewport.width,
      height: this.viewport.height,
    }
  }

  async dispatchHumanInput(input: HumanBrowserInput): Promise<void> {
    if (input.kind === 'mouse') {
      const button = input.button ?? 'left'
      if (input.action === 'move') {
        await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: input.x, y: input.y, button: 'none' })
      } else if (input.action === 'down') {
        await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: input.x, y: input.y, button, clickCount: 1 })
      } else if (input.action === 'up') {
        await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: input.x, y: input.y, button, clickCount: 1 })
      } else {
        const clickCount = input.action === 'dblclick' ? 2 : 1
        await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: input.x, y: input.y, button: 'none' })
        await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: input.x, y: input.y, button, clickCount })
        await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: input.x, y: input.y, button, clickCount })
      }
      return
    }
    if (input.kind === 'wheel') {
      await this.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: input.x,
        y: input.y,
        deltaX: input.deltaX,
        deltaY: input.deltaY,
      })
      return
    }
    if (input.kind === 'text') {
      if (input.text.length > 0) {
        await this.send('Input.insertText', { text: input.text })
      }
      return
    }
    const def = mapKeyDefinition(input.key)
    const modifiers = input.modifiers ?? 0
    const code = input.code ?? def.code
    const text = input.text ?? def.text
    if (input.action === 'down' || input.action === 'press') {
      await this.send('Input.dispatchKeyEvent', {
        type: text ? 'keyDown' : 'rawKeyDown',
        key: def.key,
        code,
        modifiers,
        windowsVirtualKeyCode: def.keyCode,
        ...(text ? { text, unmodifiedText: text } : {}),
      })
    }
    if (input.action === 'up' || input.action === 'press') {
      await this.send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: def.key,
        code,
        modifiers,
        windowsVirtualKeyCode: def.keyCode,
      })
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      await this.egressProxy?.close().catch(() => undefined)
      if (this.userDataDir) {
        await rm(this.userDataDir, { recursive: true, force: true }).catch(() => undefined)
      }
      return
    }
    this.closed = true
    this.rejectAllPending('Browser session closed')
    try {
      this.ws.close()
    } catch {
      /* ignore */
    }
    const child = this.child
    if (child) {
      try {
        if (!child.killed && child.exitCode === null) {
          child.kill('SIGTERM')
          const killTimer = setTimeout(() => {
            try {
              if (child.exitCode === null) child.kill('SIGKILL')
            } catch {
              /* ignore */
            }
          }, 2_000)
          killTimer.unref()
        }
      } catch {
        /* ignore */
      }
    }
    await this.egressProxy?.close().catch(() => undefined)
    if (this.userDataDir) {
      await rm(this.userDataDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
