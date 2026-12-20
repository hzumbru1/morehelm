/**
 * Property tests for the MCP target seams (#42/#43/#44): the target hash,
 * stored consent parsing, and the fail-closed remote URL check.
 *
 * These are exactly the seams where example tests miss things — a hash
 * that quietly depends on map insertion order, a parser that grants
 * something for a tampered shape, a private range with a hole at its
 * edge. Each property states the documented contract and lets fast-check
 * hunt for the counterexample.
 */
import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  assertRemoteMcpServerAllowed,
  mcpServerTargetHash,
  parseStoredMcpConsents,
} from '../src/mcp.js'

const ENV: NodeJS.ProcessEnv = { INSTANCE_SECRET_KEY: 'ab'.repeat(32) }

const mapKey = fc
  .array(fc.constantFrom(...'ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789'), { minLength: 1, maxLength: 16 })
  .map((chars) => chars.join(''))
const stringMap = fc.dictionary(mapKey, fc.string({ maxLength: 40 }), { maxKeys: 8 })
const target = fc.record({
  type: fc.constantFrom('local', 'remote'),
  command: fc.option(fc.array(fc.string({ minLength: 1, maxLength: 20 }), { maxLength: 5 }), {
    nil: null,
  }),
  url: fc.option(fc.webUrl(), { nil: null }),
  environment: stringMap,
  headers: stringMap,
})

describe('MCP target hash properties (#43)', () => {
  it('never depends on map insertion order', () => {
    fc.assert(
      fc.property(target, (t) => {
        const reversed = (map: Record<string, string>) =>
          Object.fromEntries(Object.entries(map).reverse())
        expect(
          mcpServerTargetHash(
            { ...t, environment: reversed(t.environment), headers: reversed(t.headers) },
            ENV,
          ),
        ).toBe(mcpServerTargetHash(t, ENV))
      }),
      { numRuns: 200 },
    )
  })

  it('changes whenever any execution-affecting field changes', () => {
    fc.assert(
      fc.property(target, mapKey, fc.string({ minLength: 1, maxLength: 20 }), (t, key, value) => {
        fc.pre(t.environment[key] !== value && t.headers[key] !== value)
        const before = mcpServerTargetHash(t, ENV)
        // The hidden environment is the #43 case; headers and the visible
        // fields get the same treatment so none can drift out of the hash.
        expect(mcpServerTargetHash({ ...t, environment: { ...t.environment, [key]: value } }, ENV)).not.toBe(before)
        expect(mcpServerTargetHash({ ...t, headers: { ...t.headers, [key]: value } }, ENV)).not.toBe(before)
        expect(mcpServerTargetHash({ ...t, type: t.type === 'local' ? 'remote' : 'local' }, ENV)).not.toBe(before)
        expect(mcpServerTargetHash({ ...t, command: [...(t.command ?? []), value] }, ENV)).not.toBe(before)
        expect(mcpServerTargetHash({ ...t, url: `${t.url ?? 'https://x.example'}/${encodeURIComponent(value)}` }, ENV)).not.toBe(before)
      }),
      { numRuns: 200 },
    )
  })

  it('is keyed, so the same secret map hashes differently under another instance key', () => {
    fc.assert(
      fc.property(target, (t) => {
        expect(mcpServerTargetHash(t, { INSTANCE_SECRET_KEY: 'cd'.repeat(32) })).not.toBe(
          mcpServerTargetHash(t, ENV),
        )
      }),
      { numRuns: 50 },
    )
  })
})

describe('stored MCP consent properties (#42)', () => {
  const consent = fc.record({
    name: fc
      .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789-'), {
        minLength: 1,
        maxLength: 20,
      })
      .map((chars) => `s${chars.join('')}`),
    targetSha256: fc
      .array(fc.constantFrom(...'0123456789abcdef'), { minLength: 64, maxLength: 64 })
      .map((chars) => chars.join('')),
  })

  it('round-trips well-formed consents (first entry per name wins)', () => {
    fc.assert(
      fc.property(fc.array(consent, { maxLength: 10 }), (consents) => {
        const parsed = parseStoredMcpConsents(JSON.stringify(consents))
        const seen = new Set<string>()
        const expected = consents.filter((c) =>
          seen.has(c.name) ? false : (seen.add(c.name), true),
        )
        expect(parsed).toEqual(expected)
      }),
      { numRuns: 200 },
    )
  })

  it('grants nothing for legacy names or tampered shapes mixed into a valid list', () => {
    const junk = fc.oneof(
      fc.string(),
      fc.integer(),
      fc.constant(null),
      fc.record({ name: fc.string() }),
      fc.record({ targetSha256: fc.string() }),
      fc.record({ name: fc.string(), targetSha256: fc.string({ maxLength: 63 }) }),
      fc.array(fc.string()),
    )
    fc.assert(
      fc.property(fc.array(junk, { maxLength: 10 }), (items) => {
        // A junk entry can only survive by accidentally being well-formed,
        // and none of these generators can produce a 64-hex hash plus a
        // valid name — so the result is always empty.
        expect(parseStoredMcpConsents(JSON.stringify(items))).toEqual([])
      }),
      { numRuns: 200 },
    )
    expect(parseStoredMcpConsents(null)).toBeNull()
    expect(parseStoredMcpConsents('not json')).toBeNull()
    expect(parseStoredMcpConsents('{"github":true}')).toBeNull()
  })
})

describe('remote MCP URL properties (#44)', () => {
  const octet = fc.integer({ min: 0, max: 255 })
  // Every private/loopback/link-local/CGNAT/benchmark/documentation range
  // the SSRF classifier claims, generated across its full span so an
  // off-by-one at an edge shows up here.
  const blockedIpv4 = fc.oneof(
    fc.tuple(octet, octet, octet).map(([a, b, c]) => `10.${a}.${b}.${c}`),
    fc.tuple(octet, octet, octet).map(([a, b, c]) => `127.${a}.${b}.${c}`),
    fc
      .tuple(fc.integer({ min: 16, max: 31 }), octet, octet)
      .map(([a, b, c]) => `172.${a}.${b}.${c}`),
    fc.tuple(octet, octet).map(([a, b]) => `192.168.${a}.${b}`),
    fc.tuple(octet, octet).map(([a, b]) => `169.254.${a}.${b}`),
    fc
      .tuple(fc.integer({ min: 64, max: 127 }), octet, octet)
      .map(([a, b, c]) => `100.${a}.${b}.${c}`),
    fc.tuple(octet, octet, octet).map(([a, b, c]) => `0.${a}.${b}.${c}`),
  )

  it('refuses every blocked IPv4 literal, whatever the port and path', async () => {
    await fc.assert(
      fc.asyncProperty(
        blockedIpv4,
        fc.integer({ min: 1, max: 65535 }),
        fc.constantFrom('/mcp', '/sse', '/', '/a/b?x=1'),
        async (ip, port, path) => {
          await expect(
            assertRemoteMcpServerAllowed(
              { name: 'probe', type: 'remote', url: `http://${ip}:${port}${path}` },
              { env: {} },
            ),
          ).rejects.toThrow(/probe/)
        },
      ),
      { numRuns: 200 },
    )
  })

  it('refuses a hostname whenever DNS errors, answers nothing, or includes one blocked address', async () => {
    const hostname = fc
      .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz0123456789'), {
        minLength: 1,
        maxLength: 20,
      })
      .map((chars) => `${chars.join('')}.example.com`)
    await fc.assert(
      fc.asyncProperty(hostname, blockedIpv4, async (host, blocked) => {
        const def = { name: 'probe', type: 'remote' as const, url: `https://${host}/mcp` }
        await expect(
          assertRemoteMcpServerAllowed(def, {
            env: {},
            lookup: async () => {
              throw new Error('ENOTFOUND')
            },
          }),
        ).rejects.toThrow(/probe/)
        await expect(
          assertRemoteMcpServerAllowed(def, { env: {}, lookup: async () => [] }),
        ).rejects.toThrow(/probe/)
        // One good answer doesn't launder a blocked one.
        await expect(
          assertRemoteMcpServerAllowed(def, {
            env: {},
            lookup: async () => [
              { address: '93.184.216.34', family: 4 as const },
              { address: blocked, family: 4 as const },
            ],
          }),
        ).rejects.toThrow(/probe/)
        // And a clean public answer passes, so the refusals above aren't
        // just a broken helper.
        await expect(
          assertRemoteMcpServerAllowed(def, {
            env: {},
            lookup: async () => [{ address: '93.184.216.34', family: 4 as const }],
          }),
        ).resolves.toBeUndefined()
      }),
      { numRuns: 100 },
    )
  })
})
