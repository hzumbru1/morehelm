/**
 * Workspace pane error-copy and Open Terminal listing contract tests:
 *
 *   - `desktopErrorMessage` (web api.ts): the "device did not answer" hint is
 *     appended only for genuine reachability failures, so a 502 carrying an
 *     upstream explanation (e.g. Open Terminal's macOS permission-gate 403
 *     detail) is shown as-is instead of being contradicted.
 *   - `browserViewBlockReason` (web api.ts): an HTTPS hub page embedding an
 *     HTTP device view is blocked as mixed content; every other combination
 *     is embeddable.
 *   - `settleWithin` (web api.ts): a never-settling request rejects with the
 *     caller's message at the deadline (the Files pane's recovery path).
 *   - `listOpenTerminalFiles` contract pin: the REAL Open Terminal
 *     `/files/list` payload shape ({dir, writable, entries:[{name, type,
 *     size, modified, created, writable}]}) maps to the hub listing shape
 *     the Files pane consumes ({path, entries:[{name, path, type, size?}]}).
 */
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  ApiError,
  browserViewBlockReason,
  desktopErrorMessage,
  settleWithin,
} from '../../web/src/api.js'
import { listOpenTerminalFiles } from '../src/device/open-terminal.js'

describe('desktopErrorMessage', () => {
  it('appends the did-not-answer hint for a reachability 502', () => {
    const err = new ApiError(
      502,
      'open-terminal desktop status failed: open-terminal is unreachable: fetch failed',
    )
    expect(desktopErrorMessage(err)).toContain('did not answer')
  })

  it('leaves a 502 carrying an upstream explanation untouched', () => {
    const message =
      'open-terminal desktop status failed: open-terminal request failed (HTTP 403): ' +
      'Allow Screen Recording and Accessibility for the app running Open Terminal in System Settings, then restart Open Terminal.'
    const err = new ApiError(502, message)
    expect(desktopErrorMessage(err)).toBe(message)
  })

  it('keeps the other status hints and passes plain errors through', () => {
    expect(desktopErrorMessage(new ApiError(404, 'nope'))).toContain('was not found')
    expect(desktopErrorMessage(new Error('plain failure'))).toBe('plain failure')
  })
})

describe('browserViewBlockReason', () => {
  it('blocks an HTTP device view on an HTTPS page', () => {
    const reason = browserViewBlockReason(
      'https:',
      'http://127.0.0.1:18080/browser/view/abc/tok/frame/https/example.com/',
    )
    expect(reason).not.toBeNull()
    expect(reason).toContain('mixed content')
  })

  it('allows HTTP pages and HTTPS views', () => {
    expect(browserViewBlockReason('http:', 'http://127.0.0.1:18080/browser/view/a/t/')).toBeNull()
    expect(browserViewBlockReason('https:', 'https://device.example:18080/browser/view/a/t/')).toBeNull()
  })
})

describe('settleWithin', () => {
  it('resolves with the value when the promise settles in time', async () => {
    await expect(settleWithin(Promise.resolve(42), 1_000, 'too slow')).resolves.toBe(42)
  })

  it('rejects with the timeout message when the promise never settles', async () => {
    const never = new Promise<string>(() => undefined)
    await expect(settleWithin(never, 20, 'did not answer in time')).rejects.toThrow(
      'did not answer in time',
    )
  })

  it('propagates an early rejection unchanged', async () => {
    const boom = new Error('boom')
    await expect(settleWithin(Promise.reject(boom), 1_000, 'too slow')).rejects.toBe(boom)
  })
})

describe('listOpenTerminalFiles contract (real Open Terminal payload shape)', () => {
  let server: Server
  let baseUrl = ''

  beforeAll(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/files/list') {
        // Verbatim shape captured from Open Terminal 0.18.9.
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            dir: '/Users/demo',
            writable: true,
            entries: [
              {
                name: 'Documents',
                type: 'directory',
                size: 0,
                modified: 1760000000,
                created: 1750000000,
                writable: true,
              },
              {
                name: 'notes.txt',
                type: 'file',
                size: 123,
                modified: 1760000100,
                created: 1750000100,
                writable: true,
              },
              { name: 'linky', type: 'symlink', modified: 1760000200, created: 1750000200, writable: false },
            ],
          }),
        )
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ detail: 'Not Found' }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('maps the upstream payload to the pane listing shape', async () => {
    const listing = await listOpenTerminalFiles({ baseUrl, token: 'test-token' }, '/Users/demo')
    expect(listing.path).toBe('/Users/demo')
    expect(listing.entries).toEqual([
      { name: 'Documents', path: '/Users/demo/Documents', type: 'directory' },
      { name: 'notes.txt', path: '/Users/demo/notes.txt', type: 'file', size: 123 },
      { name: 'linky', path: '/Users/demo/linky', type: 'file' },
    ])
  })
})
