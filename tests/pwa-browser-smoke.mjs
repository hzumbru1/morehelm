#!/usr/bin/env node
/**
 * Real-browser production PWA/offline verification for Overseeker.
 *
 * Prerequisite: npm run build
 * Usage:       node tests/pwa-browser-smoke.mjs
 *
 * Boots a throwaway production server (ephemeral loopback port, :memory: DB),
 * registers a user through the HTTP API, and drives macOS Chrome --headless=new
 * directly over CDP using the repo's `ws` dependency. No app files are changed.
 * Chrome's HTTP cache is disabled and cleared before the offline phase. CDP
 * response metadata, CacheStorage contents/digests, and the rendered React DOM
 * together prove that the shell and hashed JS/CSS come from the service worker.
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WEB_DIST = join(REPO_ROOT, 'apps/web/dist')
const SERVER_ENTRY = join(REPO_ROOT, 'apps/server/src/index.ts')
const TSX_BIN = join(REPO_ROOT, 'node_modules/.bin/tsx')
const CHROME_BIN =
  process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

const USER = {
  email: 'pwa-browser@example.com',
  password: 'pwa-browser-password-123',
  name: 'PWA Browser Proof',
}
const API_PATHS = ['/api', '/api/auth/me']
const API_CANARY_CACHE = 'pwa-browser-smoke-api-canary'
const CDP_TIMEOUT_MS = 10_000
const PAGE_TIMEOUT_MS = 20_000
const API_TIMEOUT_MS = 10_000
const OVERALL_TIMEOUT_MS = 180_000

let tempRoot
let server
let chrome
let cdp
let page
let cleanupPromise
let overallTimer

const delay = (ms) => new Promise((done) => setTimeout(done, ms))
const exited = (child) => !child || child.exitCode !== null || child.signalCode !== null

function pass(label, detail = '') {
  console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`)
}

async function withTimeout(promise, ms, label) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timeout after ${ms}ms: ${label}`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function freePort() {
  return withTimeout(
    new Promise((done, fail) => {
      const socket = createServer()
      socket.unref()
      socket.once('error', fail)
      socket.listen(0, '127.0.0.1', () => {
        const address = socket.address()
        assert.ok(address && typeof address === 'object')
        socket.close((error) => (error ? fail(error) : done(address.port)))
      })
    }),
    5_000,
    'reserve ephemeral port',
  )
}

async function fetchWithTimeout(url, options = {}, timeoutMs = API_TIMEOUT_MS) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) })
}

/* ------------------------------------------------------------------------- */
/* Production build manifest                                                 */
/* ------------------------------------------------------------------------- */

async function readBuild() {
  const indexPath = join(WEB_DIST, 'index.html')
  const swPath = join(WEB_DIST, 'sw.js')
  assert.ok(existsSync(indexPath), `missing ${indexPath}; run npm run build first`)
  assert.ok(existsSync(swPath), `missing ${swPath}; run npm run build first`)
  const [html, worker] = await Promise.all([
    readFile(indexPath, 'utf8'),
    readFile(swPath, 'utf8'),
  ])
  assert.ok(!worker.includes('__OVERSEEKER_'), 'dist/sw.js must be stamped by the production build')

  const versionMatch = /const VERSION = ("(?:[^"\\]|\\.)*")/.exec(worker)
  const coreMatch = /const CORE_ASSETS = (\[[\s\S]*?\])/.exec(worker)
  assert.ok(versionMatch && coreMatch, 'stamped sw.js must expose VERSION and CORE_ASSETS')
  const version = JSON.parse(versionMatch[1])
  const coreAssets = JSON.parse(coreMatch[1])
  assert.match(version, /^overseeker-.+/)
  assert.ok(Array.isArray(coreAssets) && coreAssets.length >= 5)

  const hashedAssets = []
  for (const tag of html.match(/<(?:script|link)\b[^>]*>/g) ?? []) {
    let asset
    if (/^<script\b/i.test(tag) && /\btype="module"/i.test(tag)) {
      asset = /\bsrc="([^"]+)"/i.exec(tag)?.[1]
    } else if (/^<link\b/i.test(tag) && /\brel="(?:stylesheet|modulepreload)"/i.test(tag)) {
      asset = /\bhref="([^"]+)"/i.exec(tag)?.[1]
    }
    if (asset && /^\/assets\/.+-[A-Za-z0-9_-]{8,}\.(?:js|css)$/.test(asset)) {
      hashedAssets.push(asset)
    }
  }
  const uniqueHashed = [...new Set(hashedAssets)]
  assert.ok(uniqueHashed.some((path) => path.endsWith('.js')), 'index.html needs a hashed JS entry')
  assert.ok(uniqueHashed.some((path) => path.endsWith('.css')), 'index.html needs a hashed CSS entry')
  for (const required of ['/', '/index.html', '/offline.html', ...uniqueHashed]) {
    assert.ok(coreAssets.includes(required), `${required} must be in the worker's core precache`)
  }

  const hashes = {}
  for (const asset of coreAssets) {
    const pathname = asset === '/' ? '/index.html' : asset
    const filePath = resolve(WEB_DIST, `.${pathname}`)
    assert.ok(
      filePath === WEB_DIST || filePath.startsWith(`${WEB_DIST}${sep}`),
      `unsafe core asset path: ${asset}`,
    )
    hashes[asset] = createHash('sha256').update(await readFile(filePath)).digest('hex')
  }
  return { version, shellCache: `${version}-shell`, coreAssets, hashedAssets: uniqueHashed, hashes }
}

/* ------------------------------------------------------------------------- */
/* Temporary production server and API fixture                               */
/* ------------------------------------------------------------------------- */

async function startServer() {
  const port = await freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const child = spawn(TSX_BIN, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      PUBLIC_URL: baseUrl,
      DATABASE_URL: ':memory:',
      WEB_DIST,
      COOKIE_SECURE: '',
      ALLOW_REGISTRATION: '',
      OVERSEEKER_SETUP_TOKEN: '',
      NODE_ENV: 'production',
      INSTANCE_SECRET_KEY: '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
      LOG_LEVEL: 'warn',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  const appendLog = (chunk) => {
    log = `${log}${chunk.toString()}`.slice(-32_000)
  }
  child.stdout.on('data', appendLog)
  child.stderr.on('data', appendLog)
  child.on('error', appendLog)

  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    if (exited(child)) {
      throw new Error(`production server exited early (${child.exitCode ?? child.signalCode}):\n${log}`)
    }
    try {
      const response = await fetchWithTimeout(`${baseUrl}/api/health`, {}, 1_000)
      if (response.ok) {
        const body = await response.json()
        assert.equal(body.ok, true)
        return { baseUrl, child, getLog: () => log }
      }
    } catch {
      // The listener/database may not be ready yet.
    }
    await delay(150)
  }
  throw new Error(`production server did not start within 60s:\n${log}`)
}

function sessionToken(setCookies) {
  for (const header of setCookies) {
    const match = /^wb_session=([^;]+)/.exec(header)
    if (match) return match[1]
  }
  throw new Error(`registration did not set wb_session: ${JSON.stringify(setCookies)}`)
}

async function registerUser(baseUrl) {
  const response = await fetchWithTimeout(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(USER),
  })
  const text = await response.text()
  assert.equal(response.status, 200, `registration failed: ${response.status} ${text}`)
  const body = JSON.parse(text)
  assert.equal(body.user?.email, USER.email)
  assert.equal(body.role, 'owner')
  const cookies =
    typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean)
  return sessionToken(cookies)
}

/* ------------------------------------------------------------------------- */
/* Minimal, bounded CDP client                                               */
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

  async connect() {
    await withTimeout(
      new Promise((done, fail) => {
        const ws = new WebSocket(this.url, { perMessageDeflate: false })
        this.ws = ws
        ws.once('open', done)
        ws.once('error', fail)
        ws.on('message', (data) => this.handleMessage(data))
        ws.on('close', () => this.handleClose())
      }),
      CDP_TIMEOUT_MS,
      'connect to Chrome DevTools',
    )
  }

  handleClose() {
    this.closed = true
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error(`CDP closed while waiting for ${entry.method}`))
    }
    this.pending.clear()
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
      clearTimeout(entry.timer)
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
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP is not open (${method})`))
    }
    const id = this.nextId++
    return new Promise((done, fail) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        fail(new Error(`CDP timeout after ${CDP_TIMEOUT_MS}ms: ${method}`))
      }, CDP_TIMEOUT_MS)
      this.pending.set(id, {
        method,
        timer,
        resolve: done,
        reject: fail,
      })
      const payload = { id, method, params }
      if (sessionId) payload.sessionId = sessionId
      this.ws.send(JSON.stringify(payload), (error) => {
        if (!error) return
        clearTimeout(timer)
        this.pending.delete(id)
        fail(error)
      })
    })
  }

  close() {
    this.closed = true
    try {
      this.ws?.terminate()
    } catch {
      // Already closed.
    }
    this.handleClose()
  }
}

class Page {
  constructor(client, sessionId) {
    this.client = client
    this.sessionId = sessionId
    this.capture = null
    this.exceptions = []
  }

  send(method, params = {}) {
    return this.client.send(method, params, this.sessionId)
  }

  startCapture(label) {
    this.capture = { label, requests: new Map(), responses: [], failures: [] }
    return this.capture
  }

  handleEvent(message) {
    if (message.sessionId !== this.sessionId) return
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails
      this.exceptions.push(details.exception?.description || details.text || 'unknown exception')
      return
    }
    if (!this.capture) return
    if (message.method === 'Network.requestWillBeSent') {
      this.capture.requests.set(message.params.requestId, message.params.request.url)
    } else if (message.method === 'Network.responseReceived') {
      const response = message.params.response
      this.capture.responses.push({
        requestId: message.params.requestId,
        loaderId: message.params.loaderId,
        type: message.params.type,
        url: response.url,
        status: response.status,
        mimeType: response.mimeType,
        fromServiceWorker: response.fromServiceWorker === true,
        fromDiskCache: response.fromDiskCache === true,
        fromPrefetchCache: response.fromPrefetchCache === true,
      })
    } else if (message.method === 'Network.loadingFailed') {
      this.capture.failures.push({
        requestId: message.params.requestId,
        type: message.params.type,
        url: this.capture.requests.get(message.params.requestId) || '',
        errorText: message.params.errorText,
        canceled: message.params.canceled === true,
      })
    }
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
      timeout: CDP_TIMEOUT_MS,
    })
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ||
          result.exceptionDetails.text ||
          'page evaluation failed',
      )
    }
    return result.result.value
  }

  async waitForValue(expression, predicate, label, timeoutMs = PAGE_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs
    let lastValue
    let lastError
    while (Date.now() < deadline) {
      try {
        lastValue = await this.evaluate(expression)
        if (predicate(lastValue)) return lastValue
        lastError = undefined
      } catch (error) {
        lastError = error
      }
      await delay(100)
    }
    const detail = lastError
      ? `last error: ${lastError.message}`
      : `last value: ${JSON.stringify(lastValue)}`
    throw new Error(`timed out waiting for ${label}; ${detail}`)
  }

  async waitFor(expression, label, timeoutMs = PAGE_TIMEOUT_MS) {
    return this.waitForValue(expression, Boolean, label, timeoutMs)
  }

  async navigate(url) {
    const marker = randomUUID()
    await this.evaluate(`window.__overseekerPwaNavigation = ${JSON.stringify(marker)}`)
    const result = await this.send('Page.navigate', { url })
    assert.ok(!result.errorText, `navigation to ${url}: ${result.errorText || 'failed'}`)
    await this.waitFor(
      `window.__overseekerPwaNavigation !== ${JSON.stringify(marker)} && location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`,
      `navigation to ${url}`,
    )
  }

  async reload() {
    const marker = randomUUID()
    const url = await this.evaluate('location.href')
    await this.evaluate(`window.__overseekerPwaNavigation = ${JSON.stringify(marker)}`)
    await this.send('Page.reload', { ignoreCache: true })
    await this.waitFor(
      `window.__overseekerPwaNavigation !== ${JSON.stringify(marker)} && location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`,
      `reload of ${url}`,
    )
  }
}

/* ------------------------------------------------------------------------- */
/* Chrome startup and page probes                                            */
/* ------------------------------------------------------------------------- */

async function startChrome() {
  assert.ok(existsSync(CHROME_BIN), `macOS Chrome not found at ${CHROME_BIN}; set CHROME_BIN`)
  const port = await freePort()
  const profile = join(tempRoot, 'chrome-profile')
  const child = spawn(
    CHROME_BIN,
    [
      '--headless=new',
      `--remote-debugging-address=127.0.0.1`,
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions',
      '--mute-audio',
      '--window-size=1280,900',
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let log = ''
  const appendLog = (chunk) => {
    log = `${log}${chunk.toString()}`.slice(-16_000)
  }
  child.stdout.on('data', appendLog)
  child.stderr.on('data', appendLog)
  child.on('error', appendLog)

  let wsUrl
  let browserVersion
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    if (exited(child)) {
      throw new Error(`Chrome exited early (${child.exitCode ?? child.signalCode}):\n${log}`)
    }
    try {
      const response = await fetchWithTimeout(`http://127.0.0.1:${port}/json/version`, {}, 750)
      if (response.ok) {
        const version = await response.json()
        wsUrl = version.webSocketDebuggerUrl
        browserVersion = version.Browser
        break
      }
    } catch {
      // DevTools is not listening yet.
    }
    await delay(120)
  }
  assert.ok(wsUrl, `Chrome DevTools did not start within 30s:\n${log}`)

  const client = new CdpClient(wsUrl)
  await client.connect()
  const { targetId } = await client.send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true })
  const attached = new Page(client, sessionId)
  client.onEvent((message) => attached.handleEvent(message))
  await attached.send('Page.enable')
  await attached.send('Runtime.enable')
  await attached.send('Network.enable')
  await attached.send('Network.setBypassServiceWorker', { bypass: false })
  await attached.send('Network.setCacheDisabled', { cacheDisabled: true })
  await attached.send('Network.emulateNetworkConditions', {
    offline: false,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
  await attached.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })
  return { child, client, page: attached, browserVersion, getLog: () => log }
}

function cacheInspectionExpression(build) {
  const config = JSON.stringify({
    shellCache: build.shellCache,
    coreAssets: build.coreAssets,
    hashes: build.hashes,
  })
  return `(async () => {
    const expected = ${config};
    const cacheNames = await caches.keys();
    if (!cacheNames.includes(expected.shellCache)) {
      return { complete: false, cacheNames, reason: 'shell cache missing', entries: [] };
    }
    const cache = await caches.open(expected.shellCache);
    const entries = [];
    for (const path of expected.coreAssets) {
      const response = await cache.match(path);
      if (!response) {
        entries.push({ path, missing: true, matchesBuild: false });
        continue;
      }
      const bytes = await response.arrayBuffer();
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const sha256 = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
      entries.push({
        path,
        status: response.status,
        contentType: response.headers.get('content-type') || '',
        responseType: response.type,
        bytes: bytes.byteLength,
        sha256,
        matchesBuild: response.ok && sha256 === expected.hashes[path],
      });
    }
    return {
      complete: entries.length === expected.coreAssets.length && entries.every((entry) => entry.matchesBuild),
      cacheNames,
      entries,
    };
  })()`
}

async function inspectAndCheckCache(build, label) {
  const proof = await page.waitForValue(
    cacheInspectionExpression(build),
    (value) => value?.complete === true,
    `${label}: active shell cache contains byte-identical core assets`,
  )
  for (const asset of build.hashedAssets) {
    const entry = proof.entries.find((candidate) => candidate.path === asset)
    assert.ok(entry?.matchesBuild, `${asset} must be cached with the exact production bytes`)
    if (asset.endsWith('.js')) assert.match(entry.contentType, /javascript|ecmascript/i)
    if (asset.endsWith('.css')) assert.match(entry.contentType, /text\/css/i)
  }
  return proof
}

async function overseekerApiCacheEntries(build) {
  return page.evaluate(`(async () => {
    const allowed = new Set(${JSON.stringify([build.shellCache, `${build.version}-runtime`])});
    const found = [];
    for (const name of await caches.keys()) {
      if (!allowed.has(name)) continue;
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        const url = new URL(request.url);
        if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
          found.push({ cache: name, url: request.url });
        }
      }
    }
    return found;
  })()`)
}

async function plantApiCanaries() {
  const result = await page.evaluate(`(async () => {
    const cache = await caches.open(${JSON.stringify(API_CANARY_CACHE)});
    for (const path of ${JSON.stringify(API_PATHS)}) {
      await cache.put(path, new Response(JSON.stringify({ cached: true, canary: path }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }));
    }
    return (await cache.keys()).map((request) => new URL(request.url).pathname).sort();
  })()`)
  assert.deepEqual(result, [...API_PATHS].sort())
}

async function browserFetch(path) {
  return page.evaluate(`(async () => {
    try {
      const response = await fetch(${JSON.stringify(path)}, {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      return { rejected: false, status: response.status, body: await response.text() };
    } catch (error) {
      return { rejected: true, name: error?.name || '', message: String(error) };
    }
  })()`)
}

function responsesFor(capture, path) {
  return capture.responses.filter((entry) => {
    try {
      const url = new URL(entry.url)
      return url.pathname === path
    } catch {
      return false
    }
  })
}

function assertNetworkOnlyApi(capture, path) {
  const responses = responsesFor(capture, path)
  assert.ok(responses.length > 0, `${path} should produce a real online HTTP response`)
  for (const response of responses) {
    assert.equal(response.fromServiceWorker, false, `${path} must bypass the service worker`)
    assert.equal(response.fromDiskCache, false, `${path} must not use the HTTP disk cache`)
    assert.equal(response.fromPrefetchCache, false, `${path} must not use a prefetch cache`)
  }
}

async function checkOnlineApiCanaries() {
  plantApiCanaries()
  const capture = page.startCapture('online API cache-canary probes')
  const root = await browserFetch('/api')
  assert.equal(root.rejected, false)
  assert.equal(root.status, 404, `/api must reach the real 404 route, not the cached canary: ${root.body}`)
  assert.ok(!root.body.includes('"cached":true'))
  assertNetworkOnlyApi(capture, '/api')

  const me = await browserFetch('/api/auth/me')
  assert.equal(me.rejected, false)
  assert.equal(me.status, 200, me.body)
  const session = JSON.parse(me.body)
  assert.equal(session.user?.email, USER.email)
  assert.notEqual(session.cached, true, '/api/auth/me must not return the planted cache response')
  assertNetworkOnlyApi(capture, '/api/auth/me')
  pass('/api and /api/auth/me ignore planted CacheStorage canaries while online')
}

async function checkOfflineApiCanaries() {
  const capture = page.startCapture('offline API cache-canary probes')
  for (const path of API_PATHS) {
    const result = await browserFetch(path)
    assert.equal(
      result.rejected,
      true,
      `${path} must fail offline instead of resolving from CacheStorage: ${JSON.stringify(result)}`,
    )
    assert.equal(result.name, 'TypeError', `${path} should reject with a network TypeError`)
    const cachedResponses = responsesFor(capture, path).filter(
      (response) => response.fromServiceWorker || response.status === 200,
    )
    assert.deepEqual(cachedResponses, [], `${path} produced a cached/successful offline response`)
  }
  pass('/api and /api/auth/me reject offline despite planted 200 CacheStorage canaries')
}

async function offlineDomState() {
  return page.evaluate(`(() => {
    const input = document.querySelector('#auth-email');
    const inputRect = input?.getBoundingClientRect();
    const root = document.querySelector('#root');
    return {
      href: location.href,
      path: location.pathname,
      title: document.title,
      online: navigator.onLine,
      controlled: Boolean(navigator.serviceWorker.controller),
      rootChildren: root?.children.length || 0,
      authCard: Boolean(document.querySelector('.auth-shell .auth-card')),
      authForm: Boolean(document.querySelector('.auth-shell form')),
      inputVisible: Boolean(inputRect && inputRect.width > 0 && inputRect.height > 0),
      offlineBanner: document.querySelector('.offline-banner')?.textContent || '',
      accent: getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),
      bodyBackground: getComputedStyle(document.body).backgroundColor,
      bodyText: document.body.textContent || '',
    };
  })()`)
}

async function checkOfflineNavigation(build, capture, expectedUrl, label) {
  // Boolean(): waitFor evaluates with returnByValue, so returning a DOM
  // element makes CDP fail serializing it on every poll.
  await page.waitFor(
    `Boolean(document.querySelector('.auth-shell .auth-card form') && document.querySelector('.offline-banner'))`,
    `${label}: React app shell and offline banner`,
  )
  const dom = await offlineDomState()
  assert.equal(dom.href, expectedUrl)
  assert.equal(dom.title, 'Overseeker')
  assert.equal(dom.online, false)
  assert.equal(dom.controlled, true)
  assert.ok(dom.rootChildren > 0, '#root must not be blank')
  assert.equal(dom.authCard, true)
  assert.equal(dom.authForm, true)
  assert.equal(dom.inputVisible, true)
  assert.match(dom.offlineBanner, /You are offline/)
  assert.equal(dom.accent, '#4f8cff', 'the production CSS custom property must be applied')
  assert.equal(dom.bodyBackground, 'rgb(15, 17, 21)', 'the production body CSS must be applied')
  assert.ok(!dom.bodyText.includes('Overseeker is offline'), 'offline.html fallback must not be rendered')
  assert.ok(!dom.bodyText.includes('Reconnect to the network and reload to continue'))

  const documentResponses = capture.responses.filter(
    (entry) => entry.type === 'Document' && entry.url === expectedUrl,
  )
  assert.equal(documentResponses.length, 1, `${label}: expected one document response`)
  const documentResponse = documentResponses[0]
  assert.equal(documentResponse.status, 200)
  assert.equal(documentResponse.fromServiceWorker, true, `${label}: shell must come from the worker`)
  assert.equal(documentResponse.fromDiskCache, false, `${label}: HTTP cache must not rescue the shell`)
  assert.equal(documentResponse.fromPrefetchCache, false)
  pass(`${label}: app shell is a 200 Service Worker response, not HTTP cache/offline fallback`)

  for (const asset of build.hashedAssets) {
    const responses = responsesFor(capture, asset).filter((entry) => entry.status === 200)
    assert.ok(responses.length > 0, `${label}: no response observed for ${asset}`)
    // `fromServiceWorker` is the discriminator: Cache Storage lives on disk,
    // so Chrome may also report `fromDiskCache: true` for a genuine worker
    // response. The network is emulated offline here, so a 200 from the
    // worker cannot be an HTTP-cache rescue either.
    const fromWorker = responses.find(
      (entry) =>
        entry.fromServiceWorker &&
        !entry.fromPrefetchCache &&
        (asset.endsWith('.js')
          ? /javascript|ecmascript/i.test(entry.mimeType)
          : /text\/css/i.test(entry.mimeType)),
    )
    assert.ok(
      fromWorker,
      `${label}: ${asset} must be served by the Service Worker, got ${JSON.stringify(responses)}`,
    )
    pass(`${label}: ${asset} is a 200 Service Worker Cache Storage response`)
  }
  pass(`${label}: hashed JS executes and hashed CSS paints a visible, non-blank React shell`)
}

async function setOffline(offline) {
  await page.send('Network.emulateNetworkConditions', {
    offline,
    latency: 0,
    downloadThroughput: -1,
    uploadThroughput: -1,
  })
  await page.waitFor(`navigator.onLine === ${offline ? 'false' : 'true'}`, `navigator.onLine=${!offline}`)
}

/* ------------------------------------------------------------------------- */
/* Lifecycle and cleanup                                                     */
/* ------------------------------------------------------------------------- */

async function waitForExit(child, ms) {
  if (exited(child)) return true
  await Promise.race([
    new Promise((done) => child.once('exit', done)),
    delay(ms),
  ])
  return exited(child)
}

async function stopChild(child, gracefulSignal, graceMs) {
  if (exited(child)) return
  child.kill(gracefulSignal)
  if (await waitForExit(child, graceMs)) return
  child.kill('SIGKILL')
  await waitForExit(child, 3_000)
}

async function cleanup() {
  if (cleanupPromise) return cleanupPromise
  cleanupPromise = (async () => {
    if (overallTimer) clearTimeout(overallTimer)
    if (page && cdp && !cdp.closed) {
      await page
        .send('Network.emulateNetworkConditions', {
          offline: false,
          latency: 0,
          downloadThroughput: -1,
          uploadThroughput: -1,
        })
        .catch(() => undefined)
    }
    if (cdp && !cdp.closed) {
      await cdp.send('Browser.close').catch(() => undefined)
    }
    cdp?.close()
    if (chrome?.child) {
      if (!(await waitForExit(chrome.child, 3_000))) {
        await stopChild(chrome.child, 'SIGTERM', 2_000)
      }
    }
    if (server?.child) await stopChild(server.child, 'SIGTERM', 5_000)
    if (tempRoot) await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
  })()
  return cleanupPromise
}

async function main() {
  console.log('Overseeker real-Chrome offline PWA smoke test')
  console.log('============================================')
  assert.ok(existsSync(TSX_BIN), `missing tsx at ${TSX_BIN}; install dependencies first`)
  const build = await readBuild()
  pass('production build is stamped and includes hashed JS/CSS in the core precache', build.version)

  tempRoot = await mkdtemp(join(tmpdir(), 'overseeker-pwa-browser-'))
  server = await startServer()
  pass('production server boots on an ephemeral loopback port with :memory: DB', server.baseUrl)
  const token = await registerUser(server.baseUrl)
  pass('user registration through the real API returns an authenticated owner session')

  chrome = await startChrome()
  cdp = chrome.client
  page = chrome.page
  pass('macOS Chrome starts with --headless=new and CDP', chrome.browserVersion)

  const cookieSet = await page.send('Network.setCookie', {
    name: 'wb_session',
    value: token,
    url: server.baseUrl,
    path: '/',
    httpOnly: true,
    secure: false,
    sameSite: 'Lax',
  })
  assert.equal(cookieSet.success, true, 'CDP must install the registered session cookie')

  page.startCapture('initial online app load')
  await page.navigate(`${server.baseUrl}/`)
  await page.waitFor(
    `document.querySelector('.topbar .who')?.textContent.includes(${JSON.stringify(USER.name)})`,
    'authenticated online React shell',
  )
  await page.waitFor(
    `document.querySelector('#workspace-sidebar') && !document.body.textContent.includes('Loading workspace')`,
    'initial online API data load',
  )
  pass('built SPA loads online and renders the registered authenticated workspace')

  const registration = await page.waitForValue(
    `(async () => {
      const registrations = await navigator.serviceWorker.getRegistrations();
      const registration = registrations.find((candidate) => candidate.scope === location.origin + '/');
      if (!registration || registration.active?.state !== 'activated' || !navigator.serviceWorker.controller) {
        return { ready: false, count: registrations.length, controller: Boolean(navigator.serviceWorker.controller) };
      }
      return {
        ready: true,
        scope: registration.scope,
        script: registration.active.scriptURL,
        state: registration.active.state,
        controller: navigator.serviceWorker.controller.scriptURL,
      };
    })()`,
    (value) => value?.ready === true,
    'service worker activated and controlling the initial page',
    30_000,
  )
  assert.equal(registration.script, `${server.baseUrl}/sw.js`)
  assert.equal(registration.controller, `${server.baseUrl}/sw.js`)
  pass('service worker is activated and controls the already-open page', registration.scope)

  const cacheProof = await inspectAndCheckCache(build, 'online install')
  pass(
    'every core response is present in Cache Storage with the exact production SHA-256',
    `${cacheProof.entries.length}/${build.coreAssets.length} entries`,
  )
  assert.deepEqual(await overseekerApiCacheEntries(build), [], 'app runtime must not cache API responses')
  pass('online auth/device/conversation API traffic leaves no /api entries in Overseeker caches')
  await checkOnlineApiCanaries()

  // Clear only Chrome's HTTP cache after precaching. Cache Storage must survive;
  // Network.setCacheDisabled remains true for every subsequent request as well.
  await page.send('Network.clearBrowserCache')
  await inspectAndCheckCache(build, 'after HTTP cache clear')
  pass('Chrome HTTP cache is disabled and explicitly cleared without losing the SW core cache')

  await setOffline(true)
  const reloadCapture = page.startCapture('offline reload')
  await page.reload()
  await checkOfflineNavigation(build, reloadCapture, `${server.baseUrl}/`, 'offline reload')
  await checkOfflineApiCanaries()

  const deepUrl = `${server.baseUrl}/pwa-offline/deep-link?proof=${randomUUID()}`
  const navigateCapture = page.startCapture('offline deep-link navigation')
  await page.navigate(deepUrl)
  await checkOfflineNavigation(build, navigateCapture, deepUrl, 'offline deep-link')

  await setOffline(false)
  const recoveryCapture = page.startCapture('online recovery')
  await page.reload()
  await page.waitFor(
    `document.querySelector('.topbar .who')?.textContent.includes(${JSON.stringify(USER.name)})`,
    'authenticated shell after network recovery',
  )
  const recovered = await offlineDomState()
  assert.equal(recovered.online, true)
  assert.equal(recovered.offlineBanner, '')
  assert.equal(recovered.path, '/pwa-offline/deep-link')
  assertNetworkOnlyApi(recoveryCapture, '/api/auth/me')
  pass('network restoration reloads the live session and removes the offline banner')

  assert.deepEqual(page.exceptions, [], `uncaught browser exceptions: ${page.exceptions.join(' | ')}`)
  pass('no uncaught renderer exceptions during online, offline, and recovery phases')

  console.log('============================================')
  console.log('PASS: real-Chrome offline PWA verification completed')
  console.log(`Core assets: ${build.coreAssets.join(', ')}`)
  console.log(`SHA-256: ${JSON.stringify(build.hashes)}`)
}

function reportFailure(error) {
  console.error(`\nFAIL: ${error?.stack || error}`)
  if (server?.getLog) {
    const log = server.getLog().trim()
    if (log) console.error(`\n--- production server log ---\n${log}\n-----------------------------`)
  }
  if (chrome?.getLog) {
    const log = chrome.getLog().trim()
    if (log) console.error(`\n--- Chrome log ---\n${log}\n------------------`)
  }
}

function installSignalHandler(signal) {
  process.once(signal, () => {
    console.error(`Received ${signal}; restoring network and cleaning temporary processes`)
    void withTimeout(cleanup(), 12_000, `${signal} cleanup`)
      .catch(() => undefined)
      .finally(() => process.exit(signal === 'SIGINT' ? 130 : 143))
  })
}

installSignalHandler('SIGINT')
installSignalHandler('SIGTERM')
overallTimer = setTimeout(() => {
  reportFailure(new Error(`overall watchdog fired after ${OVERALL_TIMEOUT_MS}ms`))
  void withTimeout(cleanup(), 12_000, 'watchdog cleanup')
    .catch(() => undefined)
    .finally(() => process.exit(1))
}, OVERALL_TIMEOUT_MS)

main()
  .catch((error) => {
    reportFailure(error)
    process.exitCode = 1
  })
  .finally(async () => {
    await withTimeout(cleanup(), 15_000, 'final cleanup')
  })
  .catch((error) => {
    reportFailure(error)
    process.exitCode = 1
  })
