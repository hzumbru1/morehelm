/**
 * Shared SSRF validator and IP-pinned outbound fetch tests (#4, #1, local-providers).
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  SsrfBlockedError,
  SsrfResponseTooLargeError,
  getBlockedIpReason,
  isCloudMetadataIp,
  ssrfSafeFetch,
  validateOutboundUrl,
  type DnsLookupFn,
} from '../src/ssrf.js'
import { probeLocalEndpoint } from '../src/local-providers.js'

const PUBLIC_DNS: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }]

describe('SSRF IP classification & URL validation (#4)', () => {
  it('blocks every private, loopback, unspecified, CGNAT, link-local, ULA, NAT64, multicast, and IMDS IPv4/IPv6 CIDR', async () => {
    const blockedUrls = [
      'https://127.0.0.1/hook',
      'https://127.0.0.2/hook',
      'https://127.255.255.254/hook',
      'https://0.0.0.0/hook',
      'https://0.1.2.3/hook',
      'https://10.0.0.1/hook',
      'https://100.64.0.1/hook',
      'https://100.100.100.200/hook',
      'https://169.254.169.254/latest/meta-data/',
      'https://172.16.0.1/hook',
      'https://172.31.255.254/hook',
      'https://192.0.0.1/hook',
      'https://192.168.1.1/hook',
      'https://198.18.0.1/hook',
      'https://224.0.0.1/hook',
      'https://240.0.0.1/hook',
      'https://[::]/hook',
      'https://[::1]/hook',
      'https://[::ffff:127.0.0.1]/hook',
      'https://[::ffff:10.0.0.1]/hook',
      'https://[::ffff:169.254.169.254]/hook',
      'https://[::127.0.0.1]/hook',
      'https://[64:ff9b::127.0.0.1]/hook',
      'https://[64:ff9b::169.254.169.254]/hook',
      'https://[100::1]/hook',
      'https://[fc00::1]/hook',
      'https://[fd12:3456::1]/hook',
      'https://[fd00:ec2::254]/hook',
      'https://[fe80::1]/hook',
      'https://[fe90::1]/hook',
      'https://[febf::1]/hook',
      'https://[ff02::1]/hook',
      'https://localhost/hook',
      'https://localhost./hook',
      'https://api.localhost/hook',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://metadata.google.internal./computeMetadata/v1/',
      'https://metadata.goog/computeMetadata/v1/',
    ]
    for (const url of blockedUrls) {
      await expect(
        validateOutboundUrl(url, { lookup: PUBLIC_DNS }),
        `expected blocked: ${url}`,
      ).rejects.toThrow(SsrfBlockedError)
    }
  })

  it('allows legitimate hostnames starting with fc/fd (no false-positive ULA prefix block)', async () => {
    const fc = await validateOutboundUrl('https://fc.example.com/siem', {
      requireHttps: true,
      lookup: PUBLIC_DNS,
    })
    expect(fc.host).toBe('fc.example.com')
    expect(fc.addresses).toEqual([{ address: '93.184.216.34', family: 4 }])

    const fd = await validateOutboundUrl('https://fd.example.com/siem', {
      requireHttps: true,
      lookup: PUBLIC_DNS,
    })
    expect(fd.host).toBe('fd.example.com')

    // Public IPv4/IPv6 literals outside private ranges are allowed
    expect(getBlockedIpReason('93.184.216.34')).toBeNull()
    expect(getBlockedIpReason('172.32.0.1')).toBeNull()
    expect(getBlockedIpReason('100.128.0.1')).toBeNull()
    expect(getBlockedIpReason('2606:2800:220:1:248:1893:25c8:1946')).toBeNull()
  })

  it('always blocks cloud IMDS even when allowPrivate=true', async () => {
    const imdsTargets = [
      'http://169.254.169.254/latest/meta-data/',
      'http://169.254.170.2/v2/credentials',
      'http://100.100.100.200/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/',
      'http://[64:ff9b::169.254.169.254]/latest/meta-data/',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'http://metadata.google.internal/',
      'http://metadata.google.internal./',
      'http://metadata.goog/',
    ]
    for (const url of imdsTargets) {
      await expect(
        validateOutboundUrl(url, { allowPrivate: true, requireHttps: false, lookup: PUBLIC_DNS }),
        `expected IMDS blocked even with allowPrivate: ${url}`,
      ).rejects.toThrow(SsrfBlockedError)
    }

    // DNS resolving to IMDS is blocked even with allowPrivate=true
    await expect(
      validateOutboundUrl('http://imds.rebind.example/', {
        allowPrivate: true,
        lookup: async () => [{ address: '169.254.169.254', family: 4 }],
      }),
    ).rejects.toThrow(SsrfBlockedError)

    expect(isCloudMetadataIp('169.254.169.254')).toBe(true)
    expect(isCloudMetadataIp('::ffff:169.254.169.254')).toBe(true)
    expect(isCloudMetadataIp('fd00:ec2::254')).toBe(true)
    expect(isCloudMetadataIp('127.0.0.1')).toBe(false)

    // Private/loopback IS allowed when allowPrivate=true
    const local = await validateOutboundUrl('http://127.0.0.1:8080/siem', {
      allowPrivate: true,
      requireHttps: false,
    })
    expect(local.addresses).toEqual([{ address: '127.0.0.1', family: 4 }])
  })

  it('rejects hostnames when ANY resolved A/AAAA record is private or loopback', async () => {
    await expect(
      validateOutboundUrl('https://dual-stack.example.com/hook', {
        requireHttps: true,
        lookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '::ffff:127.0.0.1', family: 6 },
        ],
      }),
    ).rejects.toThrow(SsrfBlockedError)
  })

  it('keeps that rule for public and private, while device drops the blocked half', async () => {
    // Only the device policy filters a mixed answer, because only its
    // callers all pin. A remote MCP definition and a local provider's
    // base URL are checked here and then resolved again by OpenCode, so
    // approving the usable half of a mixed answer for them would leave
    // the blocked half for somebody else to dial. Webhooks and push
    // endpoints do pin and lose a little availability to that caution;
    // a name answering public and private together is a split-horizon
    // oddity rather than a shape real endpoints have.
    const mixedPublic = async () => [
      { address: '93.184.216.34', family: 4 as const },
      { address: '192.168.1.50', family: 4 as const },
    ]
    await expect(
      validateOutboundUrl('https://hook.example.com/ingest', { lookup: mixedPublic }),
    ).rejects.toThrow(SsrfBlockedError)

    // `private` lets link-local IPv6 through, so a `.local` model
    // server was never the casualty here -- but a metadata address
    // beside a LAN one still refuses the whole name.
    await expect(
      validateOutboundUrl('http://models.lan.example:8888/v1', {
        allowPrivate: true,
        lookup: async () => [
          { address: '192.168.1.50', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ],
      }),
    ).rejects.toThrow(SsrfBlockedError)
    const localModels = await validateOutboundUrl('http://dev-host.local:8888/v1', {
      allowPrivate: true,
      lookup: async () => [
        { address: 'fe80::1', family: 6 },
        { address: '192.168.1.50', family: 4 },
        { address: '192.168.1.50', family: 4 },
      ],
    })
    expect(localModels.addresses).toEqual([
      { address: 'fe80::1', family: 6 },
      { address: '192.168.1.50', family: 4 },
    ])

    const device = await validateOutboundUrl('http://dev-host.local:18080', {
      policy: 'device',
      lookup: async () => [
        { address: 'fe80::1', family: 6 },
        { address: '192.168.1.50', family: 4 },
      ],
    })
    expect(device.addresses).toEqual([{ address: '192.168.1.50', family: 4 }])
  })

  it('deduplicates an answer without merging link-local neighbours', async () => {
    const validated = await validateOutboundUrl('http://dev-host.local:8888/v1', {
      allowPrivate: true,
      lookup: async () => [
        { address: 'fe80::1%en0', family: 6 },
        { address: 'FE80::1%en0', family: 6 },
        { address: 'fe80::1%en1', family: 6 },
        { address: '93.184.216.34', family: 4 },
        { address: '93.184.216.34', family: 4 },
      ],
    })
    expect(validated.addresses).toEqual([
      { address: 'fe80::1%en0', family: 6 },
      { address: 'fe80::1%en1', family: 6 },
      { address: '93.184.216.34', family: 4 },
    ])
  })

  it('refuses Teredo under every policy, without catching its neighbours', async () => {
    for (const options of [{}, { allowPrivate: true }, { policy: 'device' as const }]) {
      await expect(
        validateOutboundUrl('http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/', {
          ...options,
          lookup: PUBLIC_DNS,
        }),
      ).rejects.toThrow(/Teredo/)
    }
    expect(getBlockedIpReason('2001:4860:4860::8888')).toBeNull()
  })

  it('enforces requireHttps when set', async () => {
    await expect(
      validateOutboundUrl('http://siem.example.com/hook', {
        requireHttps: true,
        lookup: PUBLIC_DNS,
      }),
    ).rejects.toThrow(SsrfBlockedError)
  })
})

describe('ssrfSafeFetch IP pinning & redirect refusal', () => {
  let server: ReturnType<typeof createServer>
  let port: number

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.url?.startsWith('/big')) {
        const bytes = Number(new URL(req.url, 'http://x').searchParams.get('bytes'))
        const body = Buffer.alloc(bytes, 0x61)
        body[bytes - 1] = 0x5a
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        res.end(body)
        return
      }
      if (req.url === '/redirect') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' })
        res.end()
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, hostHeader: req.headers.host }))
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('pins the validated IP once so DNS rebinding cannot occur between check and connect', async () => {
    let lookupCalls = 0
    const lookup: DnsLookupFn = async () => {
      lookupCalls += 1
      if (lookupCalls > 1) {
        throw new Error('lookup must not be called a second time (rebinding TOCTOU)')
      }
      return [{ address: '127.0.0.1', family: 4 }]
    }

    const res = await ssrfSafeFetch(`http://siem.internal.test:${port}/ingest`, {
      method: 'POST',
      body: JSON.stringify({ event: 1 }),
      headers: { 'content-type': 'application/json' },
      allowPrivate: true,
      requireHttps: false,
      lookup,
    })
    expect(res.status).toBe(200)
    expect(lookupCalls).toBe(1)
    const body = (await res.json()) as { ok: boolean; hostHeader: string }
    expect(body.ok).toBe(true)
    expect(body.hostHeader).toBe(`siem.internal.test:${port}`)
  })

  it('buffers a body up to the caller\'s explicit cap instead of truncating it at 2 MiB', async () => {
    // The old code stopped keeping chunks at the fixed ceiling even
    // when the caller had asked for more, so a 3 MiB body under a
    // 4 MiB cap came back silently short -- the worst of both answers.
    const bytes = 3 * 1024 * 1024 + 123
    const res = await ssrfSafeFetch(`http://127.0.0.1:${port}/big?bytes=${bytes}`, {
      allowPrivate: true,
      maxResponseBytes: 4 * 1024 * 1024,
    })
    const body = Buffer.from(await res.arrayBuffer())
    expect(body.length).toBe(bytes)
    expect(body[bytes - 1]).toBe(0x5a)

    // Past an explicit cap it's a refusal carrying the status, and
    // without one the fixed ceiling truncates exactly rather than
    // dropping whichever chunk happened to straddle it.
    await expect(
      ssrfSafeFetch(`http://127.0.0.1:${port}/big?bytes=${bytes}`, {
        allowPrivate: true,
        maxResponseBytes: 1024 * 1024,
      }),
    ).rejects.toBeInstanceOf(SsrfResponseTooLargeError)
    const uncapped = await ssrfSafeFetch(`http://127.0.0.1:${port}/big?bytes=${bytes}`, {
      allowPrivate: true,
    })
    expect((await uncapped.arrayBuffer()).byteLength).toBe(2 * 1024 * 1024)
  })

  it('refuses HTTP 3xx redirects', async () => {
    await expect(
      ssrfSafeFetch(`http://127.0.0.1:${port}/redirect`, {
        allowPrivate: true,
        requireHttps: false,
      }),
    ).rejects.toThrow(SsrfBlockedError)
  })
})

describe('local-providers IMDS SSRF protection', () => {
  it('blocks cloud metadata endpoints in probeLocalEndpoint', async () => {
    for (const url of [
      'http://169.254.169.254',
      'http://[::ffff:169.254.169.254]',
      'http://[fd00:ec2::254]',
      'http://metadata.google.internal.',
    ]) {
      await expect(
        probeLocalEndpoint('ollama', 'ollama', url, { timeoutMs: 500 }),
        `expected probeLocalEndpoint to reject ${url}`,
      ).rejects.toThrow(SsrfBlockedError)
    }
  })
})
