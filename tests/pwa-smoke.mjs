#!/usr/bin/env node
/**
 * Deterministic, dependency-free service worker build/lifecycle smoke tests.
 * Uses a temporary Vite-like dist fixture and an in-memory CacheStorage mock;
 * no server, browser, network, or changes to the real dist directory are made.
 *
 * Usage: node tests/pwa-smoke.mjs
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'
import {
  BUILD_VERSION_PLACEHOLDER,
  CORE_ASSETS_PLACEHOLDER,
  OPTIONAL_ASSETS_PLACEHOLDER,
  stampServiceWorker,
} from '../scripts/stamp-service-worker.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TEMPLATE_PATH = join(REPO_ROOT, 'apps/web/public/sw.js')
const ORIGIN = 'https://overseeker.test'
const INITIAL_JS = '/assets/app-a1b2c3d4.js'
const INITIAL_CSS = '/assets/app-e5f6a7b8.css'
const PRELOAD_JS = '/assets/chunk-c9d0e1f2.js'

function indexHtml(js = INITIAL_JS, css = INITIAL_CSS) {
  return [
    '<!doctype html><html><head>',
    `<script type="module" crossorigin src="${js}"></script>`,
    `<link rel="stylesheet" crossorigin href="${css}">`,
    `<link rel="modulepreload" crossorigin href="${PRELOAD_JS}">`,
    '</head><body><div id="root"></div></body></html>',
  ].join('\n')
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'overseeker-pwa-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const distDir = join(root, 'dist')
  const packageJsonPath = join(root, 'package.json')
  await writeFile(packageJsonPath, JSON.stringify({ version: '1.2.3' }))
  await mkdir(join(distDir, 'assets'), { recursive: true })
  await mkdir(join(distDir, 'icons'), { recursive: true })
  await Promise.all([
    writeFile(join(distDir, 'index.html'), indexHtml()),
    writeFile(join(distDir, 'offline.html'), '<!doctype html><title>Offline</title>'),
    writeFile(join(distDir, 'manifest.webmanifest'), '{"name":"Overseeker"}'),
    writeFile(join(distDir, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>'),
    writeFile(join(distDir, 'icons/icon-192.png'), 'fake png fixture'),
    writeFile(join(distDir, INITIAL_JS), 'console.log("initial js")'),
    writeFile(join(distDir, INITIAL_CSS), 'body { color: black }'),
    writeFile(join(distDir, PRELOAD_JS), 'export const chunk = true'),
  ])
  return { root, distDir, packageJsonPath }
}

async function stampFixture(paths) {
  const result = await stampServiceWorker({ ...paths, templatePath: TEMPLATE_PATH })
  const source = await readFile(result.outputPath, 'utf8')
  return { result, source }
}

function generatedConstant(source, name) {
  const match = new RegExp(`const ${name} = (\\[[\\s\\S]*?\\]|"[^"]*")`).exec(source)
  assert.ok(match, `generated constant ${name} should be present`)
  return JSON.parse(match[1])
}

test('stamping embeds hashed JS/CSS and existing offline files deterministically', async (t) => {
  const paths = await fixture(t)
  const { result, source } = await stampFixture(paths)

  assert.deepEqual(result.coreAssets, [
    '/',
    '/index.html',
    '/offline.html',
    INITIAL_JS,
    INITIAL_CSS,
    PRELOAD_JS,
  ])
  assert.deepEqual(generatedConstant(source, 'CORE_ASSETS'), result.coreAssets)
  assert.equal(generatedConstant(source, 'VERSION'), result.version)
  assert.match(result.version, /^overseeker-1\.2\.3-[a-f0-9]{16}$/)
  assert.ok(result.optionalAssets.includes('/manifest.webmanifest'))
  assert.ok(result.optionalAssets.includes('/favicon.svg'))
  assert.ok(result.optionalAssets.includes('/icons/icon-192.png'))
  assert.ok(!result.optionalAssets.includes('/icons/icon-512.png'), 'missing icons are omitted')
  assert.ok(!source.includes('__OVERSEEKER_BUILD_VERSION__'))
  assert.ok(!source.includes('__OVERSEEKER_CORE_ASSETS__'))
  assert.ok(!source.includes('__OVERSEEKER_OPTIONAL_ASSETS__'))

  const repeated = await stampFixture(paths)
  assert.equal(repeated.source, source, 'identical inputs produce byte-identical output')

  const template = await readFile(TEMPLATE_PATH, 'utf8')
  assert.ok(template.includes(BUILD_VERSION_PLACEHOLDER))
  assert.ok(template.includes(CORE_ASSETS_PLACEHOLDER))
  assert.ok(template.includes(OPTIONAL_ASSETS_PLACEHOLDER))
})

test('cache version and precache entries change with assets and package version', async (t) => {
  const paths = await fixture(t)
  const initial = await stampFixture(paths)

  const updatedJs = '/assets/app-00112233.js'
  await writeFile(join(paths.distDir, updatedJs), 'console.log("new hashed entry")')
  await writeFile(join(paths.distDir, 'index.html'), indexHtml(updatedJs))
  const updated = await stampFixture(paths)
  assert.notEqual(updated.result.version, initial.result.version)
  assert.ok(updated.result.coreAssets.includes(updatedJs))
  assert.ok(!updated.result.coreAssets.includes(INITIAL_JS))

  // The content digest protects even builds whose filenames were not changed.
  await writeFile(join(paths.distDir, updatedJs), 'console.log("same URL, changed contents")')
  const contentChanged = await stampFixture(paths)
  assert.notEqual(contentChanged.result.version, updated.result.version)

  await writeFile(paths.packageJsonPath, JSON.stringify({ version: '1.2.4' }))
  const packageChanged = await stampFixture(paths)
  assert.notEqual(packageChanged.result.version, contentChanged.result.version)
  assert.match(packageChanged.result.version, /^overseeker-1\.2\.4-/)
})

/** Minimal service-worker harness: no browser or real cache/network involved. */
function workerHarness(source, customFetch) {
  const listeners = new Map()
  const stores = new Map()
  const failedCore = new Set()
  const failedOptional = new Set()
  let skipWaitingCalls = 0
  let claimCalls = 0
  let fetchCalls = 0

  const pathname = (request) => new URL(request.url, ORIGIN).pathname

  class FakeRequest {
    constructor(url, options = {}) {
      this.url = new URL(url, ORIGIN).href
      this.cache = options.cache
      this.method = 'GET'
      this.mode = 'same-origin'
      this.destination = ''
    }
  }

  class FakeCache {
    constructor() {
      this.entries = new Map()
      this.requiredRequests = []
      this.optionalAdds = 0
    }

    async addAll(requests) {
      this.requiredRequests.push(...requests)
      if (requests.some((request) => failedCore.has(pathname(request)))) {
        throw new Error('simulated required asset network failure')
      }
      for (const request of requests) this.entries.set(pathname(request), { request })
    }

    async add(request) {
      this.optionalAdds += 1
      if (failedOptional.has(pathname(request))) throw new Error('simulated optional failure')
      this.entries.set(pathname(request), { request })
    }

    async match(request) {
      return this.entries.get(pathname(request))
    }

    async put(request, response) {
      this.entries.set(pathname(request), response)
    }

    async delete(request) {
      return this.entries.delete(pathname(request))
    }
  }

  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new FakeCache())
      return stores.get(name)
    },
    async keys() {
      return [...stores.keys()]
    },
    async delete(name) {
      return stores.delete(name)
    },
    async match(request) {
      for (const cache of stores.values()) {
        const match = await cache.match(request)
        if (match) return match
      }
      return undefined
    },
  }

  const context = {
    self: {
      location: new URL(ORIGIN),
      addEventListener(type, listener) {
        listeners.set(type, listener)
      },
      async skipWaiting() {
        skipWaitingCalls += 1
      },
      clients: {
        async claim() {
          claimCalls += 1
        },
      },
    },
    caches,
    Request: FakeRequest,
    Response: class FakeResponse {
      constructor(body, init) {
        this.body = body
        this.init = init
      }
    },
    URL,
    async fetch(request) {
      fetchCalls += 1
      if (customFetch) return customFetch(request)
      throw new Error('unexpected fetch in service-worker harness')
    },
  }
  runInNewContext(source, context, { filename: 'stamped-sw.js' })

  async function dispatch(type, event = {}) {
    let pending
    const listener = listeners.get(type)
    assert.ok(listener, `${type} listener should be registered`)
    listener({
      ...event,
      waitUntil(promise) {
        pending = promise
      },
    })
    if (pending) await pending
  }

  return {
    caches,
    stores,
    failedCore,
    failedOptional,
    dispatch,
    listeners,
    get skipWaitingCalls() {
      return skipWaitingCalls
    },
    get claimCalls() {
      return claimCalls
    },
    get fetchCalls() {
      return fetchCalls
    },
  }
}

test('install requires the complete core but tolerates optional icon failures', async (t) => {
  const paths = await fixture(t)
  const { result, source } = await stampFixture(paths)
  const worker = workerHarness(source)
  worker.failedOptional.add('/icons/icon-192.png')

  await worker.dispatch('install')
  const cache = worker.stores.get(`${result.version}-shell`)
  assert.ok(cache, 'versioned shell cache should exist')
  assert.deepEqual([...cache.entries.keys()].sort(), [...result.coreAssets, '/favicon.svg', '/manifest.webmanifest'].sort())
  assert.equal(cache.requiredRequests.length, result.coreAssets.length)
  assert.ok(cache.requiredRequests.every((request) => request.cache === 'reload'))
  assert.equal(cache.optionalAdds, result.optionalAssets.length)
  assert.equal(worker.skipWaitingCalls, 1, 'skipWaiting runs only after core caching')
})

test('a required JS failure rejects install and prevents activation', async (t) => {
  const paths = await fixture(t)
  const { result, source } = await stampFixture(paths)
  const worker = workerHarness(source)
  worker.failedCore.add(INITIAL_JS)

  await assert.rejects(worker.dispatch('install'), /simulated required asset network failure/)
  assert.equal(worker.skipWaitingCalls, 0)
  const cache = worker.stores.get(`${result.version}-shell`)
  assert.equal(cache.optionalAdds, 0, 'optional work does not start after a core failure')
})

test('activation removes only old Overseeker caches and API requests bypass caching', async (t) => {
  const paths = await fixture(t)
  const { result, source } = await stampFixture(paths)
  const worker = workerHarness(source)
  await worker.dispatch('install')
  await worker.caches.open('overseeker-old-shell')
  await worker.caches.open('overseeker-old-runtime')
  await worker.caches.open('unrelated-cache')

  await worker.dispatch('activate')
  assert.ok(!worker.stores.has('overseeker-old-shell'))
  assert.ok(!worker.stores.has('overseeker-old-runtime'))
  assert.ok(worker.stores.has('unrelated-cache'))
  assert.ok(worker.stores.has(`${result.version}-shell`))
  assert.equal(worker.claimCalls, 1)

  for (const path of ['/api', '/api/chat/stream?session=1']) {
    let responded = false
    await worker.dispatch('fetch', {
      request: {
        method: 'GET',
        url: `${ORIGIN}${path}`,
        mode: 'same-origin',
        destination: '',
      },
      respondWith() {
        responded = true
      },
    })
    assert.equal(responded, false, `${path} must bypass respondWith and CacheStorage`)
  }
  assert.equal(worker.fetchCalls, 0, 'the worker leaves API networking to the browser')
})

test('cacheFirst refuses to cache text/html for static assets and evicts poisoned HTML entries', async (t) => {
  const paths = await fixture(t)
  const { result, source } = await stampFixture(paths)
  const makeResp = (body, contentType) => ({
    ok: true,
    type: 'basic',
    body,
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? contentType : null) },
    clone() {
      return makeResp(body, contentType)
    },
  })

  let nextNetworkResp = makeResp('<!doctype html><title>Oops</title>', 'text/html; charset=utf-8')
  const worker = workerHarness(source, async () => nextNetworkResp)
  await worker.dispatch('install')

  const staleAssetReq = {
    method: 'GET',
    url: `${ORIGIN}/assets/stale-hash.js`,
    mode: 'cors',
    destination: 'script',
  }

  // 1. Network returns 200 text/html for a missing script -> must NOT be stored in runtime cache.
  let respPromise
  await worker.dispatch('fetch', {
    request: staleAssetReq,
    respondWith(p) {
      respPromise = p
    },
  })
  await respPromise
  const runtimeCache = worker.stores.get(`${result.version}-runtime`)
  assert.equal(runtimeCache?.entries.has('/assets/stale-hash.js') ?? false, false)

  // 2. If a poisoned text/html entry already sits in cache, cacheFirst evicts it and refetches real JS.
  const openedRuntime = await worker.caches.open(`${result.version}-runtime`)
  await openedRuntime.put(staleAssetReq, makeResp('<!doctype html>', 'text/html; charset=utf-8'))
  nextNetworkResp = makeResp('console.log("real js")', 'application/javascript; charset=utf-8')

  let healedPromise
  await worker.dispatch('fetch', {
    request: staleAssetReq,
    respondWith(p) {
      healedPromise = p
    },
  })
  const healed = await healedPromise
  assert.equal(healed.body, 'console.log("real js")')
  assert.equal(openedRuntime.entries.get('/assets/stale-hash.js')?.body, 'console.log("real js")')
})
