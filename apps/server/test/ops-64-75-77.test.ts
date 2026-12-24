/**
 * Ops guard tests: pinned local-provider probes and bounded Open
 * Terminal reads (#75), public GitHub-hosted CI workflow checks (#64),
 * and HexOS/git credential safety guards (#77), plus property tests for
 * the URL/SSRF seams.
 *
 * The probe tests inject the DNS resolver, because the attack is a
 * name that answers differently the second time it's asked. The
 * bounded-read tests stream without a content-length and watch how
 * much the server managed to write, since "rejected eventually" and
 * "cancelled at the cap" are different claims.
 */
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import * as fc from 'fast-check'
import { afterEach, describe, expect, it } from 'vitest'
import { createShareeEventRedactor } from '../src/computer-use.js'
import { buildGitChildEnv, GIT_INHERIT_CREDS_ENV } from '../src/device/git-local.js'
import {
  MAX_FILE_CONTENT_BYTES,
  OpenTerminalRequestError,
  readOpenTerminalFile,
  writeOpenTerminalFile,
} from '../src/device/open-terminal.js'
import {
  localProviderOpenAiBaseUrl,
  localProviderOrigin,
  normalizeLocalProviderBaseUrl,
  probeLocalEndpoint,
} from '../src/local-providers.js'
import { SsrfBlockedError, getBlockedIpReason, ssrfSafeFetch, validateOutboundUrl } from '../src/ssrf.js'

const execFileAsync = promisify(execFile)
const servers: Server[] = []

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; port: number }> {
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return { url: `http://127.0.0.1:${port}`, port }
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  )
})

function modelsServer(onHit?: (auth: string | undefined) => void) {
  return serve((req, res) => {
    onHit?.(req.headers.authorization)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'pinned-model' }] }))
  })
}

describe('local-provider probes pin DNS (#75)', () => {
  it('resolves once, so a name that flips to a metadata address is still probed where validation approved', async () => {
    const seen: Array<string | undefined> = []
    const { port } = await modelsServer((auth) => seen.push(auth))
    let lookups = 0
    const probed = await probeLocalEndpoint('custom', 'llamacpp', `http://models.lan.test:${port}`, {
      apiKey: 'endpoint-key',
      lookup: async () => {
        lookups += 1
        // The rebinding answer: anything that asks again gets IMDS.
        return lookups === 1
          ? [{ address: '127.0.0.1', family: 4 as const }]
          : [{ address: '169.254.169.254', family: 4 as const }]
      },
    })
    expect(probed.models.map((m) => m.id)).toEqual(['llamacpp/pinned-model'])
    expect(lookups).toBe(1)
    expect(seen).toEqual(['Bearer endpoint-key'])
  })

  it('fails closed when DNS fails instead of letting fetch resolve on its own', async () => {
    await expect(
      probeLocalEndpoint('custom', 'x', 'http://gone.lan.test:8000', {
        lookup: async () => {
          throw new Error('ENOTFOUND')
        },
      }),
    ).rejects.toThrow(/local endpoint unreachable/)
    await expect(
      probeLocalEndpoint('custom', 'x', 'http://empty.lan.test:8000', { lookup: async () => [] }),
    ).rejects.toThrow(/local endpoint unreachable/)
  })

  it('refuses a name whose answer mixes a good address with a metadata one, without connecting', async () => {
    let hits = 0
    const { port } = await modelsServer(() => (hits += 1))
    await expect(
      probeLocalEndpoint('custom', 'x', `http://mixed.lan.test:${port}`, {
        lookup: async () => [
          { address: '127.0.0.1', family: 4 as const },
          { address: '169.254.169.254', family: 4 as const },
        ],
      }),
    ).rejects.toBeInstanceOf(SsrfBlockedError)
    expect(hits).toBe(0)
  })

  it('falls back across validated addresses when the first refuses, so IPv4-only localhost works', async () => {
    const { port } = await modelsServer()
    const probed = await probeLocalEndpoint('custom', 'x', `http://localhost.test:${port}`, {
      lookup: async () => [
        { address: '::1', family: 6 as const },
        { address: '127.0.0.1', family: 4 as const },
      ],
    })
    expect(probed.models).toHaveLength(1)
  })

  it('does not retry a POST whose connection died mid-request', async () => {
    let hits = 0
    const { url } = await serve((req) => {
      hits += 1
      req.socket.destroy()
    })
    await expect(
      ssrfSafeFetch('http://reset.test:9/'.replace(':9', `:${new URL(url).port}`), {
        method: 'POST',
        body: 'payload',
        allowPrivate: true,
        lookup: async () => [
          { address: '127.0.0.1', family: 4 as const },
          { address: '127.0.0.1', family: 4 as const },
        ],
      }),
    ).rejects.toThrow()
    expect(hits).toBe(1)
  })

  it('surfaces a redirect with its target and caps an oversized model list', async () => {
    let targetHits = 0
    const target = await modelsServer(() => (targetHits += 1))
    const redirector = await serve((_req, res) => {
      res.writeHead(302, { location: `${target.url}/v1/models` })
      res.end('x'.repeat(100_000))
    })
    await expect(probeLocalEndpoint('custom', 'x', redirector.url)).rejects.toThrow(
      new RegExp(`redirect \\(HTTP 302\\) to ${target.url.replaceAll('/', '\\/')}`),
    )
    expect(targetHits).toBe(0)

    const huge = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'a'.repeat(5 * 1024 * 1024) }] }))
    })
    await expect(probeLocalEndpoint('custom', 'x', huge.url)).rejects.toThrow(/answered unexpectedly/)
  })
})

describe('Open Terminal reads are bounded (#75)', () => {
  /** Stream 64 KiB every 5ms forever; report how much got written. */
  function endless(contentType: string, status = 200) {
    const state = { written: 0, closed: false }
    const started = serve((req, res) => {
      req.resume()
      res.writeHead(status, { 'content-type': contentType })
      const chunk = Buffer.alloc(64 * 1024, 'a')
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          clearInterval(timer)
          return
        }
        state.written += chunk.length
        res.write(chunk)
      }, 5)
      res.on('close', () => {
        state.closed = true
        clearInterval(timer)
      })
    })
    return { state, started }
  }

  it('cancels a chunked text file at the cap instead of buffering it first', async () => {
    const { state, started } = endless('text/plain')
    const { url } = await started
    await expect(readOpenTerminalFile({ baseUrl: url, token: 't' }, '/big.txt')).rejects.toMatchObject({
      kind: 'too_large',
    })
    // The device was cut off near the cap, not drained to the end of
    // an endless stream (a little slack for socket buffers).
    expect(state.written).toBeLessThan(MAX_FILE_CONTENT_BYTES + 512 * 1024)
  })

  it('cancels discarded bodies instead of draining them', async () => {
    const { state, started } = endless('application/json')
    const { url } = await started
    const before = Date.now()
    await expect(writeOpenTerminalFile({ baseUrl: url, token: 't' }, '/f', 'x')).resolves.toEqual({
      path: '/f',
    })
    expect(Date.now() - before).toBeLessThan(2_000)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(state.written).toBeLessThan(512 * 1024)
  })

  it('still reads a within-cap file whose JSON escaping pushes it over the cap on the wire', async () => {
    const content = '\u0001'.repeat(300_000)
    const { url } = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ path: '/ctrl.txt', content }))
    })
    const file = await readOpenTerminalFile({ baseUrl: url, token: 't' }, '/ctrl.txt')
    expect(file.content).toBe(content)
  })

  it('rejects JSON content over the cap and binary types without reading them whole', async () => {
    const { url } = await serve((req, res) => {
      if (req.url?.includes('bin')) {
        res.writeHead(200, { 'content-type': 'image/png' })
        res.end(Buffer.alloc(1024))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ content: 'a'.repeat(MAX_FILE_CONTENT_BYTES + 1) }))
    })
    await expect(readOpenTerminalFile({ baseUrl: url, token: 't' }, '/big')).rejects.toBeInstanceOf(
      OpenTerminalRequestError,
    )
    await expect(readOpenTerminalFile({ baseUrl: url, token: 't' }, '/bin')).rejects.toMatchObject({
      kind: 'bad_request',
    })
  })
})

describe('URL and SSRF properties (#75)', () => {
  const octet = fc.integer({ min: 0, max: 255 })
  const ipv4 = fc.tuple(octet, octet, octet, octet).map((p) => p.join('.'))

  it('always blocks link-local and metadata space, however it is spelled', () => {
    fc.assert(
      fc.property(octet, octet, fc.boolean(), (a, b, allowPrivate) => {
        for (const ip of [`169.254.${a}.${b}`, `::ffff:169.254.${a}.${b}`, `64:ff9b::a9fe:${a.toString(16)}${b.toString(16).padStart(2, '0')}`]) {
          expect(getBlockedIpReason(ip, { allowPrivate }), ip).not.toBeNull()
        }
        expect(getBlockedIpReason('fd00:ec2::254', { allowPrivate })).not.toBeNull()
        expect(getBlockedIpReason('100.100.100.200', { allowPrivate })).not.toBeNull()
      }),
      { numRuns: 100 },
    )
  })

  it('judges an IPv4-mapped address exactly like the IPv4 inside it', () => {
    fc.assert(
      fc.property(ipv4, fc.boolean(), (ip, allowPrivate) => {
        expect(getBlockedIpReason(`::ffff:${ip}`, { allowPrivate })).toBe(
          getBlockedIpReason(ip, { allowPrivate }),
        )
      }),
      { numRuns: 300 },
    )
  })

  it('never lets allowPrivate unblock metadata, and only ever relaxes', () => {
    fc.assert(
      fc.property(ipv4, (ip) => {
        if (getBlockedIpReason(ip, { allowPrivate: true })) {
          expect(getBlockedIpReason(ip, { allowPrivate: false })).not.toBeNull()
        }
      }),
      { numRuns: 300 },
    )
  })

  it('rejects a hostname when any address in its answer is blocked', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(ipv4, { minLength: 1, maxLength: 5 }),
        fc.nat(),
        async (addresses, at) => {
          const list = [...addresses]
          list.splice(at % (list.length + 1), 0, '169.254.169.254')
          await expect(
            validateOutboundUrl('http://host.test:8000', {
              allowPrivate: true,
              lookup: async () => list.map((address) => ({ address, family: 4 as const })),
            }),
          ).rejects.toBeInstanceOf(SsrfBlockedError)
        },
      ),
      { numRuns: 60 },
    )
  })

  it('keeps derived probe paths on the entered origin', () => {
    const host = fc.constantFrom('127.0.0.1', 'localhost', 'models.lan', '[::1]', '192.168.1.9')
    const path = fc.constantFrom('', '/', '/v1', '/api', '/v1/', '/custom', '/custom/v1', '/api/v1')
    fc.assert(
      fc.property(host, fc.integer({ min: 1, max: 65535 }), path, fc.boolean(), (h, port, p, tls) => {
        const base = normalizeLocalProviderBaseUrl(`${tls ? 'https' : 'http'}://${h}:${port}${p}`)
        expect(base).not.toBeNull()
        const origin = new URL(base!).origin
        expect(new URL(`${localProviderOrigin(base!)}/api/tags`).origin).toBe(origin)
        expect(new URL(`${localProviderOpenAiBaseUrl(base!)}/models`).origin).toBe(origin)
      }),
      { numRuns: 200 },
    )
  })

  it('never lets typed text through the sharee redactor, whatever surrounds it', () => {
    const tool = fc.constantFrom(
      'desktop_type',
      'desktop_key',
      'overseeker-desktop_desktop_type',
      'mcp__overseeker-desktop__desktop_screenshot',
    )
    fc.assert(
      fc.property(tool, fc.string({ minLength: 4, maxLength: 40 }), (name, raw) => {
        // Marked, because an unmarked random string can be a JSON key
        // the redacted skeleton legitimately contains ("name" found
        // this in the Phase 2 integration run). The arbitrary text
        // still surrounds the marker on both sides.
        const secret = `typed-secret:${raw}:end`
        const redact = createShareeEventRedactor()
        const out = [
          redact({ type: 'tool.call', id: '1', name: `${name}: ${secret}`, args: { text: secret, deep: [secret] } }),
          redact({ type: 'tool.result', id: '1', ok: true, result: { echoed: secret } }),
        ]
        expect(JSON.stringify(out)).not.toContain(secret)
      }),
      { numRuns: 200 },
    )
  })
})

describe('Public CI workflows and HexOS honesty (#64, #77)', () => {
  const root = fileURLToPath(new URL('../../..', import.meta.url))
  const read = (path: string) => readFileSync(join(root, path), 'utf8')
  const activeLines = (text: string) =>
    text.split('\n').filter((line) => line.trim() && !line.trim().startsWith('#'))

  const hostedRunnerAllowlist = new Set([
    'ubuntu-latest',
    'macos-26',
    'macos-latest',
    'windows-latest',
    'windows-11-arm',
    '${{ matrix.os }}',
  ])
  const assertHostedRunnersOnly = (active: string, file: string) => {
    const runsOnLines = active
      .split('\n')
      .map((line) => line.match(/^\s*runs-on:\s*(.+)$/)?.[1]?.trim())
      .filter((value): value is string => Boolean(value))
    expect(runsOnLines.length, `${file} should declare runs-on`).toBeGreaterThan(0)
    for (const runner of runsOnLines) {
      expect(hostedRunnerAllowlist.has(runner), `${file} uses disallowed runner: ${runner}`).toBe(true)
    }
    expect(active, `${file} must never reference self-hosted runners`).not.toContain('self-hosted')
  }

  const assertShaPinnedActions = (active: string, file: string) => {
    const usesLines = active
      .split('\n')
      .map((line) => line.match(/^\s*-?\s*uses:\s*([^\s#]+)/)?.[1]?.trim())
      .filter((value): value is string => Boolean(value))
    expect(usesLines.length, `${file} should use GitHub Actions`).toBeGreaterThan(0)
    for (const ref of usesLines) {
      expect(ref, `${file} action must be pinned to a 40-char commit SHA: ${ref}`).toMatch(
        /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/,
      )
    }
  }

  it('runs the Docker publish workflow on GitHub-hosted ubuntu-latest with flattened Dockerfile and attestations', () => {
    const yml = read('.github/workflows/docker-publish.yml')
    const active = activeLines(yml).join('\n')
    assertHostedRunnersOnly(active, '.github/workflows/docker-publish.yml')
    assertShaPinnedActions(active, '.github/workflows/docker-publish.yml')
    expect(active).toContain('runs-on: ubuntu-latest')
    expect(active).toContain('file: ./Dockerfile')
    expect(active).toContain('type=gha')
    expect(active).toContain('actions/attest-build-provenance')
  })

  it('gives a dispatch no way to publish an arbitrary tag or move latest', () => {
    const active = activeLines(read('.github/workflows/docker-publish.yml')).join('\n')
    expect(active).not.toContain('github.event.inputs')
    expect(active).toContain("value=latest,enable=${{ startsWith(github.ref, 'refs/tags/v') && !contains(github.ref, '-') }}")
    expect(active).toContain('type=sha,prefix=sha-')
  })

  it('runs public ci.yml strictly on GitHub-hosted runners with SHA-pinned actions', () => {
    const yml = read('.github/workflows/ci.yml')
    const active = activeLines(yml).join('\n')
    assertHostedRunnersOnly(active, '.github/workflows/ci.yml')
    assertShaPinnedActions(active, '.github/workflows/ci.yml')
    expect(active).toContain('ubuntu-latest')
    expect(active).toContain('os: macos-26')
    expect(active).not.toContain('macos-latest')
    expect(active).toContain('windows-latest')
    expect(active).toContain('windows-11-arm')
    expect(active).not.toContain('working-directory: overseeker')
  })

  it('runs security.yml on GitHub-hosted ubuntu-latest with SHA-pinned scanners and hygiene guard', () => {
    const yml = read('.github/workflows/security.yml')
    const active = activeLines(yml).join('\n')
    assertHostedRunnersOnly(active, '.github/workflows/security.yml')
    assertShaPinnedActions(active, '.github/workflows/security.yml')
    expect(active).toContain('tests/public-hygiene.test.ts')
    expect(active).toContain('github/codeql-action/analyze')
    expect(active).toContain('actions/dependency-review-action')
    expect(active).toContain('rustsec/audit-check')
    expect(active).toContain('aquasecurity/trivy-action')
    expect(active).toContain('sha256sum -c -')
  })

  it('defaults HexOS compose files to locally built overseeker:local and documents the local build', () => {
    for (const file of ['deploy/hexos/docker-compose.hexos.yml', 'deploy/hexos/docker-compose.hexos-lite.yml']) {
      const active = activeLines(read(file)).join('\n')
      expect(active, file).toContain('image: overseeker:local')
      expect(active, file).toContain('pull_policy: never')
      expect(active, file).not.toContain('ghcr.io')
    }
    expect(read('deploy/hexos/docker-compose.hexos.yml')).toMatch(/postgres:16@sha256:[0-9a-f]{64}/)
    const docs = read('docs/hexos.md')
    expect(docs).toContain('overseeker:local')
    expect(docs).toContain('pull_policy: never')
    expect(docs).toContain('docker build -t overseeker:local')
    expect(docs).toContain('.github/workflows/docker-publish.yml')
  })
})

describe('git credential handling (#77)', () => {
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    HOME: '/home/hub',
    SSH_AUTH_SOCK: '/tmp/agent.sock',
    GH_CONFIG_DIR: '/home/hub/.config/gh',
    INSTANCE_SECRET_KEY: 'hub-secret',
    [GIT_INHERIT_CREDS_ENV]: '1',
  }

  it('keeps the agent and credential helpers out of local commands even when the opt-in is set', () => {
    const local = buildGitChildEnv(env, 'local')
    expect(local.SSH_AUTH_SOCK).toBeUndefined()
    expect(local.GH_CONFIG_DIR).toBeUndefined()
    expect(local.INSTANCE_SECRET_KEY).toBeUndefined()
    expect(local.GIT_CONFIG_KEY_0).toBe('credential.helper')
    expect(local.GIT_CONFIG_VALUE_0).toBe('')
    // HOME stays, and the comments say what that means instead of
    // pretending the flag is an isolation boundary.
    expect(local.HOME).toBe('/home/hub')
    const network = buildGitChildEnv(env, 'network')
    expect(network.SSH_AUTH_SOCK).toBe('/tmp/agent.sock')
    expect(network.GIT_CONFIG_COUNT).toBeUndefined()
    expect(buildGitChildEnv({ ...env, [GIT_INHERIT_CREDS_ENV]: undefined }, 'network').SSH_AUTH_SOCK).toBeUndefined()
  })

  it('really stops git running a credential helper a repository planted', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'overseeker-git-creds-'))
    const marker = join(dir, 'helper-ran')
    try {
      await execFileAsync('git', ['init', '-b', 'main'], { cwd: dir })
      await execFileAsync('git', ['config', 'credential.helper', `!touch ${marker} #`], { cwd: dir })
      // Isolate the test from the machine's own helpers (osxkeychain
      // and friends); the hub deliberately doesn't set NOSYSTEM, for
      // the LFS reasons in git-local.ts, but a test shouldn't consult
      // anyone's keychain.
      const isolated = { ...process.env, HOME: dir, GIT_CONFIG_NOSYSTEM: '1' }
      const fill = async (env: NodeJS.ProcessEnv) => {
        const child = execFile('git', ['credential', 'fill'], { cwd: dir, env })
        child.stdin?.end('protocol=https\nhost=example.invalid\n\n')
        await new Promise((resolve) => child.on('close', resolve))
      }
      const { existsSync, rmSync } = await import('node:fs')
      await fill({ ...isolated, GIT_TERMINAL_PROMPT: '0' })
      expect(existsSync(marker)).toBe(true)
      rmSync(marker)
      // An empty credential.helper resets the list when git uses it,
      // even though `git config --get-all` still lists what came
      // before -- which is why this asks git to fill a credential
      // instead of reading config back.
      await fill({ ...buildGitChildEnv(isolated, 'local'), GIT_CONFIG_NOSYSTEM: '1' })
      expect(existsSync(marker)).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
